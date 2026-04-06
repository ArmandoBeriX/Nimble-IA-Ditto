// src/lib/records-manager.ts
import Dexie, { Table } from "dexie";
import { liveQuery } from "dexie";
import { batch, createSignal, type Accessor } from "solid-js";
import { FieldFormat, FieldFormatLabels, type FieldFilter, type FilterInput, type NormalizedFilters, type RawRecordFilter, type TableField, type TableRecord } from '../types/schema';
import { SchemaCache, SettingEntry } from "./schema-cache";
import { SettingItem, UserItem } from "../constants/table-defs";
import { IncludeRelProps, unwrapSignal } from "../hooks/useRecords";
import { NimbleDBManager } from "./db";
import { reconcile, SetStoreFunction } from "solid-js/store";
import { getPath } from "../components/utils/FormatInterpreter";

const SUBSCRIBE_MAX_WAIT = 500
const SUBSCRIBE_DEBOUNCE_DELAY = 100

export function parseRelationField(fieldIdentifier: string) {
  return fieldIdentifier.replace(/_id$/, '');
}

function isRawRecordFilter(x: any): x is RawRecordFilter {
  return x && typeof x === "object" && "op" in x;
}

function prepareFilters(filters: NormalizedFilters): NormalizedFilters {
  for (const k of Object.keys(filters)) if (filters[k].v === undefined && !["*", "!*"].includes(filters[k].op)) delete filters[k];
  if (filters['id'] && filters['id'].op === '=') {
    const idFilter = filters['id'];
    const syncFilter = filters['syncStatus'] ?? { op: '!=', v: 3 };
    filters = { id: idFilter, syncStatus: syncFilter };
  } else {
    if (!filters['syncStatus']) filters['syncStatus'] = { op: '!=', v: 3 };
  }
  return filters
}

function parseSingleValueByFieldFormat(field: TableField, value: any): any {
  if (value === undefined || value === null) return '';
  switch (field.fieldFormat) {
    case "int":
    case "float":
      return Number(value);
    case "bool":
      return (value === "true" || value == "1" || value === "on" || value === true) ? 1 : 0;
    case "date":
      return new Date(value).toISOString();
    case 'relation':
      return value ?? '';
    default: return value;
  }
}

/* ---------- RecordsManager OPTIMIZADO ---------- */
export class RecordsManager {
  public db: Dexie;
  public schema: SchemaCache;
  public dbManager: NimbleDBManager;

  private CACHE_TTL = 1000 * 60 * 5; // 5 minutos
  private GC_INTERVAL = 1000 * 60; // 60 segundos

  private tableSubs = new Map<string, { unsub: () => void }>();
  private cachedUser: any = null;

  // Cache de IDs
  private idCache = new Map<string, { ids: string[]; ts: number }>();
  private countCache = new Map<string, { count: number; ts: number }>();

  // Trackeo de subscriptions para memory management
  private activeSubscriptions = new Set<() => void>();
  private gcHandle?: any;

  // Timers
  private watchTimers = new Map<number, Accessor<number>>();
  private watchTimerHandles = new Map<number, ReturnType<typeof setInterval>>();

  private settingsMap = new Map<string, SettingEntry>();
  private settingsDebounceMap = new Map<string, NodeJS.Timeout>();

  // Logger mejorado
  private logger = {
    debug: (msg: string, ...args: any[]) => {
      if (process.env.NODE_ENV === 'development') {
        console.debug(`[RecordsManager] ${msg}`, ...args);
      }
    },
    info: (msg: string, ...args: any[]) => {
      console.info(`[RecordsManager] ${msg}`, ...args);
    },
    warn: (msg: string, ...args: any[]) => {
      console.warn(`[RecordsManager] ${msg}`, ...args);
    },
    error: (msg: string, ...args: any[]) => {
      console.error(`[RecordsManager] ${msg}`, ...args);
    }
  };

  constructor(dbManager: NimbleDBManager) {
    this.db = dbManager.dbInstance();
    this.dbManager = dbManager;
    this.schema = new SchemaCache({ dbOrManager: this.db }); // Object.assign(this, new SchemaCache({ dbOrManager: this.db }))
    this.initUserCache();
    this.startGc();
  }

  normalizeFilters(input?: FilterInput, table?: string): NormalizedFilters {
    if (!input) return {};
    let out: NormalizedFilters = {};

    if (!Array.isArray(input) && typeof input === "object" && !isRawRecordFilter(input)) {
      for (const k of Object.keys(input)) {
        const val = (input as any)[k];
        if (val && typeof val === "object" && "op" in val) out[k] = { op: (val as any).op, v: this.parseValueByFieldFormat(k, (val as any).v, table), or: (val as any).or, and: (val as any).and };
        else out[k] = { op: "=", v: this.parseValueByFieldFormat(k, val, table) };
      }
      for (const k of Object.keys(out)) if (out[k].v === undefined && !["*", "!*"].includes(out[k].op)) delete out[k];
    } else {

      const arr = Array.isArray(input) ? input : [input as any];
      for (const el of arr) {
        if (isRawRecordFilter(el)) {
          if (!el.field) continue;
          out[String(el.field)] = { op: el.op, v: this.parseValueByFieldFormat(el.field, el.v, table), or: el.or, and: (el as any).and };
        } else if (typeof el === "object") {
          for (const k of Object.keys(el)) {
            const v = (el as any)[k];
            if (v && typeof v === "object" && "op" in v) out[k] = { op: (v as any).op, v: this.parseValueByFieldFormat(k, (v as any).v, table), or: (v as any).or, and: (v as any).and };
            else out[k] = { op: "=", v: this.parseValueByFieldFormat(k, v, table) };
          }
        }
      }
    }

    return out;
  }

  /* Predicate en memoria — con soporte de OR groups y AND subgroups
   *
   * Semántica:
   *   - Filtros sin `or`: AND — todos deben pasar.
   *   - Filtros con mismo `or`: forman un OR group.
   *       - Dentro del OR group, filtros con mismo `and` forman un AND subgroup
   *         (todos deben pasar para que el subgroup pase).
   *       - Filtros sin `and` dentro del OR group son su propio subgroup (solo).
   *   - Un OR group pasa si AL MENOS UN AND subgroup pasa.
   *   - El resultado final es AND de todos los OR groups + filtros AND.
   *
   * Optimización: la agrupación se pre-computa al crear el predicado (una vez),
   * no en cada llamada por fila.
   */
  public buildPredicate(filtersInput?: FilterInput, table?: string) {
    const filters = this.normalizeFilters(filtersInput);
    const norm = (s: any) => (s == null ? "" : String(s).normalize?.("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() ?? String(s)).trim();

    type FE = { field: string; f: FieldFilter };

    // Pre-agrupar filtros al crear el predicado (no por fila)
    const andOnlyFilters: FE[] = [];
    // orKey → andKey → FE[]
    const orGroups = new Map<string | number, Map<string | number, FE[]>>();
    let uniqueIdx = 0;

    for (const [field, f] of Object.entries(filters)) {
      if (f.or === undefined || f.or === '') {
        andOnlyFilters.push({ field, f });
      } else {
        if (!orGroups.has(f.or)) orGroups.set(f.or, new Map());
        const andSubgroups = orGroups.get(f.or)!;
        // Filtros sin `and` dentro del OR group son su propio sub-grupo único
        const andKey = (f as any).and !== undefined ? (f as any).and : `__u${uniqueIdx++}__`;
        if (!andSubgroups.has(andKey)) andSubgroups.set(andKey, []);
        andSubgroups.get(andKey)!.push({ field, f });
      }
    }

    // Evalúa una condición individual para un campo y una fila
    const evalOne = (row: any, field: string, f: FieldFilter): boolean => {
      const val = this.parseValueByFieldFormat(field, field.split('+').map(sf => getPath(row, sf)).join(' '), table);
      const rawVals = (Array.isArray(f.v) ? f.v : (f.v === undefined ? [] : [f.v]))
        .map(v => this.parseValueByFieldFormat(field, v, table));

      switch (f.op) {
        case "*": return !!val;
        case "!*": return !val;
        case "=":
          if (rawVals.length === 0) return !val;
          if (rawVals.length === 1) {
            const w = rawVals[0];
            return Array.isArray(val) ? val.includes(w) : val === w;
          }
          return rawVals.some(w => Array.isArray(val) ? val.includes(w) : val === w);
        case "!=":
          if (rawVals.length === 0) return !!val;
          if (rawVals.length === 1) {
            const w = rawVals[0];
            return Array.isArray(val) ? !val.includes(w) : val !== w;
          }
          return !rawVals.some(w => Array.isArray(val) ? val.includes(w) : val === w);
        case ">": return val > rawVals[0];
        case "<": return val < rawVals[0];
        case ">=": return val >= rawVals[0];
        case "<=": return val <= rawVals[0];
        case "<=>":
          if (rawVals.length < 2) return false;
          return val >= rawVals[0] && val <= rawVals[1];
        case "~":
          return rawVals[0] ? String(val ?? "").includes(String(rawVals[0])) : false;
        case "~~":
          return rawVals[0] ? String(val ?? "").toLowerCase().includes(String(rawVals[0]).toLowerCase()) : false;
        case "~~~": {
          if (!rawVals[0]) return false;
          return norm(rawVals[0]).split(' ').every((v: string) => norm(val).includes(norm(v)));
        }
        case "!~~~": {
          if (!rawVals[0]) return false;
          return !norm(rawVals[0]).split(' ').every((v: string) => norm(val).includes(norm(v)));
        }
        case "starts":
          return rawVals[0] ? String(val ?? "").startsWith(String(rawVals[0])) : false;
        case "ends":
          return rawVals[0] ? String(val ?? "").endsWith(String(rawVals[0])) : false;
        default: return false;
      }
    };

    return (row: any) => {
      // 1. Filtros AND simples: todos deben pasar
      for (const { field, f } of andOnlyFilters) {
        if (!evalOne(row, field, f)) return false;
      }

      // 2. OR groups: cada grupo debe pasar (al menos un AND subgroup pasa)
      for (const [, andSubgroups] of orGroups) {
        let orGroupPasses = false;
        for (const [, subgroupFilters] of andSubgroups) {
          // AND subgroup: todos deben pasar
          let subgroupPasses = true;
          for (const { field, f } of subgroupFilters) {
            if (!evalOne(row, field, f)) { subgroupPasses = false; break; }
          }
          if (subgroupPasses) { orGroupPasses = true; break; } // short-circuit
        }
        if (!orGroupPasses) return false;
      }

      return true;
    };
  }

  private extractDottedFieldRelations(tableId: string, dottedField: string): { baseTable: string; relationPath: string[]; targetField: string } | null {
    const segments = dottedField.split('.');
    if (segments.length < 2) return null;

    let currentTable = tableId;
    const relationPath: string[] = [];

    // Reconstruir el camino de relaciones
    for (let i = 0; i < segments.length - 1; i++) {
      const fieldName = segments[i];
      const fields = this.getTableFieldsFor(currentTable);
      const fieldMeta = fields.find(f => f.identifier === fieldName);

      if (!fieldMeta || !fieldMeta.relationTableIdentifier) {
        return null;
      }

      relationPath.push(fieldMeta.relationTableIdentifier);
      currentTable = fieldMeta.relationTableIdentifier;
    }

    return {
      baseTable: tableId,
      relationPath,
      targetField: segments[segments.length - 1]
    };
  }

  private getDottedFieldValue(record: any, dottedField: string): any {
    const segments = dottedField.split('.');
    let value = record;

    for (const segment of segments) {
      if (value === null || value === undefined) return undefined;
      value = value[segment];
    }

    return value;
  }

  // Memory management mejorado
  private trackSubscription(unsub: () => void) {
    this.activeSubscriptions.add(unsub);
    return unsub;
  }

  private untrackSubscription(unsub: () => void) {
    this.activeSubscriptions.delete(unsub);
  }

  /* Parseo por formato de campo */
  parseValueByFieldFormat(field: string | TableField, value: any, table?: string): any {
    if (typeof field === "string") {
      field = this.getField(field, table) as TableField;
      if (!field) return value;
    }
    if (value === undefined || value === null) return value;
    if (Array.isArray(value)) return value.map(v => parseSingleValueByFieldFormat(field, v));
    return parseSingleValueByFieldFormat(field, value);
  }

  destroy() {
    this.logger.debug("Destroying RecordsManager...");
    this.stopGc();

    this.watchTimerHandles.forEach(h => clearInterval(h));
    this.watchTimerHandles.clear();

    // Limpiar todas las subscriptions activas
    this.activeSubscriptions.forEach(unsub => {
      try {
        unsub();
      } catch (e) {
        this.logger.warn("Error cleaning subscription:", e);
      }
    });
    this.activeSubscriptions.clear();

    // Limpiar caches
    this.idCache.clear();
    this.countCache.clear();
    this.totalCache.clear();

    // Limpiar table subscriptions
    this.tableSubs.forEach((sub, table) => {
      try {
        sub.unsub();
      } catch (e) {
        this.logger.warn(`Error cleaning table subscription for ${table}:`, e);
      }
    });
    this.tableSubs.clear();

    this.logger.debug("RecordsManager destroyed");
  }

  private startGc() {
    if (this.gcHandle) return;
    this.gcHandle = setInterval(() => this.runGc(), this.GC_INTERVAL);
    this.logger.debug("GC started");
  }

  private stopGc() {
    if (!this.gcHandle) return;
    clearInterval(this.gcHandle);
    this.gcHandle = undefined;
    this.logger.debug("GC stopped");
  }

  private runGc() {
    const now = Date.now();
    let expiredEntries = 0;

    // Limpiar ID cache expirado
    for (const [k, v] of Array.from(this.idCache.entries())) {
      if (now - v.ts > this.CACHE_TTL) {
        this.idCache.delete(k);
        expiredEntries++;
      }
    }

    // Limpiar count cache expirado
    for (const [k, v] of Array.from(this.countCache.entries())) {
      if (now - v.ts > this.CACHE_TTL) {
        this.countCache.delete(k);
        expiredEntries++;
      }
    }

    // Limpiar total cache expirado
    for (const [k, v] of Array.from(this.totalCache.entries())) {
      if (now - v.ts > this.CACHE_TTL) {
        this.totalCache.delete(k);
        expiredEntries++;
      }
    }

    if (expiredEntries > 0) {
      this.logger.debug(`GC cleaned ${expiredEntries} expired cache entries`);
    }
  }

  private touchIdCache(key: string) {
    const e = this.idCache.get(key);
    if (e) {
      e.ts = Date.now();
      this.logger.debug(`Touched ID cache: ${key}`);
    }
  }

  private touchCountCache(key: string) {
    const e = this.countCache.get(key);
    if (e) {
      e.ts = Date.now();
      this.logger.debug(`Touched count cache: ${key}`);
    }
  }

  private initUserCache(): void {
    try {
      this.cachedUser = this.schema.watchSession("user")() ?? null;
      this.logger.debug("User cache initialized from localStorage");
    } catch (e) {
      this.logger.error("initUserCache error:", e);
    }
  }

  // async addFieldPosibleValueOption(field: Partial<TableField>, input: string): Promise<Partial<TableField>> {
  //   if (field.fieldFormat === 'list') {
  //     const currentId = field.storeData?.currentId || 0
  //     field.storeData ||= {}
  //     field.storeData.posibleValues ||= {}
  //     field.storeData.posibleValues[currentId + 1] = { label: input, position: currentId + 1 }
  //     field.storeData.currentId = currentId + 1
  //     // Persistir solo los cambios en storeData.posibleValues y currentId y marcar syncStatus=2
  //     try {
  //       if (field.id) {
  //         await this.updateFieldPossibleValues(String(field.id), field.storeData.posibleValues, field.storeData.currentId);
  //       } else {
  //         this.logger.warn('addFieldPosibleValueOption: field.id ausente, cambios solo en memoria');
  //       }
  //     } catch (e) {
  //       this.logger.error('Error persisting possible values for field:', e);
  //     }
  //   }
  //   return field;
  // }

  /**
   * updateFieldPossibleValues
   * - actualiza únicamente storeData.posibleValues y storeData.currentId
   *   para el field identificado por fieldId dentro del meta (clave 'schema')
   * - marca el campo con syncStatus = 2 y actualiza updatedAt
   */
  // async updateFieldPossibleValues(fieldId: string, posibleValues: Record<string, any>, currentId: number) {
  //   try {
  //     const metaTable = (this.db as any).table('meta');
  //     const meta = await metaTable.get('schema');
  //     if (!meta) throw new Error('Meta (schema) no encontrado en DB');

  //     const tableFields: any[] = Array.isArray(meta.tableFields) ? meta.tableFields : [];
  //     let changed = false;

  //     for (let i = 0; i < tableFields.length; i++) {
  //       const f = tableFields[i];
  //       if (!f) continue;
  //       if (String(f.id) === String(fieldId) || String(f.identifier) === String(fieldId)) {
  //         f.storeData = f.storeData || {};
  //         f.storeData.posibleValues = posibleValues;
  //         f.storeData.currentId = currentId;
  //         f.syncStatus = 2;
  //         f.updatedAt = new Date().toISOString();
  //         tableFields[i] = f;
  //         changed = true;
  //         break;
  //       }
  //     }

  //     if (!changed) {
  //       this.logger.warn(`updateFieldPossibleValues: field ${fieldId} no encontrado en meta.tableFields`);
  //       return;
  //     }

  //     const newMeta = { ...meta, tableFields };
  //     await metaTable.put(newMeta);
  //     this.logger.debug(`Persisted posibleValues for field ${fieldId} (currentId=${currentId}) and marked syncStatus=2`);
  //   } catch (e) {
  //     this.logger.error('updateFieldPossibleValues error:', e);
  //     throw e;
  //   }
  // }

  setUser(user: any): void {
    this.setSession("user", user);
    this.cachedUser = user;
    this.logger.debug("User session updated");
  }

  refreshUserSession(): void {
    if (!this.cachedUser) return;
    this.setSession("user", this.cachedUser);
  }

  getUser(): UserItem | null {
    if (!this.cachedUser) {
      // Fallback defensivo: si por alguna razón cachedUser no fue inicializado,
      // leerlo directamente del signal (que a su vez lee localStorage)
      this.cachedUser = this.schema.watchSession("user")() ?? null;
    }
    return this.cachedUser;
  }

  watchTimer(ms: number): Accessor<number> {
    if (!this.watchTimers.has(ms)) {
      const [timer, setTimer] = createSignal<number>(0)
      const handle = setInterval(() => setTimer(v => v + 1), ms)
      this.watchTimerHandles.set(ms, handle)  // guardarlo
      this.watchTimers.set(ms, timer)
    }
    return this.watchTimers.get(ms)!
  }

  logout(): void {
    this.clearAllSession();
    this.cachedUser = null;
    this.logger.debug("User logged out, session cleared");
  }

  watchQuery(queryFn: () => Promise<any[]>, setData: (v: any[]) => void) {
    const obs = liveQuery(() => queryFn());

    const sub = obs.subscribe({
      next: (rows) => setData(rows),
      error: (e) => console.error("watchQuery error:", e),
    });

    const unsubscribe = () => sub.unsubscribe();
    return unsubscribe;
  }

  watchTable(tableIdentifier: string, setData: (v: any[]) => void) {
    if (!tableIdentifier || typeof setData !== 'function') {
      this.logger.warn("watchTable called with invalid parameters");
      return () => { };
    }

    const tbl = this.db.table(tableIdentifier);
    const obs = liveQuery(() => tbl.toArray());

    const sub = obs.subscribe({
      next: (rows: any[]) => {
        this.logger.debug(`watchTable ${tableIdentifier} received ${rows.length} rows`);
        setData(rows);
      },
      error: (e) => this.logger.error(`watchTable.observe error for ${tableIdentifier}:`, e),
    });

    const unsubscribe = () => {
      try {
        this.untrackSubscription(unsubscribe);
        sub.unsubscribe();
        this.logger.debug(`watchTable unsubscribed for ${tableIdentifier}`);
      } catch (e) {
        this.logger.warn(`Error unsubscribing watchTable for ${tableIdentifier}:`, e);
      }
    };

    this.trackSubscription(unsubscribe);
    this.logger.debug(`watchTable subscribed for ${tableIdentifier}`);
    return unsubscribe;
  }

  /* ---------- Helpers de Cache Mejorados ---------- */
  private idCacheKey(table: string, field: string, op: string, v: any) {
    return `${table}::${field}::${op}::${JSON.stringify(v === undefined ? null : v)}`;
  }

  public clearIdsCache(table?: string, field?: string) {
    let cleared = 0;

    if (!table && !field) {
      cleared = this.idCache.size;
      this.idCache.clear();
    } else {
      for (const k of Array.from(this.idCache.keys())) {
        const parts = k.split("::");
        const matchTable = table ? parts[0] === table : true;
        const matchField = field ? parts[1] === field : true;
        if (matchTable && matchField) {
          this.idCache.delete(k);
          cleared++;
        }
      }
    }

    this.logger.debug(`Cleared ${cleared} ID cache entries for table: ${table || 'all'}, field: ${field || 'all'}`);
  }

  private countCacheKey(table: string, filters?: NormalizedFilters) {
    const cf = this.canonicalizeFilters(filters);
    return `${table}::count::${cf}`;
  }

  public clearCountsCache(table?: string) {
    let cleared = 0;

    if (!table) {
      cleared = this.countCache.size;
      this.countCache.clear();
    } else {
      for (const k of Array.from(this.countCache.keys())) {
        if (k.startsWith(`${table}::count::`)) {
          this.countCache.delete(k);
          cleared++;
        }
      }
    }

    this.logger.debug(`Cleared ${cleared} count cache entries for table: ${table || 'all'}`);
  }

  private canonicalizeFilters(filters?: NormalizedFilters): string {
    if (!filters || Object.keys(filters).length === 0) return "[]";
    const copy = Object.keys(filters).map(k => ({
      field: k,
      op: filters[k].op,
      v: filters[k].v
    })).sort((a, b) => (a.field + a.op).localeCompare(b.field + b.op));
    return JSON.stringify(copy);
  }

  /* Cache Invalidation Mejorada */
  private ensureTableInvalidationWatch(table: string) {
    if (this.tableSubs.has(table)) return;

    const tbl = this.db.table(table);
    const obs = liveQuery(async () => await tbl.count());

    const sub = obs.subscribe({
      next: () => {
        this.logger.debug(`Table ${table} changed, invalidating caches`);
        this.clearIdsCache(table);
        this.clearCountsCache(table);
      },
      error: (e) => this.logger.error(`Table watch error for ${table}:`, e)
    });

    const unsub = () => {
      try {
        sub.unsubscribe();
        this.tableSubs.delete(table);
        this.logger.debug(`Table invalidation watch removed for ${table}`);
      } catch (e) {
        this.logger.warn(`Error unsubscribing table watch for ${table}:`, e);
      }
    };

    this.tableSubs.set(table, { unsub });
    this.logger.debug(`Table invalidation watch established for ${table}`);
  }

  /* ---------- Dotted Filters PARALELIZADOS ---------- */
  private async resolveSingleDottedFilter(rootTable: string, filterField: string, filter: FieldFilter): Promise<string[]> {
    if (!this.schema) throw new Error("SchemaCache requerido para dotted filters");

    const segments = String(filterField).split(".");
    if (segments.length < 2) return [];

    let curTable = rootTable;
    type Step = { parentTable: string; fkField: string; childTable: string };
    const chain: Step[] = [];

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const fields = this.getTableFieldsFor(curTable);
      const cf = fields.find(f => f.identifier === seg);
      if (!cf || !cf.relationTableIdentifier) {
        throw new Error(`Cannot resolve relation segment '${seg}' on table '${curTable}'`);
      }
      const childTable = cf.relationTableIdentifier;
      chain.push({ parentTable: curTable, fkField: seg, childTable });
      curTable = childTable;
    }

    const leafTable = curTable;
    const leafField = segments[segments.length - 1];

    const leafFilterRaw: RawRecordFilter = { field: leafField, op: filter.op, v: filter.v };

    this.logger.debug(`Resolving dotted filter: ${filterField} -> ${leafTable}.${leafField}`);
    const leafRows = await this.query(leafTable, leafFilterRaw);
    let ids = new Set<string>(leafRows.map(r => String(r.id)));

    for (let i = chain.length - 1; i >= 0; i--) {
      const step = chain[i];
      if (ids.size === 0) return [];
      const parentMatches = await this.query(step.parentTable, { [step.fkField]: Array.from(ids) });
      ids = new Set(parentMatches.map(r => String(r.id)));
    }

    this.logger.debug(`Dotted filter ${filterField} resolved to ${ids.size} IDs`);
    return Array.from(ids);
  }

  private async preprocessDottedFilters(table: string, filters: NormalizedFilters): Promise<NormalizedFilters> {
    const dottedKeys = Object.keys(filters).filter(k => k.includes("."));
    if (dottedKeys.length === 0) return filters;

    this.logger.debug(`Processing ${dottedKeys.length} dotted filters in parallel for table ${table}`);

    // PARALELIZACIÓN: Procesar todos los dotted filters simultáneamente
    // TODO: Que se implemente el or para los dotted files.
    const dottedPromises = dottedKeys.map(async (key) => {
      try {
        const ids = await this.resolveSingleDottedFilter(table, key, filters[key]);
        return { key, ids, success: true };
      } catch (error) {
        this.logger.error(`Failed to resolve dotted filter ${key}:`, error);
        return { key, ids: [] as string[], success: false, error };
      }
    });

    const dottedResults = await Promise.all(dottedPromises);

    // Verificar si alguno falló
    const failedFilters = dottedResults.filter(r => !r.success);
    if (failedFilters.length > 0) {
      const errorDetails = failedFilters.map(f => `${f.key}: ${f.error}`).join('; ');
      throw new Error(`Dotted filters failed: ${errorDetails}`);
    }

    // Aplicar intersección de resultados
    let idsIntersection: string[] | null = null;
    for (const result of dottedResults) {
      if (idsIntersection === null) {
        idsIntersection = result.ids;
      } else {
        idsIntersection = idsIntersection.filter(id => result.ids.includes(id));
      }
    }

    let or;
    const remaining: NormalizedFilters = {};
    for (const k of Object.keys(filters)) {
      if (!k.includes(".")) remaining[k] = filters[k];
      else or = filters[k]?.or
    }

    if (idsIntersection && idsIntersection.length > 0) {
      remaining["id"] = { op: "=", v: idsIntersection, or };
    } else {
      remaining["id"] = { op: "=", v: [], or }; // No matches
    }

    this.logger.debug(`Dotted filters processed. Remaining filters: ${Object.keys(remaining).length}, Matched IDs: ${idsIntersection?.length || 0}`);
    return remaining;
  }

  /* ---------- fetchIdsForSingleFilter con MEJOR MANEJO DE ERRORES ---------- */
  private async fetchIdsForSingleFilter(table: string, field: string, filter: { op: FieldFilter["op"]; v?: any }): Promise<string[]> {
    const key = this.idCacheKey(table, field, filter.op as string, filter.v);
    const cached = this.idCache.get(key);

    if (cached) {
      this.touchIdCache(key);
      this.logger.debug(`ID cache hit for ${key}: ${cached.ids.length} IDs`);
      return cached.ids;
    }

    this.logger.debug(`ID cache miss for ${key}, querying database...`);
    const t = this.db.table(table);
    if (!this.schema) throw new Error("SchemaCache requerido para usar índices");

    const fldMeta = this.getTableFieldsFor(table).find(f => f.identifier === field);
    if (!fldMeta) throw new Error(`Índice/metadata no encontrada para ${table}.${field}`);

    let ids: string[] = [];

    filter.op = !filter.v ? filter.op === '=' ? '!*' : filter.op === '!=' ? '*' : filter.op : filter.op
    try {
      if (filter.op === "=") {
        const val = filter.v;
        if (Array.isArray(val)) {
          const parsed = this.parseValueByFieldFormat(fldMeta, val, table);
          ids = await t.where(field).anyOf(parsed).primaryKeys() as string[];
        } else {
          const parsed = this.parseValueByFieldFormat(fldMeta, val, table);
          ids = await t.where(field).equals(parsed).primaryKeys() as string[];
        }
      } else if (filter.op === "!=") {
        const bad = Array.isArray(filter.v) ? filter.v : [filter.v];
        const parsed = this.parseValueByFieldFormat(fldMeta, bad, table);
        ids = await t.where(field).noneOf(parsed).primaryKeys() as string[];
      } else if (filter.op === "*") {
        ids = await t.where(field).notEqual('').primaryKeys() as string[];
      } else if (filter.op === "!*") {
        const ids = await t.where(field).equals('').primaryKeys() as string[];
      } else if (filter.op === ">" || filter.op === ">=" || filter.op === "<" || filter.op === "<=") {
        const parsed = this.parseValueByFieldFormat(fldMeta, filter.v, table);
        if (filter.op === ">") ids = (await t.where(field).above(parsed).primaryKeys()).map(String);
        else if (filter.op === ">=") ids = (await t.where(field).aboveOrEqual(parsed).primaryKeys()).map(String);
        else if (filter.op === "<") ids = (await t.where(field).below(parsed).primaryKeys()).map(String);
        else ids = (await t.where(field).belowOrEqual(parsed).primaryKeys()).map(String);
      } else if (filter.op === "<=>") {
        const arr = Array.isArray(filter.v) ? filter.v : [];
        if (arr.length < 2) throw new Error("Between (<=>) requiere un arreglo de dos valores");
        const low = this.parseValueByFieldFormat(fldMeta, arr[0], table);
        const high = this.parseValueByFieldFormat(fldMeta, arr[1], table);
        ids = await t.where(field).between(low, high, true, true).primaryKeys() as string[];
      } else {
        throw new Error(`Operador no soportado en fetchIdsForSingleFilter: ${filter.op}`);
      }

      ids = Array.from(new Set((ids || [])));
      this.idCache.set(key, { ids, ts: Date.now() });
      this.logger.debug(`Fetched ${ids.length} IDs for ${key}`);

    } catch (error) {
      this.logger.error(`Error in fetchIdsForSingleFilter for ${key}:`, error);
      throw error; // Re-lanzar para manejo superior
    }

    return ids;
  }

  /**
   * getIdsByFilters con MEJOR MANEJO DE ERRORES
   */
  public async getIdsByFilters(table: string, filters: NormalizedFilters): Promise<{ remainingFilters: NormalizedFilters; ids: string[] | null }> {
    if (!filters || Object.keys(filters).length === 0) {
      this.logger.debug(`No filters provided for table ${table}`);
      return { remainingFilters: {}, ids: null };
    }

    this.logger.debug(`Processing ${Object.keys(filters).length} filters for table ${table}`);
    const supportedOps = new Set(["=", "!=", "*", "!*", ">", ">=", "<", "<=", "<=>"]);
    const remaining: NormalizedFilters = {};
    const toProcess: NormalizedFilters = {};

    for (const k of Object.keys(filters)) {
      if (supportedOps.has(filters[k].op)) toProcess[k] = filters[k];
      else remaining[k] = filters[k];
    }

    if (Object.keys(toProcess).length === 0) {
      this.logger.debug(`No index-supported filters for table ${table}`);
      return { remainingFilters: remaining, ids: null };
    }

    // ── Agrupar por OR key y AND subkey ────────────────────────────────────────
    //
    // Estructura: orKey → Map<andKey, filters[]>
    //
    // Filtros sin `or`: cada uno recibe un orKey único → efectivamente AND.
    // Filtros con mismo `or`: mismo OR group.
    //   - Con mismo `and` dentro del OR group: AND subgroup (INTERSECT).
    //   - Sin `and`: cada uno es su propio subgroup (solo).
    //
    // Resultado final:
    //   Para cada OR group: UNION(INTERSECT(subgroup1), INTERSECT(subgroup2), ...)
    //   Entre OR groups: INTERSECT

    // orKey → Map<andKey, { field, filter }[]>
    const orGroups = new Map<string | number, Map<string | number, Array<{ field: string; filter: FieldFilter }>>>();
    let i = 0;
    let uniqueAndIdx = 0;

    for (const [field, f] of Object.entries(toProcess)) {
      const orKey = f.or !== undefined ? f.or : `_or${i++}_`;
      if (!orGroups.has(orKey)) orGroups.set(orKey, new Map());
      const andSubgroups = orGroups.get(orKey)!;
      // Filtros sin `and` dentro de un OR group son su propio subgroup
      const andKey = (f as any).and !== undefined ? (f as any).and : `_and${uniqueAndIdx++}_`;
      if (!andSubgroups.has(andKey)) andSubgroups.set(andKey, []);
      andSubgroups.get(andKey)!.push({ field, filter: f });
    }

    this.logger.debug(`Processing ${orGroups.size} OR groups for table ${table}`);

    // Para cada OR group: procesar subgroups y hacer UNION
    const orGroupPromises: Array<Promise<[string | number, Set<string>]>> = [];

    for (const [orKey, andSubgroups] of orGroups) {
      const p = (async (): Promise<[string | number, Set<string>]> => {
        try {
          // Procesar cada AND subgroup en paralelo
          const subgroupResults = await Promise.all(
            Array.from(andSubgroups.entries()).map(async ([andKey, fls]) => {
              // INTERSECT dentro del AND subgroup
              const sets = await Promise.all(
                fls.map(f => this.fetchIdsForSingleFilter(table, f.field, { op: f.filter.op, v: f.filter.v }))
              );
              let subgroupSet: Set<string> | null = null;
              for (const arr of sets) {
                const s = new Set<string>(arr.map(String));
                if (subgroupSet === null) subgroupSet = s;
                else subgroupSet = new Set(Array.from(subgroupSet).filter(id => s.has(String(id))));
              }
              this.logger.debug(`AND subgroup ${String(andKey)} of OR group ${String(orKey)}: ${subgroupSet?.size ?? 0} IDs`);
              return subgroupSet ?? new Set<string>();
            })
          );

          // UNION de todos los AND subgroups → resultado del OR group
          const orGroupSet = new Set<string>();
          for (const s of subgroupResults) for (const id of s) orGroupSet.add(id);

          this.logger.debug(`OR group ${String(orKey)} resolved to ${orGroupSet.size} IDs`);
          return [orKey, orGroupSet];

        } catch (error) {
          this.logger.error(`OR group ${String(orKey)} failed:`, error);
          // No borrar localStorage aquí — un fallo de query no debe forzar
          // re-migración. El error se propaga para que el caller lo maneje.
          throw new Error(`Filter group ${String(orKey)} failed: ${error}`);
        }
      })();
      orGroupPromises.push(p);
    }

    try {
      const orGroupResults = await Promise.all(orGroupPromises);

      // INTERSECT de todos los OR groups
      let finalSet: Set<string> | null = null;
      for (const [, s] of orGroupResults) {
        if (finalSet === null) finalSet = new Set(s);
        else finalSet = new Set(Array.from(finalSet).filter((id: any) => s.has(id)));
      }

      const resultIds = finalSet ? Array.from(finalSet) : [];
      this.logger.debug(`Filter processing completed. Final IDs: ${resultIds.length}, Remaining filters: ${Object.keys(remaining).length}`);

      return { remainingFilters: remaining, ids: resultIds };

    } catch (error) {
      this.logger.error(`getIdsByFilters failed for table ${table}:`, error);
      throw error;
    }
  }

  /* ---------- Métodos CRUD (sin cambios mayores) ---------- */
  private applyOrderAndPagination(rows: any[], order?: Array<[string, 'ASC' | 'DESC']>, page: number = 1, limit?: number) {
    if (order && order.length > 0) {
      rows.sort((a: any, b: any) => {
        for (const [field, dir] of order) {
          const va = a?.[field];
          const vb = b?.[field];
          if (va === vb) continue;
          const na = typeof va === 'number';
          const nb = typeof vb === 'number';
          if (na && nb) return dir === 'ASC' ? (va - vb) : (vb - va);
          const sa = va === undefined || va === null ? '' : String(va);
          const sb = vb === undefined || vb === null ? '' : String(vb);
          const cmp = sa.localeCompare(sb);
          if (cmp !== 0) return dir === 'ASC' ? cmp : -cmp;
        }
        return 0;
      });
    }
    if (limit && limit > 0) {
      const p = Math.floor(page && page > 0 ? page : 1);
      const start = (p - 1) * limit;
      return rows.slice(start, start + limit);
    }
    return rows;
  }

  /**
   * Extrae claves con formato `foreign_table.foreign_key` del record, dejando
   * un `cleanRecord` sin ellas y devolviendo las relaciones anidadas encontradas.
   *
   * Ejemplo:
   *   { name: 'Carlos', 'juntas.user_id': [...] }
   *   → cleanRecord = { name: 'Carlos' }
   *   → relations   = [{ table: 'juntas', foreignKey: 'user_id', items: [...] }]
   */
  private extractNestedRelations(record: any): {
    cleanRecord: any;
    relations: Array<{ table: string; foreignKey: string; items: any[] }>;
  } {
    const cleanRecord: any = {};
    const relations: Array<{ table: string; foreignKey: string; items: any[] }> = [];

    for (const key of Object.keys(record)) {
      if (key.includes('.')) {
        const dotIdx = key.indexOf('.');
        const table = key.substring(0, dotIdx);
        const foreignKey = key.substring(dotIdx + 1);
        const value = record[key];
        if (Array.isArray(value)) {
          relations.push({ table, foreignKey, items: value });
        } else {
          this.logger.warn(`extractNestedRelations: valor de '${key}' no es array, ignorado`);
        }
      } else {
        cleanRecord[key] = record[key];
      }
    }

    return { cleanRecord, relations };
  }

  /**
   * Procesa relaciones anidadas tras un insert/update del padre.
   * Solo se procesan ítems que tengan `_meta` explícito:
   *   - `'new'`      → se inserta en `table` asignando `foreignKey = parentRecord[relationKey]`
   *   - `'modified'` → se actualiza en `table` asignando `foreignKey = parentRecord[relationKey]`
   *   - `'deleted'`  → se elimina de `table`
   *   - sin `_meta`  → ignorado
   *
   * `relationKey` se resuelve desde el field del hijo (`field.relationKey || 'id'`),
   * así el valor asignado no asume siempre el `id` del padre sino la clave correcta.
   *
   * Es recursivo: si los ítems contienen a su vez claves dotted (`a.b`),
   * `insert` / `update` volverán a llamar a este método.
   */
  private async processNestedRelations(
    relations: Array<{ table: string; foreignKey: string; items: any[] }>,
    parentRecord: any
  ): Promise<void> {
    for (const { table, foreignKey, items } of relations) {
      // Resolver qué campo del padre se asigna como valor de la FK
      const fieldDef = this.getField(foreignKey, table);
      const relationKey: string = (fieldDef as any)?.relationKey || 'id';
      const fkValue = parentRecord[relationKey];

      const toInsert: any[] = [];
      const toUpdate: any[] = [];
      const toDelete: any[] = [];

      for (const item of items) {
        const { _meta, ...cleanItem } = item;
        if (_meta === 'new') {
          toInsert.push({ ...cleanItem, [foreignKey]: fkValue });
        } else if (_meta === 'modified') {
          toUpdate.push({ ...cleanItem, [foreignKey]: fkValue });
        } else if (_meta === 'deleted') {
          toDelete.push(cleanItem);
        }
        // sin _meta → ignorado
      }

      if (toInsert.length) {
        this.logger.debug(`processNestedRelations: inserting ${toInsert.length} into '${table}'`);
        await this.insert(table, toInsert);
      }
      if (toUpdate.length) {
        this.logger.debug(`processNestedRelations: updating ${toUpdate.length} in '${table}'`);
        await this.update(table, toUpdate);
      }
      if (toDelete.length) {
        const ids = toDelete.map((i: any) => i.id).filter(Boolean);
        if (ids.length) {
          this.logger.debug(`processNestedRelations: deleting ${ids.length} from '${table}'`);
          await this.delete(table, ids);
        }
      }
    }
  }

  async insert(table: string, records: any): Promise<string[]> {
    this.ensureTableInvalidationWatch(table);
    const t = this.db.table(table);

    const rawArr = Array.isArray(records) ? records.slice() : [records];
    if (!rawArr.length) return [];

    // Separar los campos normales de las relaciones anidadas (claves "tabla.fk")
    const nestedPerRecord: Array<Array<{ table: string; foreignKey: string; items: any[] }>> = [];
    const arr: any[] = [];
    for (const r of rawArr) {
      const { cleanRecord, relations } = this.extractNestedRelations(r);
      arr.push(cleanRecord);
      nestedPerRecord.push(relations);
    }

    const now = new Date().toISOString();
    const user = this.getUser();

    for (const r of arr) {
      if (!r.id) r.id = (typeof crypto !== "undefined" && (crypto as any).randomUUID)
        ? (crypto as any).randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      r.createdAt = r.createdAt ?? now;
      r.updatedAt = now;
      r.authorId = r.authorId ?? user?.id ?? null;
      r.syncStatus = r.syncStatus ?? 1;
    }

    const fields = this.getTableFieldsFor(table);
    fields.filter(f => f.fieldFormat == FieldFormat.BOOL).forEach(field => {
      for (const r of arr) {
        r[field.identifier] = this.parseValueByFieldFormat(field, r[field.identifier], table);
      }
    });
    fields.filter(f => f.fieldFormat == FieldFormat.RELATION).forEach(field => {
      for (const r of arr) {
        r[field.identifier] ??= '';
      }
    });

    await t.bulkPut(arr);
    this.trackFieldChanges(table, arr, 'insert');
    this.clearIdsCache(table);
    this.clearCountsCache(table);

    this.logger.debug(`Inserted ${arr.length} records into ${table}`);

    // Procesar relaciones anidadas de forma recursiva
    for (let i = 0; i < arr.length; i++) {
      if (nestedPerRecord[i].length) {
        await this.processNestedRelations(nestedPerRecord[i], arr[i]);
      }
    }

    return arr.map((r: any) => String(r.id));
  }

  async update(table: string, records: any, key: string = 'id'): Promise<void> {
    this.ensureTableInvalidationWatch(table);
    const t = this.db.table(table);

    const rawArr = Array.isArray(records) ? records.slice() : [records];
    if (!rawArr.length) return;

    // Separar los campos normales de las relaciones anidadas (claves "tabla.fk")
    const nestedPerRecord: Array<{ record: any; relations: Array<{ table: string; foreignKey: string; items: any[] }> }> = [];
    const arr: any[] = [];
    for (const r of rawArr) {
      const { cleanRecord, relations } = this.extractNestedRelations(r);
      arr.push(cleanRecord);
      // Solo guardamos relaciones si el registro tiene id (necesario para pasarlo como parentRecord)
      if (relations.length && cleanRecord.id != null) {
        nestedPerRecord.push({ record: cleanRecord, relations });
      }
    }

    const fields = this.getTableFieldsFor(table);
    fields
      .filter(f => f.fieldFormat === FieldFormat.BOOL)
      .forEach(field => {
        for (const r of arr) {
          if (r && r.hasOwnProperty(field.identifier)) {
            r[field.identifier] = this.parseValueByFieldFormat(field, r[field.identifier], table);
          }
        }
      });

    const patches = new Map<string, any>();
    const ids: string[] = [];

    if (key === 'id') {
      for (const item of arr) {
        if (!item || typeof item !== 'object' || item.id == null) {
          throw new Error(`update: cada elemento debe contener 'id'`);
        }
        const id = String(item.id);
        const { id: _id, ...patch } = item;
        patches.set(id, patch);
        ids.push(id);
      }
    } else {
      const keys = arr.map(r => r?.[key]).filter(v => v != null);
      if (!keys.length) throw new Error(`update: no se encontró la clave '${key}' en los records`);

      const existing = await t.where(key).anyOf(keys).toArray();
      if (!existing.length) return;

      const byKey = new Map<any, any>();
      for (const r of existing) byKey.set(r[key], r);

      for (const item of arr) {
        const k = item[key];
        const found = byKey.get(k);
        if (!found) continue;
        const { [key]: _k, id, ...patch } = item;
        patches.set(String(id), patch);
        ids.push(String(id));
      }
    }

    if (!ids.length) return;

    await t.where('id').anyOf(ids).modify((obj: any) => {
      const p = patches.get(String(obj.id));
      if (!p) return;
      const newP: any = {};
      for (const field of fields) {
        // TODO:En un futuro deberia hacerse journals
        if (p[field.identifier] !== undefined) {
          newP[field.identifier] = p[field.identifier]
        }
      }
      newP.updatedAt = new Date().toISOString();
      Object.assign(obj, newP);
    });

    this.trackFieldChanges(table, arr, 'update');
    this.clearIdsCache(table);
    this.clearCountsCache(table);

    this.logger.debug(`Updated ${ids.length} records in ${table}`);

    // Procesar relaciones anidadas de forma recursiva
    for (const { record, relations } of nestedPerRecord) {
      await this.processNestedRelations(relations, record);
    }
  }

  async delete(table: string, ids: string | number | Array<string | number>, force = false) {
    this.ensureTableInvalidationWatch(table);
    const t = this.db.table(table);

    if (ids === 'all')
      await t.clear();

    const idArr = Array.isArray(ids) ? ids.map(String) : [String(ids)];
    if (idArr.length === 0) return;

    const now = new Date().toISOString();
    const rows = await t.where("id").anyOf(idArr).toArray();

    const forceIds = rows.filter(r => [1, 2].includes(Number(r.syncStatus))).map(r => r.id);
    const softIds = rows.filter(r => ![1, 2].includes(Number(r.syncStatus))).map(r => r.id);

    if (force) {
      await t.where("id").anyOf(idArr).delete();
    } else {
      if (forceIds.length > 0) await t.where("id").anyOf(forceIds).delete();
      await t.where("id").anyOf(softIds).modify({ syncStatus: 3, updatedAt: now });
    }

    this.trackFieldChanges(table, rows, 'delete');
    this.clearIdsCache(table);
    this.clearCountsCache(table);

    this.logger.debug(`Deleted ${idArr.length} records from ${table}`);
  }

  /**
   * Resuelve includes de forma recursiva para un conjunto de registros
   */
  async resolveIncludes(
    rows: any[],
    tableId: string,
    includes: IncludeRelProps
  ): Promise<any[]> {
    if (!rows.length || !includes) return rows;

    const enrichedRows = [...rows];

    // Procesar cada clave del include en paralelo
    await Promise.all(
      Object.entries(includes).map(async ([key, relProps]) => {
        let fk = relProps.foreignKey || key;
        const tableSource = relProps.tableSource || tableId;

        // Obtener metadata del campo de relación
        const field = this.getField(fk, tableSource) || this.getField(fk + '_id', tableSource)!;

        if (!field) {
          this.logger.warn(`resolveIncludes: field '${fk}' not found on '${tableSource}'`);
          return;
        }

        const relationType: 'direct' | 'reverse' = tableSource === tableId ? 'direct' : 'reverse';
        const relationKey = field.relationKey || 'id';
        const filterKey = relationType === 'direct' ? relationKey : field.identifier;
        const relTableId = relationType === 'direct' ? field.relationTableIdentifier! : tableSource;
        const lookupKey = relationType === 'direct' ? field.identifier : relationKey;

        // Recolectar valores de la clave foránea
        const fkValues = Array.from(
          new Set(
            enrichedRows
              .map(d => d[lookupKey])
              .filter(v => v != null)
          )
        );

        if (fkValues.length === 0) return;

        // Construir filtro para la consulta relacionada
        const subFilter = {
          ...(unwrapSignal(relProps.filters) || {}),
          [filterKey]: fkValues,
        };

        // Consultar registros relacionados (con sus propios includes)
        const subOptions = relProps.options ? unwrapSignal(relProps.options) : {};
        const subRows = await this.query(
          relTableId,
          subFilter,
          {
            ...subOptions,
            includes: relProps.includes, // recursión
          }
        );

        // Construir mapa: para direct, de valor de FK a registro; para reverse, de valor de FK a array de registros
        const map: Map<any, any> = relationType === 'direct'
          ? new Map(subRows.map(s => [s[filterKey], s]))
          : subRows.reduce((m, s) => {
            const k = s[filterKey];
            if (!m.has(k)) m.set(k, []);
            m.get(k).push(s);
            return m;
          }, new Map());

        // Asignar a cada fila original el valor resuelto en la clave `key`
        const fKey = parseRelationField(key);
        for (let i = 0; i < enrichedRows.length; i++) {
          const row = enrichedRows[i];
          const val = row[lookupKey];
          if (val != null) {
            row[fKey] = map.get(String(val)) ?? null;
          } else {
            row[fKey] = null;
          }
        }
      })
    );

    return enrichedRows;
  }

  async query<T = TableRecord>(
    table: string,
    rawFilters?: FilterInput,
    options?: {
      order?: Array<[string, 'ASC' | 'DESC']>;
      page?: number;
      limit?: number;
      includes?: IncludeRelProps;   // <-- NUEVO
    }
  ): Promise<T[]> {
    const t = this.db.table(table);
    this.ensureTableInvalidationWatch(table);

    let filters = prepareFilters(this.normalizeFilters(rawFilters, table));

    this.logger.debug(`Querying table ${table} with ${Object.keys(filters).length} filters`);

    if (Object.keys(filters).some(k => k.includes(".") && !k.includes('+'))) {
      filters = await this.preprocessDottedFilters(table, filters);
    }

    // ── Detectar grupos OR mixtos ───────────────────────────────────────────
    //
    // Un grupo OR "mixto" es aquel donde el mismo or-key tiene filtros tanto
    // indexables (=, !=, >, <, etc.) como no-indexables (~~~, ~~, ~, starts…).
    //
    // Problema con el camino simple:
    //   - getIdsByFilters procesa solo la parte indexable → ids = {A='x' matches}
    //   - El predicado se aplica a esa colección ya restringida
    //   - Resultado efectivo: (A='x') AND (B~~~'y')  ← INCORRECTO
    //   - Resultado esperado: UNION(A='x' IDs, B~~~'y' IDs) ← OR real
    //
    // Si no hay grupos mixtos, se usa el camino rápido existente (sin cambios).
    const SUPPORTED_INDEX_OPS = new Set(["=", "!=", "*", "!*", ">", ">=", "<", "<=", "<=>"]);

    const orKeyInfo = new Map<string | number, { hasIndexable: boolean; hasNonIndexable: boolean }>();
    for (const f of Object.values(filters)) {
      if (f.or === undefined || f.or === '') continue;
      if (!orKeyInfo.has(f.or)) orKeyInfo.set(f.or, { hasIndexable: false, hasNonIndexable: false });
      const g = orKeyInfo.get(f.or)!;
      if (SUPPORTED_INDEX_OPS.has(f.op)) g.hasIndexable = true;
      else g.hasNonIndexable = true;
    }
    const hasMixedOrGroups = Array.from(orKeyInfo.values()).some(g => g.hasIndexable && g.hasNonIndexable);

    let collection: any;
    let rows: any[];

    if (!hasMixedOrGroups) {
      // ── Camino rápido (sin grupos OR mixtos) — sin cambios ───────────────
      const { remainingFilters, ids } = await this.getIdsByFilters(table, filters);

      if (ids !== null) {
        if (ids.length === 0) {
          this.logger.debug(`Query for ${table} returned 0 records (empty ID set)`);
          return [];
        }
        collection = t.where("id").anyOf(ids);
      } else {
        collection = t.toCollection();
      }

      if (Object.keys(remainingFilters).length > 0) {
        const pred = this.buildPredicate(remainingFilters, table);
        rows = await collection.filter(pred as any).toArray();
      } else {
        rows = await collection.toArray();
      }

    } else {
      // ── Camino OR mixto ──────────────────────────────────────────────────
      //
      // Estrategia:
      //   1. Separar filtros AND (sin or-key) de grupos OR nombrados.
      //   2. Resolver filtros AND → baseIds (vía índice) + andRemaining (predicado).
      //   3. Para cada grupo OR:
      //      a. Parte indexable  → IDs vía índice (UNION dentro del grupo)
      //      b. Parte no-indexable → scan limitado a groupIntersection (ver nota*)
      //      c. groupResult = UNION(indexableIds, nonIndexableIds)  ← OR real
      //   4. INTERSECT todos los groupResults con baseIds → finalIds  ← AND entre grupos
      //   5. Aplicar predicado andRemaining sobre la colección finalIds.
      //
      // * Nota de optimización: el scan no-indexable se limita a groupIntersection
      //   (la intersección de los AND-ids + grupos OR ya procesados). Cualquier
      //   registro fuera de groupIntersection sería excluido por la intersección
      //   final de todos modos, así que limitarlo no cambia el resultado. ✓

      // Separar filtros AND simples (sin or) de grupos OR nombrados
      const andFilters: NormalizedFilters = {};
      // orKey → Map<andKey → NormalizedFilters>
      const orGroupMap = new Map<string | number, Map<string | number, NormalizedFilters>>();
      let mixedUniqueIdx = 0;

      for (const [field, f] of Object.entries(filters)) {
        if (f.or !== undefined && f.or !== '') {
          if (!orGroupMap.has(f.or)) orGroupMap.set(f.or, new Map());
          const andSubgroups = orGroupMap.get(f.or)!;
          // Filtros sin `and` dentro del OR group son su propio AND subgroup
          const andKey = (f as any).and !== undefined ? (f as any).and : `__mu${mixedUniqueIdx++}__`;
          if (!andSubgroups.has(andKey)) andSubgroups.set(andKey, {});
          andSubgroups.get(andKey)![field] = f;
        } else {
          andFilters[field] = f;
        }
      }

      // Paso 1: resolver filtros AND simples
      const { remainingFilters: andRemaining, ids: andIds } = await this.getIdsByFilters(table, andFilters);
      if (andIds !== null && andIds.length === 0) {
        this.logger.debug(`Query for ${table} returned 0 records (AND filters empty)`);
        return [];
      }

      let groupIntersection: Set<string> | null = andIds !== null ? new Set(andIds) : null;

      // Paso 2: resolver cada grupo OR nombrado (con soporte de AND subgroups)
      //
      // Para cada OR group:
      //   - Cada AND subgroup se resuelve como: INTERSECT(indexable IDs, non-indexable scan)
      //   - El OR group resulta en: UNION de todos los AND subgroups
      // Entre OR groups: INTERSECT (AND)
      for (const [, andSubgroupMap] of orGroupMap) {
        const orGroupSubgroupResults: Set<string>[] = [];

        for (const [, subgroupFilters] of andSubgroupMap) {
          // Separar la parte indexable de la no-indexable dentro del AND subgroup
          const indexablePart: NormalizedFilters = {};
          const nonIndexablePart: NormalizedFilters = {};
          for (const [field, f] of Object.entries(subgroupFilters)) {
            if (SUPPORTED_INDEX_OPS.has(f.op)) indexablePart[field] = f;
            else nonIndexablePart[field] = f;
          }

          // IDs de la parte indexable del subgroup (ya hace INTERSECT internamente)
          let subgroupIds: Set<string> | null = null;
          if (Object.keys(indexablePart).length > 0) {
            const { ids: iIds } = await this.getIdsByFilters(table, indexablePart);
            if (iIds !== null) subgroupIds = new Set(iIds);
          }

          if (Object.keys(nonIndexablePart).length > 0) {
            // Parte no-indexable: scan acotado al AND subgroup indexable (si hay)
            // o a groupIntersection acumulada (para evitar full scan cuando es posible)
            const pred = this.buildPredicate(nonIndexablePart, table);
            let scanBase: string[] | null = null;
            if (subgroupIds !== null) {
              // Acotar scan a IDs ya filtrados por la parte indexable del subgroup (AND dentro del subgroup)
              scanBase = Array.from(subgroupIds);
            } else if (groupIntersection !== null) {
              // Sin parte indexable en el subgroup: acotar a intersección acumulada (optimización)
              scanBase = Array.from(groupIntersection);
            }

            let scanRows: any[];
            if (scanBase !== null) {
              scanRows = await t.where("id").anyOf(scanBase).filter(pred as any).toArray();
            } else {
              scanRows = await t.toCollection().filter(pred as any).toArray();
            }
            // El resultado del subgroup es solo los que pasaron el predicado
            // (ya acotados a la parte indexable → AND dentro del subgroup)
            subgroupIds = new Set<string>(scanRows.map(r => String(r.id)));
          }

          if (subgroupIds !== null) {
            orGroupSubgroupResults.push(subgroupIds);
          }
        }

        // OR real: UNION de todos los AND subgroups del grupo
        const groupResult = new Set<string>();
        for (const s of orGroupSubgroupResults) for (const id of s) groupResult.add(id);

        // AND entre OR groups: intersectar con el acumulado
        if (groupIntersection === null) {
          groupIntersection = groupResult;
        } else {
          groupIntersection = new Set(Array.from(groupIntersection).filter(id => groupResult.has(id)));
        }

        if (groupIntersection.size === 0) {
          this.logger.debug(`Query for ${table} returned 0 records (OR group intersection empty)`);
          return [];
        }
      }

      // Paso 3: construir colección con los IDs finales
      if (groupIntersection !== null) {
        if (groupIntersection.size === 0) return [];
        collection = t.where("id").anyOf(Array.from(groupIntersection));
      } else {
        collection = t.toCollection();
      }

      // Paso 4: aplicar predicado AND no-indexable (andRemaining)
      if (Object.keys(andRemaining).length > 0) {
        const pred = this.buildPredicate(andRemaining, table);
        rows = await collection.filter(pred as any).toArray();
      } else {
        rows = await collection.toArray();
      }
    }

    const finalRows = this.applyOrderAndPagination(rows, options?.order, options?.page, options?.limit);
    this.logger.debug(`Query for ${table} returned ${finalRows.length} records`);
    if (options?.includes && Object.keys(options.includes).length > 0) {
      return this.resolveIncludes(finalRows, table, options.includes) as Promise<T[]>;
    }

    return finalRows as T[];
  }

  async count(table: string, rawFilters?: FilterInput): Promise<number> {
    this.ensureTableInvalidationWatch(table);

    const filters = prepareFilters(this.normalizeFilters(rawFilters, table));

    const key = this.countCacheKey(table, filters);
    const cached = this.countCache.get(key);
    if (cached) {
      this.touchCountCache(key);
      this.logger.debug(`Count cache hit for ${table}: ${cached.count}`);
      return cached.count;
    }

    this.logger.debug(`Counting records in ${table} with ${Object.keys(filters).length} filters`);
    const { remainingFilters, ids } = await this.getIdsByFilters(table, filters);
    const t = this.db.table(table);

    let cnt = 0;
    if (ids !== null) {
      if (ids.length === 0) cnt = 0;
      else if (Object.keys(remainingFilters).length === 0) cnt = ids.length;
      else {
        const pred = this.buildPredicate(remainingFilters, table);
        const cnt = await t.where("id").anyOf(ids).filter(pred as any).count()
      }
    } else {
      if (Object.keys(remainingFilters).length === 0) {
        cnt = await t.count();
      } else {
        const pred = this.buildPredicate(remainingFilters, table);
        cnt = await t.filter(pred as any).count();
      }
    }

    this.countCache.set(key, { count: cnt, ts: Date.now() });
    this.logger.debug(`Count for ${table}: ${cnt} records`);
    return cnt;
  }

  // Sistema de suscripciones inteligentes por tableId + filters
  private querySubscriptions = new Map<
    string,
    {
      filters: NormalizedFilters;
      options: any;
      callback: (data: any[]) => void;
      unsubscribe: () => void;
      currentIds: Set<string>;
    }[]
  >();

  // Track de campos modificados en operaciones recientes
  private recentFieldChanges = new Map<string, Set<string>>();


  /** Necesita usarse extractDottedPathsFromTemplate para pasarse el resultado aqui */
  buildIncludesFromPaths(paths: string[]): IncludeRelProps {
    const includes: IncludeRelProps = {};

    for (const path of paths) {
      const segments = path.split('.');
      let current = includes;
      for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        if (!current[seg]) {
          current[seg] = { includes: {} };
        }
        if (!current[seg].includes) {
          current[seg].includes = {};
        }
        current = current[seg].includes!;
      }
      // El último segmento no se añade, solo aseguramos que los anteriores existen
    }

    return includes;
  }

  extractDottedPathsFromTemplate(template: string): string[] {
    const paths = new Set<string>();
    const tokenRegex = /\{([^}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(template)) !== null) {
      const token = match[1];
      const parts = token.split('|').map(p => p.trim());
      const expr = parts[0];
      // Ignorar expresiones con operadores aritméticos (+/-)
      if (/[+\-]/.test(expr)) continue;
      if (expr.includes('.')) {
        paths.add(expr);
      }
    }
    return Array.from(paths);
  }

  /**
   * subscribeToQuery - Suscripción inteligente a cambios de datos
   */
  subscribeToQuery(
    tableId: string,
    rawFilters: FilterInput,
    options: any,
    callback: (data: TableRecord[]) => void,
    includes?: IncludeRelProps,
    onLoading?: () => void,
  ): () => void {
    const manager = this;
    const mainTable = (this.db as any).table(tableId);
    const filters = prepareFilters(this.normalizeFilters(rawFilters, tableId));
    const subscriptionKey = `${tableId}:${this.canonicalizeFilters(filters)}:${JSON.stringify(options)}`;

    let canceled = false;
    const ensureActive = () => !canceled;

    let currentRows: TableRecord[] = [];
    let currentIds = new Set<string>();

    // ── resolveIncludes (función pura) ───────────────────────────────────
    const resolveIncludes = async (
      data: TableRecord[],
      includesMap?: IncludeRelProps,
    ): Promise<TableRecord[]> => {
      if (!includesMap || Object.keys(includesMap).length === 0 || data.length === 0) {
        return data;
      }

      const fetched = await Promise.all(
        Object.entries(includesMap).map(async ([key, relProps]) => {
          const fk = relProps.foreignKey || key;
          const tableSource = relProps.tableSource || tableId;
          const field = manager.getField(fk, tableSource);
          const relFieldName = parseRelationField(key);

          if (!field) {
            manager.logger.warn(`subscribeToQuery: field '${fk}' not found on '${tableSource}'`);
            return { relFieldName, map: new Map(), lookupKey: fk };
          }

          const relationType: 'direct' | 'reverse' = tableSource === tableId ? 'direct' : 'reverse';
          const relationKey = field.relationKey || 'id';
          const filterKey = relationType === 'direct' ? relationKey : fk;
          const relTableId = relationType === 'direct' ? field.relationTableIdentifier! : tableSource;
          const lookupKey = relationType === 'direct' ? fk : relationKey;

          const fkValues = Array.from(
            new Set(data.map(d => d[lookupKey]).filter(v => v != null))
          );

          let subdata: TableRecord[] = [];
          if (fkValues.length > 0) {
            try {
              const subFilter = {
                ...(unwrapSignal(relProps.filters) || {}),
                [filterKey]: fkValues,
              };
              subdata = await manager.query(relTableId, subFilter, unwrapSignal(relProps.options));
            } catch (e) {
              manager.logger.warn(`Error loading include '${key}' for ${subscriptionKey}:`, e);
            }
          }

          const enrichedSubdata = relProps.includes && subdata.length > 0
            ? await resolveIncludes(subdata, relProps.includes)
            : subdata;

          const map: Map<string, TableRecord | TableRecord[]> = relationType === 'direct'
            ? new Map(enrichedSubdata.map(s => [String(s[filterKey]), s]))
            : enrichedSubdata.reduce((m, s) => {
              const k = String(s[filterKey]);
              if (!m.has(k)) m.set(k, []);
              (m.get(k) as TableRecord[]).push(s);
              return m;
            }, new Map<string, TableRecord[]>());

          return { relFieldName, map, lookupKey };
        })
      );

      return data.map(item => {
        const extra: Record<string, any> = {};
        for (const { relFieldName, map, lookupKey } of fetched) {
          const val = item[lookupKey];
          extra[relFieldName] = val != null ? (map.get(String(val)) ?? null) : null;
        }
        return { ...item, ...extra };
      });
    };

    // ── collectIncludeTables ─────────────────────────────────────────────
    const collectIncludeTables = (inc?: IncludeRelProps, fromTable = tableId): Set<string> => {
      const tables = new Set<string>();
      if (!inc) return tables;
      for (const [key, relProps] of Object.entries(inc)) {
        const fk = relProps.foreignKey || key;
        const tableSource = relProps.tableSource || fromTable;
        const field = manager.getField(fk, tableSource);
        if (!field) continue;
        const relationType = tableSource === fromTable ? 'direct' : 'reverse';
        const relTableId = relationType === 'direct' ? field.relationTableIdentifier! : tableSource;
        if (relTableId) {
          tables.add(relTableId);
          collectIncludeTables(relProps.includes, relTableId).forEach(t => tables.add(t));
        }
      }
      return tables;
    };

    const includeTables = collectIncludeTables(includes);
    const hasIncludes = !!includes && Object.keys(includes).length > 0;

    manager.logger.debug(`${subscriptionKey}: include tables = [${[...includeTables].join(', ')}]`);

    // ── runFullRefresh ───────────────────────────────────────────────────
    // ✅ Sin shouldRefreshQuery: si liveQuery dispara, siempre refrescamos.
    //    El debounce gestiona la frecuencia. shouldRefreshQuery tenía demasiados
    //    falsos negativos para operaciones UPDATE.
    let isFullRunning = false;
    const runFullRefresh = async () => {
      if (!ensureActive() || isFullRunning) return;
      isFullRunning = true;
      try {
        try { onLoading?.(); } catch { }

        const rows = await manager.query(tableId, filters, options);
        if (!ensureActive()) return;

        currentRows = rows;
        currentIds = new Set(rows.map(r => String(r.id)));

        if (hasIncludes) {
          const enriched = await resolveIncludes(rows, includes);
          if (ensureActive()) callback(enriched);
        } else {
          callback(rows);
        }
      } catch (e) {
        manager.logger.error(`subscribeToQuery fullRefresh error for ${subscriptionKey}:`, e);
      } finally {
        isFullRunning = false;
      }
    };

    // ── runIncludesRefresh ───────────────────────────────────────────────
    let isIncludesRunning = false;
    const runIncludesRefresh = async () => {
      if (!ensureActive() || isIncludesRunning || !hasIncludes || currentRows.length === 0) return;
      isIncludesRunning = true;
      try {
        try { onLoading?.(); } catch { }
        const enriched = await resolveIncludes(currentRows, includes);
        if (ensureActive()) callback(enriched);
      } catch (e) {
        manager.logger.error(`subscribeToQuery includesRefresh error for ${subscriptionKey}:`, e);
      } finally {
        isIncludesRunning = false;
      }
    };

    // ── Debounces ─────────────────────────────────────────────────────────
    let mainDebounce: ReturnType<typeof setTimeout> | null = null;
    let includesDebounce: ReturnType<typeof setTimeout> | null = null;

    const debouncedFull = () => {
      if (mainDebounce !== null) clearTimeout(mainDebounce);
      mainDebounce = setTimeout(() => { mainDebounce = null; runFullRefresh(); }, SUBSCRIBE_DEBOUNCE_DELAY);
    };

    const debouncedIncludes = () => {
      if (includesDebounce !== null) clearTimeout(includesDebounce);
      includesDebounce = setTimeout(() => { includesDebounce = null; runIncludesRefresh(); }, SUBSCRIBE_DEBOUNCE_DELAY);
    };

    // ── Carga inicial ─────────────────────────────────────────────────────
    runFullRefresh();

    // ── Suscripción tabla principal ───────────────────────────────────────
    const mainSub = liveQuery(async () => await mainTable.count()).subscribe({
      next: debouncedFull,
      error: (e) => manager.logger.error(`main liveQuery error for ${subscriptionKey}:`, e),
    });

    // ── Suscripciones tablas de includes ──────────────────────────────────
    const includeSubs = [...includeTables].map(incTableId => {
      const t = (manager.db as any).table(incTableId);
      return liveQuery(async () => await t.count()).subscribe({
        next: debouncedIncludes,
        error: (e) => manager.logger.error(`include liveQuery error for ${incTableId}:`, e),
      });
    });

    // ── Registro en querySubscriptions ───────────────────────────────────
    const subEntry = {
      filters,
      options,
      callback: (rows: TableRecord[]) => { callback(rows); },
      unsubscribe: () => { },
      currentIds,
    };

    const tableSubs = manager.querySubscriptions.get(tableId) || [];
    tableSubs.push(subEntry as any);
    manager.querySubscriptions.set(tableId, tableSubs);

    // ── Cleanup ───────────────────────────────────────────────────────────
    return () => {
      canceled = true;

      if (mainDebounce !== null) { clearTimeout(mainDebounce); mainDebounce = null; }
      if (includesDebounce !== null) { clearTimeout(includesDebounce); includesDebounce = null; }

      try { mainSub.unsubscribe(); } catch { }
      includeSubs.forEach(s => { try { s.unsubscribe(); } catch { } });

      const current = manager.querySubscriptions.get(tableId) || [];
      const filtered = current.filter(s => s !== subEntry);
      if (filtered.length === 0) manager.querySubscriptions.delete(tableId);
      else manager.querySubscriptions.set(tableId, filtered);

      manager.logger.debug(`Unsubscribed from query: ${subscriptionKey}`);
    };
  }

  private collectRelatedTables(
    includes?: IncludeRelProps,
    tableId: string = '',
    collected: Set<string> = new Set()
  ): Set<string> {
    if (!includes) return collected;

    Object.entries(includes).forEach(([key, relProps]) => {
      const tableSource = relProps.tableSource || tableId;
      const field = this.getField(relProps.foreignKey || key, tableSource)!;
      const relationType = tableSource === tableId ? 'direct' : 'reverse';
      const relTableId = relationType === 'direct' ? field.relationTableIdentifier! : tableSource;
      collected.add(relTableId);

      // Recursivamente recolectar includes anidados
      if (relProps.includes) {
        this.collectRelatedTables(relProps.includes, relTableId, collected);
      }
    });

    return collected;
  }

  /**
   * shouldRefreshQuery - Determina si los cambios recientes afectan esta query
   */
  private async shouldRefreshQuery(
    tableId: string,
    filters: NormalizedFilters,
    options: any,
    currentIds: Set<string> // 👈 Recibimos currentIds directamente
  ): Promise<boolean> {
    const changedFields = this.recentFieldChanges.get(tableId);

    // Si no hay cambios recientes, no refrescar
    if (!changedFields || changedFields.size === 0) {
      return false;
    }

    // Si hay cambios generales ('*'), siempre refrescar
    if (changedFields.has('*')) {
      this.logger.debug(`Refreshing query for ${tableId} due to general changes (*)`);
      return true;
    }

    // Verificar campos directos en filtros
    const filterFields = new Set(Object.keys(filters));
    const orderFields = new Set((options?.order || []).map(([field]: [string, any]) => field));

    // Verificar si algún campo cambiado está en los filtros u ordenamiento
    for (const changedField of changedFields) {
      if (filterFields.has(changedField) || orderFields.has(changedField)) {
        this.logger.debug(`Refreshing query for ${tableId} due to changed field in filters: ${changedField}`);
        return true;
      }
    }

    // 👈 VERIFICACIÓN RÁPIDA: Si hay IDs cambiados que están en currentIds
    const changedIds = this.extractChangedIds(changedFields);
    if (changedIds.size > 0 && this.hasIntersection(changedIds, currentIds)) {
      this.logger.debug(`Refreshing query for ${tableId} due to ${changedIds.size} changed IDs in current results`);
      return true;
    }

    // Verificar campos dotted en filtros
    const dottedFilters = Object.keys(filters).filter(k => k.includes('.'));
    if (dottedFilters.length > 0) {
      for (const dottedField of dottedFilters) {
        if (await this.isDottedFieldAffected(tableId, dottedField, changedFields)) {
          this.logger.debug(`Refreshing query for ${tableId} due to dotted field: ${dottedField}`);
          return true;
        }
      }
    }

    this.logger.debug(`No need to refresh query for ${tableId} - changed fields don't affect current filters`);
    return false;
  }

  subscribeToCount(
    tableId: string,
    rawFilters: FilterInput,
    callback: (count: number) => void
  ): () => void {
    const filters = prepareFilters(this.normalizeFilters(rawFilters, tableId));
    const subscriptionKey = `${tableId}:count:${this.canonicalizeFilters(filters)}`;

    let canceled = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    this.count(tableId, filters).then(initialCount => {
      if (!canceled) callback(initialCount);
    });

    const table = (this.db as any).table(tableId);
    const sub = liveQuery(async () => await table.count()).subscribe({
      next: () => {
        if (canceled) return;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          debounceTimer = null;
          if (canceled) return;
          try {
            const count = await this.count(tableId, filters);
            if (!canceled) callback(count);
          } catch (e) {
            this.logger.error(`subscribeToCount error for ${tableId}:`, e);
          }
        }, SUBSCRIBE_DEBOUNCE_DELAY);
      },
      error: (e) => this.logger.error(`subscribeToCount liveQuery error for ${subscriptionKey}:`, e),
    });

    return () => {
      canceled = true;
      if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
      try { sub.unsubscribe(); } catch { }
    };
  }

  private totalCache = new Map<string, { total: number; ts: number }>();

  /**
 * total - Calcula la suma de un campo numérico
 */
  async total(table: string, fieldId: string, rawFilters?: FilterInput): Promise<number> {
    this.ensureTableInvalidationWatch(table);

    const filters = prepareFilters(this.normalizeFilters(rawFilters, table));
    const key = this.totalCacheKey(table, fieldId, filters);

    const cached = this.totalCache.get(key);
    if (cached) {
      this.touchTotalCache(key);
      this.logger.debug(`Total cache hit for ${table}.${fieldId}: ${cached.total}`);
      return cached.total;
    }

    this.logger.debug(`Calculating total for ${table}.${fieldId} with ${Object.keys(filters).length} filters`);

    const { remainingFilters, ids } = await this.getIdsByFilters(table, filters);
    const t = this.db.table(table);

    let total = 0;
    const accumulate = (row: any) => {
      const value = row[fieldId];
      if (typeof value === 'number' && !isNaN(value)) {
        total += value;
      } else if (value !== null && value !== undefined) {
        const num = Number(value);
        if (!isNaN(num)) {
          total += num;
        }
      }
    };

    if (ids !== null) {
      if (ids.length === 0) {
        // No hay filas, total sigue siendo 0
      } else {
        let collection = t.where("id").anyOf(ids);
        if (Object.keys(remainingFilters).length > 0) {
          const pred = this.buildPredicate(remainingFilters, table);
          await collection.filter(pred as any).each(accumulate);
        } else {
          await collection.each(accumulate);
        }
      }
    } else {
      let collection = t.toCollection();
      if (Object.keys(remainingFilters).length > 0) {
        const pred = this.buildPredicate(remainingFilters, table);
        await collection.filter(pred as any).each(accumulate);
      } else {
        await collection.each(accumulate);
      }
    }

    this.totalCache.set(key, { total, ts: Date.now() });
    this.logger.debug(`Total for ${table}.${fieldId}: ${total}`);
    return total;
  }

  /**
   * subscribeToTotal - Suscripción reactiva a la suma de un campo
   */
  subscribeToTotal(
    tableId: string,
    fieldId: string,
    rawFilters: FilterInput,
    callback: (total: number) => void
  ): () => void {
    const filters = prepareFilters(this.normalizeFilters(rawFilters, tableId));
    const subscriptionKey = `${tableId}:total:${fieldId}:${this.canonicalizeFilters(filters)}`;

    let canceled = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTotal: number | null = null;

    this.total(tableId, fieldId, filters).then(initialTotal => {
      if (!canceled) { lastTotal = initialTotal; callback(initialTotal); }
    });

    const table = (this.db as any).table(tableId);
    const sub = liveQuery(async () => await table.count()).subscribe({
      next: () => {
        if (canceled) return;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(async () => {
          debounceTimer = null;
          if (canceled) return;
          try {
            const t = await this.total(tableId, fieldId, filters);
            if (!canceled && t !== lastTotal) { lastTotal = t; callback(t); }
          } catch (e) {
            this.logger.error(`subscribeToTotal error for ${tableId}.${fieldId}:`, e);
          }
        }, SUBSCRIBE_DEBOUNCE_DELAY);
      },
      error: (e) => this.logger.error(`subscribeToTotal liveQuery error for ${subscriptionKey}:`, e),
    });

    return () => {
      canceled = true;
      if (debounceTimer !== null) { clearTimeout(debounceTimer); debounceTimer = null; }
      try { sub.unsubscribe(); } catch { }
    };
  }

  private totalCacheKey(table: string, fieldId: string, filters?: NormalizedFilters): string {
    const cf = this.canonicalizeFilters(filters);
    return `${table}::total::${fieldId}::${cf}`;
  }

  private touchTotalCache(key: string) {
    const e = this.totalCache.get(key);
    if (e) {
      e.ts = Date.now();
      this.logger.debug(`Touched total cache: ${key}`);
    }
  }

  public clearTotalsCache(table?: string, fieldId?: string) {
    let cleared = 0;

    if (!table && !fieldId) {
      cleared = this.totalCache.size;
      this.totalCache.clear();
    } else {
      for (const k of Array.from(this.totalCache.keys())) {
        const parts = k.split("::");
        const matchTable = table ? parts[0] === table : true;
        const matchField = fieldId ? parts[2] === fieldId : true;
        if (matchTable && matchField) {
          this.totalCache.delete(k);
          cleared++;
        }
      }
    }

    this.logger.debug(`Cleared ${cleared} total cache entries for table: ${table || 'all'}, field: ${fieldId || 'all'}`);
  }

  /**
 * extractChangedIds - Extrae IDs de los campos cambiados (formato: "id:12345")
 */
  private extractChangedIds(changedFields: Set<string>): Set<string> {
    const ids = new Set<string>();
    for (const field of changedFields) {
      if (field.startsWith('id:')) {
        ids.add(field.replace('id:', ''));
      }
    }
    return ids;
  }

  /**
   * hasIntersection - Verifica si dos Sets tienen intersección (MUY RÁPIDO)
   */
  private hasIntersection(setA: Set<string>, setB: Set<string>): boolean {
    // Si alguno está vacío, no hay intersección
    if (setA.size === 0 || setB.size === 0) return false;

    // Buscar el Set más pequeño para optimizar
    const [smallerSet, largerSet] = setA.size <= setB.size ? [setA, setB] : [setB, setA];

    // Verificar intersección
    for (const item of smallerSet) {
      if (largerSet.has(item)) {
        return true;
      }
    }
    return false;
  }

  /**
   * isDottedFieldAffected - Verifica si un campo dotted está afectado por los cambios
   */
  private async isDottedFieldAffected(
    tableId: string,
    dottedField: string,
    changedFields: Set<string>
  ): Promise<boolean> {
    const relationInfo = this.extractDottedFieldRelations(tableId, dottedField);
    if (!relationInfo) return false;

    const { relationPath, targetField } = relationInfo;

    // Verificar si el campo target cambió en alguna tabla relacionada
    for (const relationTable of relationPath) {
      const relationChanges = this.recentFieldChanges.get(relationTable);
      if (relationChanges && relationChanges.has(targetField)) {
        return true;
      }
    }

    // Verificar si el campo de relación cambió en la tabla base
    const relationField = dottedField.split('.')[0];
    if (changedFields.has(relationField) || changedFields.has(`${relationField}.*`)) {
      return true;
    }

    return false;
  }

  /**
   * trackFieldChanges - Registrar campos modificados en operaciones
   */
  private trackFieldChanges(tableId: string, records: any[], operation: 'insert' | 'update' | 'delete') {
    const changedFields = this.recentFieldChanges.get(tableId) || new Set<string>();

    if (operation === 'update') {
      // Para update, trackear todos los campos modificados Y los IDs específicos
      records.forEach(record => {
        if (record.id) {
          // Marcar el ID específico que cambió
          changedFields.add(`id:${record.id}`);
        }

        Object.keys(record).forEach(field => {
          if (field !== 'id') {
            changedFields.add(field);

            // Si el campo es una relación, también trackear potenciales cambios en campos dotted
            const fieldMeta = this.getTableFieldsFor(tableId).find(f => f.identifier === field);
            if (fieldMeta && fieldMeta.relationTableIdentifier) {
              // Marcar que esta relación podría afectar filtros dotted
              changedFields.add(`${field}.*`);
            }

          }
        });
      });
    } else if (operation === 'insert' || operation === 'delete') {
      // Para insert/delete, considerar que todos los campos podrían estar afectados
      changedFields.add('*');

      // También trackear IDs específicos para inserts y deletes
      records.forEach(record => {
        if (record.id) {
          changedFields.add(`id:${record.id}`);
        }
      });

      // También marcar todas las relaciones como potencialmente afectadas

      const tableFields = this.getTableFieldsFor(tableId);
      tableFields.forEach(field => {
        if (field.relationTableIdentifier) {
          changedFields.add(`${field.identifier}.*`);
        }
      });

    }

    this.recentFieldChanges.set(tableId, changedFields);

    // Notificar cambios en tablas relacionadas para filtros dotted
    this.notifyRelatedTableChanges(tableId, records, operation);

    this.logger.debug(`Tracked ${changedFields.size} field changes for ${tableId} (operation: ${operation})`);

    // Limpiar después de un tiempo (5 segundos)
    setTimeout(() => {
      const currentChanges = this.recentFieldChanges.get(tableId);
      if (currentChanges === changedFields) {
        this.recentFieldChanges.delete(tableId);
        this.logger.debug(`Cleared field change tracking for ${tableId}`);
      }
    }, 5000);
  }

  private async notifySubscriptions(tableId: string) {
    const subscriptions = this.querySubscriptions.get(tableId) || [];

    if (subscriptions.length === 0) return;

    this.logger.debug(`Notifying ${subscriptions.length} subscriptions for ${tableId}`);

    // Notificar cada suscripción en paralelo
    const notifications = subscriptions.map(async (sub) => {
      try {
        const shouldRefresh = await this.shouldRefreshQuery(
          tableId,
          sub.filters,
          sub.options,
          sub.currentIds // 👈 Pasar currentIds
        );
        if (shouldRefresh) {
          const data = await this.query(tableId, sub.filters, sub.options);
          sub.callback(data); // 👈 Esto actualizará sub.currentIds automáticamente
        }
      } catch (error) {
        this.logger.error(`Error notifying subscription for ${tableId}:`, error);
      }
    });

    await Promise.all(notifications);
  }

  private notifyRelatedTableChanges(tableId: string, records: any[], operation: 'insert' | 'update' | 'delete') {
    // Obtener todas las suscripciones que podrían estar afectadas por cambios en esta tabla
    for (const [subscriptionTableId, subscriptions] of this.querySubscriptions.entries()) {
      if (subscriptionTableId === tableId) continue;

      // Verificar si alguna suscripción tiene filtros dotted que referencian esta tabla
      for (const subscription of subscriptions) {
        const hasRelevantDottedFilter = Object.keys(subscription.filters).some(filterField => {
          if (!filterField.includes('.')) return false;

          const relationInfo = this.extractDottedFieldRelations(subscriptionTableId, filterField);
          if (!relationInfo) return false;

          // Verificar si el camino de relaciones incluye la tabla modificada
          return relationInfo.relationPath.includes(tableId) ||
            (relationInfo.baseTable === tableId && filterField.startsWith(tableId));
        });

        if (hasRelevantDottedFilter) {
          this.logger.debug(`Table ${tableId} changes may affect dotted filters in ${subscriptionTableId} subscription`);

          // Forzar refresco de esta suscripción
          this.refreshSubscription(subscriptionTableId, subscription).catch(e =>
            this.logger.error(`Error refreshing subscription for ${subscriptionTableId}:`, e)
          );
        }
      }
    }
  }

  private async refreshSubscription(tableId: string, subscription: any) {
    try {
      const shouldRefresh = await this.shouldRefreshQuery(
        tableId,
        subscription.filters,
        subscription.options,
        subscription.currentIds // 👈 Pasar currentIds
      );
      if (shouldRefresh) {
        const data = await this.query(tableId, subscription.filters, subscription.options);
        subscription.callback(data); // 👈 Esto actualizará currentIds
        this.logger.debug(`Refreshed subscription for ${tableId} due to related table changes`);
      }
    } catch (error) {
      this.logger.error(`Error refreshing subscription for ${tableId}:`, error);
    }
  }

  /**
   * getFieldDependencies - Obtiene dependencias de campos para una query
   */
  private getFieldDependencies(tableId: string, filters: NormalizedFilters, options: any): Set<string> {
    const dependencies = new Set<string>();

    // Agregar campos directos de filtros
    Object.keys(filters).forEach(field => {
      dependencies.add(field);

      // Para campos dotted, agregar dependencias de relaciones
      if (field.includes('.')) {
        const segments = field.split('.');
        let currentTable = tableId;

        for (let i = 0; i < segments.length - 1; i++) {
          const segment = segments[i];
          dependencies.add(segment);

          const fieldMeta = this.getTableFieldsFor(currentTable)
            .find(f => f.identifier === segment);

          if (fieldMeta && fieldMeta.relationTableIdentifier) {
            currentTable = fieldMeta.relationTableIdentifier;
            // Agregar la tabla relacionada como dependencia
            dependencies.add(`${currentTable}.${segments.slice(i + 1).join('.')}`);
          } else {
            break;
          }
        }
      }
    });

    // Agregar campos de ordenamiento
    (options?.order || []).forEach(([field]: [string, any]) => {
      dependencies.add(field);
    });

    return dependencies;
  }


  watchSetting(key: string, default_on_undefined?: any): Accessor<any> {
    if (!key) {
      const [g] = createSignal(undefined);
      return g;
    }

    const cached = this.settingsMap.get(key);
    if (cached) return cached.get;

    // fallback (caso raro)
    const [get, set] = createSignal<any>(default_on_undefined);
    this.settingsMap.set(key, { get, set });

    return get;
  }


  async setSetting(key: string, value: any, wait = 200, props?: Partial<SettingItem>): Promise<void> {
    if (!key) return;

    // cancelar debounce previo
    const prev = this.settingsDebounceMap.get(key);
    if (prev) {
      clearTimeout(prev);
      this.settingsDebounceMap.delete(key);
    }

    const timeoutId = setTimeout(async () => {
      try {
        // query devuelve array; usamos el primero
        const rows: TableRecord[] = await this.query("settings", { key });
        const existing = (rows && rows[0]) ? rows[0] : undefined;

        if (existing) {
          // update requiere id
          await this.update("settings", { ...props, id: existing.id, value });
        } else {
          // insertamos un registro mínimo respetando el nuevo formato
          const newRow: Partial<TableRecord> = {
            name: key,
            default: null,
            fieldFormat: 'string',
            description: null,
            setting_group_id: null,
            position: 0,
            ...props,
            key,
            value
          };
          await this.insert("settings", newRow);
        }
      } catch (e) {
        console.warn("SchemaCache.setSetting: store write failed", e);
      }

      // actualizar cache en memoria inmediatamente
      const entry = this.settingsMap.get(key);
      if (entry) {
        entry.set(value);
      } else {
        const [g, s] = createSignal<any>(value);
        this.settingsMap.set(key, { get: g, set: s });
      }

      this.settingsDebounceMap.delete(key);
    }, wait);

    this.settingsDebounceMap.set(key, timeoutId);
  }

  async deleteSetting(key: string): Promise<void> {
    if (!key) return;

    try {
      const rows: TableRecord[] = await this.query("settings", { key });
      const row = (rows && rows[0]) ? rows[0] : undefined;
      if (row) {
        await this.delete("settings", row.id!);
      }
    } catch (e) {
      console.warn("SchemaCache.deleteSetting failed", e);
    }

    const entry = this.settingsMap.get(key);
    if (entry) {
      entry.set(undefined);
      try { entry.unsub?.(); } catch { }
      this.settingsMap.delete(key);
    }
  }

  /**
 * preloadSettings()
 * - Carga todos los settings existentes
 * - Inicializa el cache reactivo
 * - Evita flash de UI
 */
  async preloadSettings(): Promise<void> {
    const table = "settings";

    try {
      const rows: TableRecord[] = await this.query(table);

      for (const row of rows) {
        if (!row?.key) continue;

        // si ya existe, no lo pisamos
        if (this.settingsMap.has(row.key)) continue;

        const initialValue =
          row.value !== undefined ? row.value : row.default;

        const [get, set] = createSignal<any>(initialValue);

        this.settingsMap.set(row.key, {
          get,
          set,
          unsub: undefined, // aún no hay liveQuery
        });
      }
    } catch (e) {
      console.warn("SchemaCache.preloadSettings failed", e);
    }
  }

  resolveTableIdentifier = (raw: string | undefined, record: TableRecord): string => {
    if (!raw) return '';
    return raw.replace(/\{(\w+)\}/g, (_, key) => {
      return record?.[key] ?? '';
    });
  };

  resolveQuery = async (query: any, tableIdentifier: string, record: any): Promise<any> => {
    if (!query) return {};

    const entries = await Promise.all(
      Object.entries(query).map(async ([field, condition]: [string, any]) => {
        if (!(condition && typeof condition === 'object' && 'v' in condition)) {
          return [field, condition];
        }

        const raw = condition.v;
        if (typeof raw !== 'string' || !raw.includes('{')) {
          return [field, condition];
        }

        const resolved = await this._resolveTemplate(raw, tableIdentifier, record);

        if (resolved == null || String(resolved).includes('undefined')) {
          return [field, { ...condition, v: '__unresolved__' }];
        }

        return [field, { ...condition, v: resolved }];
      })
    );

    return Object.fromEntries(entries);
  };

  private _resolveTemplate = async (template: string, tableIdentifier: string, record: any): Promise<string> => {
    const placeholders = [...template.matchAll(/\{([\w.]+)\}/g)];
    let result = template;

    for (const [match, path] of placeholders) {
      const value = await this._resolveDottedPath(path, tableIdentifier, record);
      result = result.replace(match, value ?? 'undefined');
    }

    return result;
  };

  private _resolveDottedPath = async (path: string, tableIdentifier: string, record: any): Promise<any> => {
    const parts = path.split('.');
    let currentValue: any = record;
    let currentTableId: string = tableIdentifier;

    for (let i = 0; i < parts.length; i++) {
      const key = parts[i];
      const isLast = i === parts.length - 1;
      const next = currentValue?.[key];

      if (isLast) return next;

      // Hay más partes: buscar en el schema si key es una relación.
      // IMPORTANTE: usar getTableFieldsFor (lee _tableFieldsMap desde table_fields)
      // y NO getTable()?.tableFields — desde que db.ts escribe table_defs sin el
      // sub-array tableFields embebido, getTable().tableFields siempre es undefined,
      // lo que causa que el path no pueda traversar relaciones y el template
      // {relation.field} resuelva a undefined → '__unresolved__' → 0 resultados.
      const fieldDef = this.getTableFieldsFor(currentTableId)
        .find(f => f.identifier === key && f.fieldFormat === 'relation');

      if (fieldDef?.relationTableIdentifier && next != null) {
        // Fetchear el registro relacionado
        const related = await this.query(fieldDef.relationTableIdentifier, { id: next });
        currentValue = related?.[0];
        currentTableId = fieldDef.relationTableIdentifier;
      } else {
        // No es relación conocida o next es null, navegar como objeto normal
        currentValue = next;
      }
    }

    return currentValue;
  };

  // Devuelve un Table Field listo para usar en ColumnSelector o etc, para mostrar la info de si mismo en tablas.
  selfColumn(tableId: string): TableField {
    const table = this.getTable(tableId)!;
    return {
      id: '__meta_' + table.identifier,
      name: table.name,
      identifier: 'id',
      tableIdentifier: table.identifier,
      description: 'El propio elemento',
      fieldFormat: 'relation',
      relationTableIdentifier: table.identifier,
      isVisible: true,
    }
  }

  // === Accesos directos a SchemaCache desde RecordsManager ===

  /**
   * Espera a que el schema esté cargado
   */
  async waitForSchemaReady(): Promise<void> {
    return this.schema.waitForSchemaReady();
  }

  /**
   * Verifica si el schema ya está cargado
   */
  isSchemaReady(): boolean {
    return this.schema.isSchemaReady();
  }

  /**
   * Obtiene Accessor reactivo de las definiciones de tabla
   */
  get tableDefs() {
    return this.schema.tableDefs;
  }

  /**
   * Obtiene Accessor reactivo de todos los campos
   */
  get tableFields() {
    return this.schema.tableFields;
  }

  /**
   * Obtiene una tabla por su clave (id o identifier)
   */
  getTable(key: string) {
    return this.schema.getTable(key);
  }

  /**
   * Obtiene todas las tablas como objeto
   */
  getTables() {
    return this.schema.getTables();
  }

  /**
   * Obtiene un campo por su clave
   */
  getField(key: string, tableKey?: string) {
    return this.schema.getField(key, tableKey);
  }

  /**
   * Obtiene campos de una tabla específica
   */
  getTableFieldsFor(key: string) {
    return this.schema.getTableFieldsFor(key);
  }

  /**
   * Observa una tabla para cambios
   */
  observeTable<T = any>(key: string, onChange: (rows: T[]) => void) {
    return this.schema.observeTable<T>(key, onChange);
  }

  /**
   * Observa un valor reactivo
   */
  watchValue(name: string, default_on_undefined?: any) {
    return this.schema.watchValue(name, default_on_undefined);
  }

  /**
   * Establece un valor reactivo
   */
  setValue(name: string, value: any, wait: number = 0, duration: number = 0) {
    return this.schema.setValue(name, value, wait, duration);
  }

  /**
   * Elimina un valor reactivo
   */
  deleteValue(name: string) {
    return this.schema.deleteValue(name);
  }

  /**
   * Observa una sesión reactiva
   */
  watchSession(name: string, default_on_undefined?: any) {
    return this.schema.watchSession(name, default_on_undefined);
  }

  /**
   * Establece una sesión reactiva
   */
  setSession(name: string, value: any, wait?: number, duration?: number): void {
    return this.schema.setSession(name, value, wait, duration);
  }

  /**
   * Elimina una sesión reactiva
   */
  deleteSession(name: string) {
    return this.schema.deleteSession(name);
  }

  /**
   * Limpia todas las sesiones
   */
  clearAllSession() {
    return this.schema.clearAllSession();
  }

  /**
   * Obtiene todas las sesiones
   */
  getAllSession() {
    return this.schema.getAllSession();
  }

  stop() {
    this.destroy();         // ← delegar toda la limpieza aquí
    this.schema.stop();     // ← limpiar el SchemaCache también
    for (const [, entry] of this.settingsMap) {
      try { entry.unsub?.(); } catch { }
    }
    this.settingsMap.clear();
  }

  getFieldFormatLabel = (field: TableField) => {
    if (field.identifier === 'id') return 'Llave primaria';
    return FieldFormatLabels[field.fieldFormat];
  };

  getFieldIcon = (field: TableField): string => {
    if (field.identifier === 'id') return 'key';
    if (field.fieldFormat === 'relation')
      return this.getTable(field.relationTableIdentifier!)?.icon || 'db-entity';
    return field.fieldFormat || 'help';
  };

  buildDefault<T>(tableId: string, init: any = {}, extra: any = {}): T {
    const fields = this.getTableFieldsFor(tableId)
    const newRecord: any = {}
    fields.forEach((field) => {
      let val = init[field.identifier] ?? field.default;
      if (field.default || init.hasOwnProperty(field.identifier)) {
        if (field.relationTableIdentifier && val === '') {
          val = null;
        }
        newRecord[field.identifier] = val
      }
    })
    return { ...newRecord, ...extra } as T
  }

  async waitFor<T>(
    accessor: () => T,
    expectedValue: T | T[],
    options?: {
      timeout?: number;        // tiempo máximo de espera en ms (default: 5000)
      interval?: number;       // intervalo entre comprobaciones (default: 50)
      checkEquality?: (actual: T, expected: T) => boolean; // función personalizada de comparación
    }
  ): Promise<T> {
    const {
      timeout = 5000,
      interval = 50,
      checkEquality = (actual: T, expected: T) => actual === expected
    } = options || {};

    const startTime = Date.now();
    const expectedArray = Array.isArray(expectedValue) ? expectedValue : [expectedValue];

    return new Promise((resolve, reject) => {
      const check = () => {
        const currentValue = accessor();

        // Verificar si el valor actual coincide con alguno de los esperados
        const matches = expectedArray.some(expected =>
          checkEquality(currentValue, expected)
        );

        if (matches) {
          resolve(currentValue);
          return;
        }

        // Verificar timeout
        if (Date.now() - startTime > timeout) {
          reject(new Error(
            `Timeout esperando accessor después de ${timeout}ms. ` +
            `Valor actual: ${JSON.stringify(currentValue)}, ` +
            `Esperado: ${JSON.stringify(expectedArray)}`
          ));
          return;
        }

        // Volver a comprobar después del intervalo
        setTimeout(check, interval);
      };

      check();
    });
  }
}