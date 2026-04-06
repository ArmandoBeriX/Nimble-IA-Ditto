// src/lib/schema-cache.ts
import Dexie, { liveQuery } from "dexie";
import { createMemo, createRoot, createSignal, type Accessor, type Setter } from "solid-js";
import type { TableDef, TableField } from "../types/schema";

/* ─────────────────────────── Types ─────────────────────────── */

export type SettingEntry = {
  get: Accessor<any>;
  set: (v: any) => void;
  unsub?: () => void;
  disposeSignal?: () => void;
};

/* ─────────────────────────── localStorage helpers ──────────────────────────
 *
 * Por qué localStorage en lugar de Dexie para sesión:
 *
 * Dexie es asíncrono. En cada F5, el componente de autenticación leía la
 * sesión antes de que llegara la primera emisión del liveQuery → veía
 * undefined → redirigía al login aunque el usuario estuviera autenticado.
 *
 * localStorage resuelve esto porque:
 *   1. SÍNCRONO — la lectura es instantánea, sin Promises ni callbacks.
 *      watchSession() inicializa el signal con el valor real en la misma
 *      línea, antes de que ningún efecto o componente lo lea.
 *   2. PERSISTE entre pestañas y entre F5 — ideal para sesiones de usuario.
 *      Cada pestaña ve el mismo estado de autenticación.
 *   3. LOGOUT = clearAllSession() — limpia solo las keys de esta app
 *      (identificadas por LS_PREFIX). Nada más del localStorage se toca.
 *   4. Sin liveQuery, sin debounce, sin gestión de expiración, sin Promises.
 *
 * Si en el futuro necesitaras sesión aislada por pestaña, basta con
 * reemplazar localStorage por sessionStorage aquí — el API es idéntico.
 */
const LS_PREFIX = "__session__";

const lsKey = (name: string) => `${LS_PREFIX}${name}`;

function lsRead(name: string): any {
  try {
    const raw = localStorage.getItem(lsKey(name));
    if (raw === null) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function lsWrite(name: string, value: any): void {
  try {
    if (value === undefined || value === null) {
      localStorage.removeItem(lsKey(name));
    } else {
      localStorage.setItem(lsKey(name), JSON.stringify(value));
    }
  } catch (e) {
    console.warn(`SchemaCache.lsWrite: no se pudo escribir "${name}" en localStorage`, e);
  }
}

function lsDelete(name: string): void {
  try { localStorage.removeItem(lsKey(name)); } catch { }
}

function lsClearAll(): void {
  // Solo elimina las keys de ESTA app, no todo localStorage
  const toDelete: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(LS_PREFIX)) toDelete.push(k);
  }
  toDelete.forEach(k => localStorage.removeItem(k));
}

function lsGetAll(): Record<string, any> {
  const result: Record<string, any> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(LS_PREFIX)) continue;
    const name = k.slice(LS_PREFIX.length);
    result[name] = lsRead(name);
  }
  return result;
}

/* ─────────────────────────── SchemaCache ─────────────────────────── */

export class SchemaCache {
  private db: Dexie;

  // ── Source signals ────────────────────────────────────────────────────────
  // Asignados dentro del callback de createRoot() — TS no puede verificarlo, de ahí los !
  private readonly _tableDefs!: Accessor<TableDef[]>;
  private readonly _setTableDefs!: Setter<TableDef[]>;
  private readonly _tableFields!: Accessor<TableField[]>;
  private readonly _setTableFields!: Setter<TableField[]>;

  // ── Derived maps (createMemo) ─────────────────────────────────────────────
  private readonly _tablesById!: Accessor<Map<string, TableDef>>;
  private readonly _tablesByIdentifier!: Accessor<Map<string, TableDef>>;
  private readonly _fieldsById!: Accessor<Map<string, TableField>>;
  private readonly _fieldsByIdentifier!: Accessor<Map<string, TableField>>;
  private readonly _tableFieldsMap!: Accessor<Map<string, TableField[]>>;

  // ── Schema ready ──────────────────────────────────────────────────────────
  private _schemaReadyResolve!: () => void;
  private _schemaLoaded = false;
  readonly schemaReadyPromise!: Promise<void>;

  // ── Main createRoot dispose ───────────────────────────────────────────────
  private _disposeRoot!: () => void;

  // ── liveQuery cleanup ─────────────────────────────────────────────────────
  private _unsubDefs: (() => void) | null = null;
  private _unsubFields: (() => void) | null = null;

  // ── Session storage (localStorage-backed, síncrono) ───────────────────────
  private sessionMap = new Map<string, SettingEntry>();
  // Timers específicos para session (debounce y duración)
  private sessionDebounceMap = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionDurationMap = new Map<string, ReturnType<typeof setTimeout>>();
  private sessionExpiryMap = new Map<string, number>();

  // ── Value storage (in-memory reactive) ───────────────────────────────────
  private valueMap = new Map<string, SettingEntry>();
  private valueDebounceMap = new Map<string, ReturnType<typeof setTimeout>>();
  private valueDurationMap = new Map<string, ReturnType<typeof setTimeout>>();
  private valueExpiryMap = new Map<string, number>();

  constructor(params: { dbOrManager: Dexie | any }) {
    const { dbOrManager } = params;
    this.db =
      typeof dbOrManager?.dbInstance === "function"
        ? dbOrManager.dbInstance()
        : (dbOrManager as Dexie);

    this.schemaReadyPromise = new Promise<void>((resolve) => {
      this._schemaReadyResolve = resolve;
    });

    // Todos los primitivos reactivos ESTÁTICOS viven aquí (schema defs/fields).
    // Los signals dinámicos (watchSession, watchValue) usan _createTrackedSignal,
    // que les da su propio mini-root en lugar de depender de este.
    const self = this as any;
    self._disposeRoot = createRoot((dispose) => {
      const [getTables, setTables] = createSignal<TableDef[]>([]);
      const [getFields, setFields] = createSignal<TableField[]>([]);

      self._tableDefs    = getTables;
      self._setTableDefs = setTables;
      self._tableFields    = getFields;
      self._setTableFields = setFields;

      self._tablesById = createMemo(() => {
        const m = new Map<string, TableDef>();
        for (const t of getTables()) if (t.id) m.set(String(t.id), t);
        return m;
      });

      self._tablesByIdentifier = createMemo(() => {
        const m = new Map<string, TableDef>();
        for (const t of getTables()) if (t.identifier) m.set(t.identifier, t);
        return m;
      });

      self._fieldsById = createMemo(() => {
        const m = new Map<string, TableField>();
        for (const f of getFields()) if (f.id) m.set(String(f.id), f);
        return m;
      });

      self._fieldsByIdentifier = createMemo(() => {
        const m = new Map<string, TableField>();
        for (const f of getFields()) {
          if (f.identifier && f.tableIdentifier)
            m.set(`${f.tableIdentifier}-${f.identifier}`, f);
        }
        return m;
      });

      self._tableFieldsMap = createMemo(() => {
        const m = new Map<string, TableField[]>();
        for (const f of getFields()) {
          const arr = m.get(f.tableIdentifier) ?? [];
          arr.push(f);
          m.set(f.tableIdentifier, arr);
        }
        return m;
      });

      return dispose;
    });
  }

  // ═══════════════════════════════════════════════════════════════
  // _createTrackedSignal — signal con su propio mini-root
  // ═══════════════════════════════════════════════════════════════

  /**
   * Crea un [get, set, disposeSignal] donde el signal vive dentro de su
   * propio createRoot.
   *
   * SchemaCache se instancia dentro de callbacks async (después de varios
   * awaits), rompiendo la cadena de owner de SolidJS. Un createSignal()
   * suelto en ese contexto produce "computations created outside a createRoot
   * will never be disposed" y puede filtrar memos o efectos que lo lean.
   *
   * Solución: cada signal dinámico obtiene su propio mini-root.
   * disposeSignal() lo destruye junto con cualquier computation dependiente.
   *
   * Uso:
   *   const [get, set, disposeSignal] = this._createTrackedSignal(initialValue);
   *   map.set(key, { get, set: v => set(v), disposeSignal });
   *   // Al limpiar:
   *   entry.disposeSignal?.();
   */
  private _createTrackedSignal<T>(initialValue: T): [Accessor<T>, Setter<T>, () => void] {
    let getter!: Accessor<T>;
    let setter!: Setter<T>;

    // createRoot retorna lo que su callback retorna (la función dispose)
    const disposeSignal = createRoot((dispose) => {
      const [g, s] = createSignal<T>(initialValue);
      getter = g;
      setter = s;
      return dispose;
    });

    return [getter, setter, disposeSignal];
  }

  // ═══════════════════════════════════════════════════════════════
  // Llamado por RecordsManagerSingleton tras migración/openQuick
  // ═══════════════════════════════════════════════════════════════

  /**
   * Empuja un conjunto de defs+fields conocidos al cache y resuelve
   * schemaReadyPromise. Llamado una vez por el singleton con datos leídos
   * directamente desde Dexie (no desde liveQuery) para evitar race conditions
   * con el primer callback de liveQuery que devuelve arrays vacíos.
   */
  applySchema(defs: TableDef[], fields: TableField[]): void {
    this._setTableDefs(defs);
    this._setTableFields(fields);

    if (!this._schemaLoaded) {
      this._schemaLoaded = true;
      this._schemaReadyResolve();
      console.log(`SchemaCache: ready — ${defs.length} tables, ${fields.length} fields`);
    }
  }

  /**
   * Inicia liveQuery sobre table_defs y table_fields para actualizaciones
   * reactivas tras la carga inicial (cambios de schema en caliente, admin, etc.)
   */
  startWatching(): void {
    if (this._unsubDefs || this._unsubFields) return;

    const defsTable   = () => (this.db as any).table("table_defs");
    const fieldsTable = () => (this.db as any).table("table_fields");

    const subDefs = liveQuery(() => defsTable().toArray()).subscribe({
      next:  (rows) => this._setTableDefs(rows as TableDef[]),
      error: (err)  => console.error("SchemaCache: table_defs liveQuery error", err),
    });

    const subFields = liveQuery(() => fieldsTable().toArray()).subscribe({
      next:  (rows) => this._setTableFields(rows as TableField[]),
      error: (err)  => console.error("SchemaCache: table_fields liveQuery error", err),
    });

    this._unsubDefs   = () => { try { subDefs.unsubscribe();   } catch { } };
    this._unsubFields = () => { try { subFields.unsubscribe(); } catch { } };
  }

  // ═══════════════════════════════════════════════════════════════
  // Public schema API
  // ═══════════════════════════════════════════════════════════════

  async waitForSchemaReady(): Promise<void> { return this.schemaReadyPromise; }
  isSchemaReady(): boolean                  { return this._schemaLoaded; }

  get tableDefs():   Accessor<TableDef[]>   { return this._tableDefs; }
  get tableFields(): Accessor<TableField[]> { return this._tableFields; }

  getTable(key: string): TableDef | undefined {
    return this._tablesById().get(key) ?? this._tablesByIdentifier().get(key);
  }

  getTables(): Record<string, TableDef> {
    const result: Record<string, TableDef> = {};
    for (const [key, table] of this._tablesByIdentifier().entries()) result[key] = table;
    return result;
  }

  getField(key: string, tableKey?: string): TableField | undefined {
    const byId = this._fieldsById().get(String(key));
    if (byId) return byId;
    if (!tableKey) return undefined;
    const tableIdentifier = this.getTable(tableKey)?.identifier;
    if (!tableIdentifier) return undefined;
    return (
      this._fieldsByIdentifier().get(`${tableIdentifier}-${key}`) ||
      this._fieldsByIdentifier().get(`${tableIdentifier}-${key}_id`)
    );
  }

  getTableFieldsFor(key: string): TableField[] {
    const tableIdentifier = this.getTable(key)?.identifier ?? "";
    return (this._tableFieldsMap().get(tableIdentifier) ?? []).sort(
      (a, b) => (a.position ?? 0) - (b.position ?? 0)
    );
  }

  observeTable<T = any>(key: string, onChange: (rows: T[]) => void) {
    if (!key || !onChange) return;
    const tableIdentifier = this.getTable(key)?.identifier;
    if (!tableIdentifier) { console.warn("observeTable: table not found", key); return; }
    const dexieTable = (this.db as any).table(tableIdentifier);
    if (!dexieTable) { console.warn("observeTable: Dexie table not found", tableIdentifier); return; }
    const sub = liveQuery(() => dexieTable.toArray()).subscribe({
      next:  (rows) => onChange(rows as T[]),
      error: (err)  => console.error(`observeTable[${tableIdentifier}] error`, err),
    });
    return () => { try { sub.unsubscribe(); } catch { } };
  }

  // ═══════════════════════════════════════════════════════════════
  // Cleanup
  // ═══════════════════════════════════════════════════════════════

  stop() {
    // Detener liveQuery del schema
    this._unsubDefs?.();
    this._unsubFields?.();
    this._unsubDefs   = null;
    this._unsubFields = null;

    // Destruir el root principal (schema signals + memos)
    this._disposeRoot();

    // Limpiar session: desuscribir listeners de storage y destruir mini-roots.
    // NO borramos localStorage aquí — solo el logout debe hacerlo.
    for (const [, e] of this.sessionMap) {
      try { e.unsub?.();         } catch { }
      try { e.disposeSignal?.(); } catch { }
    }
    this.sessionMap.clear();
    // Limpiar timers de session
    for (const t of this.sessionDebounceMap.values()) clearTimeout(t);
    this.sessionDebounceMap.clear();
    for (const t of this.sessionDurationMap.values()) clearTimeout(t);
    this.sessionDurationMap.clear();
    this.sessionExpiryMap.clear();

    // Limpiar value: destruir mini-roots y cancelar timers
    for (const [, e] of this.valueMap) {
      try { e.unsub?.();         } catch { }
      try { e.disposeSignal?.(); } catch { }
    }
    this.valueMap.clear();
    for (const t of this.valueDebounceMap.values()) clearTimeout(t);
    this.valueDebounceMap.clear();
    for (const t of this.valueDurationMap.values()) clearTimeout(t);
    this.valueDurationMap.clear();
    this.valueExpiryMap.clear();
  }

  // ═══════════════════════════════════════════════════════════════
  // Value API — in-memory reactive store
  // ═══════════════════════════════════════════════════════════════

  watchValue(name: string, defaultValue?: any): Accessor<any> {
    if (!name) {
      const [g] = this._createTrackedSignal<any>(undefined);
      return g;
    }
    const existing = this.valueMap.get(name);
    if (existing) return existing.get;

    const [get, set, disposeSignal] = this._createTrackedSignal<any>(defaultValue);
    this.valueMap.set(name, { get, set: (v) => set(v), disposeSignal });
    return get;
  }

  setValue(name: string, value: any, wait = 0, duration = 0): void {
    if (!name) return;
    if (this.valueDebounceMap.has(name)) {
      clearTimeout(this.valueDebounceMap.get(name));
      this.valueDebounceMap.delete(name);
    }
    if (wait <= 0) { this._applyValueChange(name, value, duration); return; }
    this.valueDebounceMap.set(name, setTimeout(() => {
      this._applyValueChange(name, value, duration);
      this.valueDebounceMap.delete(name);
    }, wait));
  }

  private _applyValueChange(name: string, value: any, duration = 0): void {
    const entry = this.valueMap.get(name);
    if (entry) {
      entry.set(value);
    } else {
      const [get, set, disposeSignal] = this._createTrackedSignal<any>(value);
      this.valueMap.set(name, { get, set: (v) => set(v), disposeSignal });
    }

    if (duration > 0) {
      this.valueExpiryMap.set(name, Date.now() + duration);
      if (this.valueDurationMap.has(name)) clearTimeout(this.valueDurationMap.get(name));
      this.valueDurationMap.set(name, setTimeout(() => this.deleteValue(name), duration));
    } else {
      this.valueExpiryMap.delete(name);
      if (this.valueDurationMap.has(name)) {
        clearTimeout(this.valueDurationMap.get(name));
        this.valueDurationMap.delete(name);
      }
    }
  }

  deleteValue(name: string): void {
    if (!name) return;
    if (this.valueDebounceMap.has(name)) { clearTimeout(this.valueDebounceMap.get(name)); this.valueDebounceMap.delete(name); }
    if (this.valueDurationMap.has(name)) { clearTimeout(this.valueDurationMap.get(name)); this.valueDurationMap.delete(name); }
    this.valueExpiryMap.delete(name);
    const entry = this.valueMap.get(name);
    if (entry) {
      entry.set(undefined);
      entry.disposeSignal?.();
      this.valueMap.delete(name);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Session API — localStorage-backed reactive store
  // ═══════════════════════════════════════════════════════════════

  /**
   * Retorna un Accessor reactivo para la key de sesión dada.
   *
   * SÍNCRONO: el signal se inicializa con el valor real de localStorage
   * en la misma llamada, antes de que ningún efecto o componente lo lea.
   * Elimina la race condition que causaba redirecciones al login en F5.
   *
   * También escucha el evento nativo "storage" del navegador para
   * sincronizar automáticamente entre pestañas.
   */
  watchSession(name: string, defaultValue?: any): Accessor<any> {
    if (!name) {
      const [g] = this._createTrackedSignal<any>(undefined);
      return g;
    }

    const existing = this.sessionMap.get(name);
    if (existing) return existing.get;

    // Lectura síncrona — valor real disponible de inmediato
    const stored  = lsRead(name);
    const initial = stored !== undefined ? stored : defaultValue;

    const [get, set, disposeSignal] = this._createTrackedSignal<any>(initial);

    // Sincronización entre pestañas vía evento nativo del navegador
    const onStorage = (e: StorageEvent) => {
      if (e.key !== lsKey(name)) return;
      try {
        const val = e.newValue !== null ? JSON.parse(e.newValue) : undefined;
        set(val);
      } catch {
        set(undefined);
      }
    };
    window.addEventListener("storage", onStorage);

    this.sessionMap.set(name, {
      get,
      set: (v: any) => set(v),
      disposeSignal,
      unsub: () => window.removeEventListener("storage", onStorage),
    });

    return get;
  }

  /**
   * Persiste un valor en localStorage y actualiza el signal reactivo.
   * Soporta:
   *   - `wait` (ms): debounce para escrituras frecuentes.
   *   - `duration` (ms): tiempo de vida del valor; tras él se elimina automáticamente.
   * Si `wait` > 0, la escritura real se retrasa y cualquier llamada anterior en el
   * mismo `name` se cancela. Si `duration` > 0, se programa la eliminación.
   */
  setSession(name: string, value: any, wait = 0, duration = 0): void {
    if (!name) return;

    // Cancelar debounce anterior
    const existingDebounce = this.sessionDebounceMap.get(name);
    if (existingDebounce) {
      clearTimeout(existingDebounce);
      this.sessionDebounceMap.delete(name);
    }

    if (wait <= 0) {
      this._applySessionChange(name, value, duration);
    } else {
      this.sessionDebounceMap.set(name, setTimeout(() => {
        this._applySessionChange(name, value, duration);
        this.sessionDebounceMap.delete(name);
      }, wait));
    }
  }

  private _applySessionChange(name: string, value: any, duration: number): void {
    // Escribir en localStorage (síncrono)
    lsWrite(name, value);

    // Actualizar signal si ya existe, o crear entry si no estaba siendo observado
    const entry = this.sessionMap.get(name);
    if (entry) {
      entry.set(value);
    } else {
      // No estaba siendo observado → creamos entry para que watchSession futuras lo vean
      const [get, set, disposeSignal] = this._createTrackedSignal<any>(value);
      const onStorage = (e: StorageEvent) => {
        if (e.key !== lsKey(name)) return;
        try {
          const val = e.newValue !== null ? JSON.parse(e.newValue) : undefined;
          set(val);
        } catch { set(undefined); }
      };
      window.addEventListener("storage", onStorage);
      this.sessionMap.set(name, {
        get,
        set: (v: any) => set(v),
        disposeSignal,
        unsub: () => window.removeEventListener("storage", onStorage),
      });
    }

    // Manejar duración (auto‑eliminación)
    if (duration > 0) {
      // Cancelar timer anterior si existe
      const existingTimer = this.sessionDurationMap.get(name);
      if (existingTimer) clearTimeout(existingTimer);

      this.sessionExpiryMap.set(name, Date.now() + duration);
      this.sessionDurationMap.set(name, setTimeout(() => {
        this.deleteSession(name);
      }, duration));
    } else {
      // Si duration es 0, limpiar cualquier expiración pendiente
      this.sessionExpiryMap.delete(name);
      const existingTimer = this.sessionDurationMap.get(name);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.sessionDurationMap.delete(name);
      }
    }
  }

  /**
   * Elimina una key de sesión de localStorage y pone su signal a undefined.
   * También cancela cualquier timer de debounce o duración pendiente.
   */
  deleteSession(name: string): void {
    if (!name) return;

    // Cancelar debounce pendiente
    const debounceTimer = this.sessionDebounceMap.get(name);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      this.sessionDebounceMap.delete(name);
    }

    // Cancelar timer de duración
    const durationTimer = this.sessionDurationMap.get(name);
    if (durationTimer) {
      clearTimeout(durationTimer);
      this.sessionDurationMap.delete(name);
    }

    this.sessionExpiryMap.delete(name);

    lsDelete(name);

    const entry = this.sessionMap.get(name);
    if (entry) {
      entry.set(undefined);
      // No disposeSignal aquí: el accessor puede seguir vivo en componentes.
      // disposeSignal ocurre solo en stop().
    }
  }

  /**
   * Limpia TODA la sesión (solo las keys de esta app en localStorage).
   * Llamar únicamente en logout(). Los signals se ponen a undefined para
   * que los guards de autenticación reaccionen inmediatamente sin recarga.
   *
   * Síncrono — ya no es async.
   */
  clearAllSession(): void {
    lsClearAll();

    for (const [, e] of this.sessionMap) {
      e.set(undefined);
      // No unsub ni disposeSignal — los accessors deben seguir reactivos
      // para el ciclo login → logout → login sin recarga completa.
    }
  }

  /**
   * Retorna todas las keys de sesión actuales como objeto plano.
   * Síncrono — ya no es async.
   */
  getAllSession(): Record<string, any> {
    return lsGetAll();
  }
}