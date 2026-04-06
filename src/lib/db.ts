// src/lib/db.ts
import Dexie from "dexie";
import { SyncStatusLabels, TableDef, TableField } from "../types/schema";

/**
 * Lo que guardamos en la tabla 'meta' de IndexedDB.
 * Solo el número de versión — el schema completo vive en table_defs/table_fields.
 */
type StoredSchemaMeta = {
  k: "schema";
  version: number;
  savedAt: string;
};

/**
 * Lo que guardamos en localStorage.
 *
 * ─ version : número de versión Dexie actual
 * ─ hash    : huella del spec estructural (detectar si hay que migrar)
 * ─ stores  : resultado de buildStoresFromSpec — lo que Dexie necesita
 *             para abrir la DB sin leer IndexedDB primero (openQuick)
 *
 * tableDefs / tableFields completos NO se guardan aquí.
 * El schema de aplicación vive en las tablas 'table_defs' y 'table_fields'
 * de IndexedDB. Para la detección de renombres entre versiones, se leen
 * esas tablas una vez que la DB está abierta con los stores del cache.
 */
type LocalSchemaCache = {
  version: number;
  hash: string;
  stores: Record<string, string>;
};

/**
 * Tipo interno para la lógica de migración.
 * Se construye leyendo table_defs/table_fields desde IndexedDB.
 */
type SchemaMigrationState = {
  version: number;
  tableDefs: TableDef[];
  tableFields: TableField[];
};

const metaFields: Omit<TableField, 'id'>[] = [
  {
    identifier: "id",
    name: "ID",
    description: "Identificador único, clave primaria",
    fieldFormat: "string",
    position: 0,
  },
  {
    identifier: "createdAt",
    name: "Creado",
    description: "Fecha y hora de creación del registro en el sistema",
    fieldFormat: "datetime",
    position: 101,
  },
  {
    identifier: "updatedAt",
    name: "Actualizado",
    description: "Fecha y hora de la última actualización del registro",
    fieldFormat: "datetime",
    position: 102,
  },
  {
    identifier: "authorId",
    name: "Autor",
    description: "Usuario que creó el registro",
    fieldFormat: "relation",
    relationTableIdentifier: "users",
    position: 103,
  },
  {
    identifier: "syncStatus",
    name: "Sincronización",
    description: "Estado de sincronización del registro con el servidor",
    fieldFormat: "list",
    storeData: {
      posibleValues: Object.fromEntries(
        Object.entries(SyncStatusLabels).map(([key, label], index) => [
          key,
          { label, position: index },
        ])
      ),
    },
    position: 104,
  },
];

export const DB_NAME = "NimbleAI";
const META_KEY = "schema";
export const DEFAULT_FIELDS = ["id", "authorId", "createdAt", "updatedAt", "syncStatus"];

const LS_KEY = (name: string) => `nimbleai_schema_${name}`;
const LS_INIT_KEY = (name: string) => `nimbleai_initialized_${name}`;

// ── buildStoresFromSpec ─────────────────────────────────────────────────────

function buildStoresFromSpec(tableSpec: TableDef[]): Record<string, string> {
  const stores: Record<string, string> = {};

  for (const t of tableSpec) {
    const parts = [...DEFAULT_FIELDS];

    for (const f of (t.tableFields ?? [])) {
      if (f.isFilter || f.isUnique) {
        let token = f.isUnique ? "&" : f.multiple ? "*" : "";
        token += (f.isUnique && f.uniqueKeys?.length)
          ? `[${[f.identifier, ...new Set(f.uniqueKeys)].join('+')}]`
          : f.identifier;
        parts.push(token);
      }
    }

    stores[t.identifier] = parts.filter((v, i, a) => a.indexOf(v) === i).join(",");
  }

  return { ...stores, meta: "k", session: "name" };
}

// ── needsMigrationFromSpec ──────────────────────────────────────────────────

function needsMigrationFromSpec(prev?: SchemaMigrationState, nextSpec?: TableDef[]): boolean {
  if (!prev) return true;

  const nextTables = nextSpec ?? [];
  const nextFields = nextTables.flatMap(t => t.tableFields ?? []);
  const prevTablesById = new Map(prev.tableDefs.map(t => [t.id, t]));
  const prevFieldsById = new Map(prev.tableFields.map(f => [f.id, f]));

  for (const nt of nextTables) {
    const pt = prevTablesById.get(nt.id);
    if (!pt || pt.identifier !== nt.identifier) return true;
  }

  for (const nf of nextFields) {
    const pf = prevFieldsById.get(nf.id);
    if (!pf) {
      if (nf.isFilter || nf.isUnique) return true;
      continue;
    }
    if (
      Boolean(pf.isFilter) !== Boolean(nf.isFilter) ||
      Boolean(pf.isUnique) !== Boolean(nf.isUnique) ||
      Boolean(pf.multiple) !== Boolean(nf.multiple)
    ) return true;
    if ((pf.isFilter || nf.isFilter) && pf.identifier !== nf.identifier) return true;
  }

  return false;
}

// ── buildMigrationMappingsFromSpec ──────────────────────────────────────────

function buildMigrationMappingsFromSpec(prev?: SchemaMigrationState, nextSpec?: TableDef[]) {
  const tableRenames: { oldName: string; newName: string }[] = [];
  const fieldRenamesByTable = new Map<string, { oldId: string; oldIdentifier: string; newIdentifier: string }[]>();

  if (!prev) return { tableRenames, fieldRenamesByTable };

  const nextTables = nextSpec ?? [];
  const nextFields = nextTables.flatMap(t => t.tableFields ?? []);
  const nextTablesById = new Map(nextTables.map(t => [t.id, t]));
  const prevFieldsById = new Map(prev.tableFields.map(f => [f.id, f]));
  const nextFieldsById = new Map(nextFields.map(f => [f.id, f]));

  for (const pt of prev.tableDefs) {
    const nt = nextTablesById.get(pt.id);
    if (nt && pt.identifier !== nt.identifier)
      tableRenames.push({ oldName: pt.identifier, newName: nt.identifier });
  }

  for (const [fid, pf] of prevFieldsById) {
    const nf = nextFieldsById.get(fid);
    if (!nf) continue;

    const prevTable = prev.tableDefs.find(t => t.identifier === pf.tableIdentifier);
    const nextTable = nextTables.find(t => t.id === (prevTable?.id ?? "")) ??
      nextTables.find(t => t.identifier === nf.tableIdentifier);
    const targetTableIdentifier = nextTable ? nextTable.identifier : nf.tableIdentifier;

    if (
      pf.identifier !== nf.identifier ||
      pf.tableIdentifier !== nf.tableIdentifier ||
      tableRenames.find(r => r.oldName === pf.tableIdentifier)
    ) {
      const arr = fieldRenamesByTable.get(targetTableIdentifier) ?? [];
      arr.push({ oldId: fid, oldIdentifier: pf.identifier, newIdentifier: nf.identifier });
      fieldRenamesByTable.set(targetTableIdentifier, arr);
    }
  }

  return { tableRenames, fieldRenamesByTable };
}

// ── NimbleDBManager ─────────────────────────────────────────────────────────

export class NimbleDBManager {
  private name = DB_NAME;
  private db?: Dexie;
  private currentVersion = 1;

  private static instances = new Map<string, NimbleDBManager>();
  private static schemaCache = new Map<string, LocalSchemaCache>();

  private migrationPromise?: Promise<{ migrated: boolean; newVersion?: number }>;

  constructor(name?: string) {
    if (name) this.name = name;
    this.loadFromLocalStorage();
  }

  public static async getInstance(name?: string): Promise<NimbleDBManager> {
    const dbName = name || DB_NAME;
    if (!this.instances.has(dbName)) this.instances.set(dbName, new NimbleDBManager(dbName));
    return this.instances.get(dbName)!;
  }

  // ── localStorage — solo version + hash + stores ─────────────────────────

  private loadFromLocalStorage(): void {
    try {
      // Limpiar claves del formato viejo si existen
      // El formato anterior usaba claves separadas: nimbleai_schema_version_X e
      // nimbleai_initialized_X además de nimbleai_schema_X con { tableDefs, tableFields, hash }.
      // Las eliminamos para no confundir isInitialized().
      const oldVersionKey = `nimbleai_schema_version_${this.name}`;
      if (localStorage.getItem(oldVersionKey)) {
        localStorage.removeItem(oldVersionKey);
      }

      const raw = localStorage.getItem(LS_KEY(this.name));
      if (!raw) return;

      const parsed = JSON.parse(raw) as Partial<LocalSchemaCache>;

      // Validar formato nuevo: { version (int > 0), hash (string), stores (object) }
      // El formato viejo tenía { tableDefs, tableFields, hash } sin version ni stores.
      // Si no pasa la validación, descartamos y dejamos que migrateSchema reconstruya.
      const { version, hash, stores } = parsed;
      if (
        typeof version !== 'number' ||
        !Number.isInteger(version) ||
        version < 1 ||
        typeof hash !== 'string' ||
        typeof stores !== 'object' ||
        stores === null
      ) {
        console.warn("NimbleDB: formato de localStorage obsoleto o inválido, limpiando…");
        this.clearLocalStorage();
        return;
      }

      NimbleDBManager.schemaCache.set(this.name, { version, hash, stores });
    } catch (e) {
      console.warn("NimbleDB: error leyendo localStorage:", e);
      this.clearLocalStorage();
    }
  }

  private saveToLocalStorage(version: number, tableSpec: TableDef[]): void {
    try {
      const cache: LocalSchemaCache = {
        version,
        hash: this.generateHash(tableSpec),
        stores: buildStoresFromSpec(tableSpec),
      };
      localStorage.setItem(LS_KEY(this.name), JSON.stringify(cache));
      localStorage.setItem(LS_INIT_KEY(this.name), 'true');
      NimbleDBManager.schemaCache.set(this.name, cache);
    } catch (e) {
      console.warn("NimbleDB: error guardando en localStorage:", e);
    }
  }

  private clearLocalStorage(): void {
    localStorage.removeItem(LS_KEY(this.name));
    localStorage.removeItem(LS_INIT_KEY(this.name));
    NimbleDBManager.schemaCache.delete(this.name);
  }

  /**
   * Hash estructural del spec — solo los campos que afectan a Dexie:
   * id, identifier, isFilter, isUnique, multiple, uniqueKeys.
   * Se usa para detectar si el spec cambió sin iterar arrays completos.
   */
  private generateHash(tableSpec: TableDef[]): string {
    return JSON.stringify(
      tableSpec.map(t => ({
        id: t.id,
        identifier: t.identifier,
        fields: (t.tableFields ?? []).map(f => ({
          id: f.id,
          identifier: f.identifier,
          isFilter: f.isFilter ?? false,
          isUnique: f.isUnique ?? false,
          multiple: f.multiple ?? false,
          uniqueKeys: f.uniqueKeys ?? [],
        })).sort((a, b) => a.id.localeCompare(b.id)),
      })).sort((a, b) => a.id.localeCompare(b.id))
    );
  }

  // ── Abrir DB ─────────────────────────────────────────────────────────────

  /**
   * Abre la DB usando los stores del cache de localStorage.
   * Si no hay cache, abre con versión 1 (solo meta + session) — esto solo
   * ocurre en el primer arranque antes de cualquier migración.
   */
  private async openWithCachedStores(): Promise<void> {
    if (this.db && (this.db as any).isOpen()) return;

    const cached = NimbleDBManager.schemaCache.get(this.name);
    this.db = new Dexie(this.name);

    if (cached) {
      this.db.version(cached.version).stores(cached.stores);
      this.currentVersion = cached.version;
    } else {
      // Primer arranque: abrimos mínimo para poder leer meta si existe
      this.db.version(1).stores({ meta: "k", session: "name" });
      try {
        await this.db.open();
        const meta = await (this.db as any).table("meta").get(META_KEY) as StoredSchemaMeta | undefined;
        if (meta?.version && meta.version > 1) {
          // La DB tiene datos pero perdimos el localStorage (p.ej. navegador limpiado).
          // Cerramos y reabrimos sin stores declarados — Dexie abrirá en modo
          // "observe existing" y podremos leer table_defs para reconstruir el cache.
          await this.db.close();
          this.db = new Dexie(this.name);
          this.db.version(meta.version).stores({});  // stores vacío = no declaramos nada nuevo
          this.currentVersion = meta.version;
        } else {
          return; // DB nueva, ya está abierta con version 1
        }
      } catch {
        // DB nueva sin meta — quedamos con la instancia version 1 ya abierta
        return;
      }
    }

    await this.db.open();
  }

  /**
   * Lee table_defs y table_fields desde IndexedDB para obtener el estado
   * del schema previo (necesario para detección de renombres en migración).
   *
   * Solo funciona si la DB ya está abierta con los stores correctos.
   */
  private async readSchemaFromDB(): Promise<SchemaMigrationState | undefined> {
    if (!this.db || !(this.db as any).isOpen()) return undefined;
    try {
      const defs: TableDef[] = await (this.db as any).table("table_defs").toArray();
      const fields: TableField[] = await (this.db as any).table("table_fields").toArray();
      if (!defs.length) return undefined;
      return { version: this.currentVersion, tableDefs: defs, tableFields: fields };
    } catch {
      return undefined;
    }
  }

  // ── stampSystemFields ────────────────────────────────────────────────────

  /**
   * Añade syncStatus=0, createdAt y updatedAt a cada registro antes de
   * escribirlo en table_defs / table_fields.
   *
   * Sin estos campos los registros son INVISIBLES para useRecordQuery porque
   * prepareFilters() inyecta { syncStatus: { op:'!=', v:3 } } en todo query.
   * IndexedDB filtra por el índice de syncStatus y los registros sin ese
   * campo quedan fuera del rango → resultado vacío.
   */
  private stampSystemFields<T extends object>(records: T[]): T[] {
    const now = new Date().toISOString();

    return records.map(r => {
      const result: any = { syncStatus: 0, createdAt: now, updatedAt: now };
      Object.entries(r).forEach(([k, v]) => result[k] = typeof v === 'boolean' ? (v ? 1 : 0) : v);
      return result as T;
    });
  }

  // ── buildAugmentedFields ─────────────────────────────────────────────────

  private buildAugmentedFields(tableSpec: TableDef[]): TableField[] {
    const augmented: TableField[] = [...tableSpec.flatMap(t => t.tableFields ?? [])];

    for (const t of tableSpec) {
      for (const field of metaFields) {
        if (augmented.find(f => f.tableIdentifier === t.identifier && f.identifier === field.identifier)) continue;
        augmented.push({
          id: crypto.randomUUID(),
          tableIdentifier: t.identifier,
          isFilter: true,
          isSearchable: false,
          isUnique: false,
          multiple: false,
          isEditable: false,
          isVisible: true,
          history: false,
          relationQuery: {},
          default: null,
          position: -1,
          ...field,
        } as TableField);
      }
    }
    return augmented;
  }

  // ── syncSchemaTables ─────────────────────────────────────────────────────

  /**
   * Garantiza que table_defs y table_fields estén pobladas en IndexedDB.
   * Solo escribe si table_defs está vacía — sin I/O extra en arranques normales.
   */
  private async syncSchemaTables(db: Dexie, tableSpec: TableDef[], augmentedFields: TableField[]): Promise<void> {
    try {
      const defsTable = (db as any).table("table_defs");
      const fieldsTable = (db as any).table("table_fields");

      if (await defsTable.count() > 0) return;

      console.log("NimbleDB: table_defs vacía, repoblando…");
      const defsToStore = tableSpec.map(({ tableFields: _tf, ...rest }) => rest);

      await defsTable.clear();
      await fieldsTable.clear();
      await defsTable.bulkPut(this.stampSystemFields(defsToStore));
      await fieldsTable.bulkPut(this.stampSystemFields(augmentedFields));
      console.log(`NimbleDB: ${defsToStore.length} tablas y ${augmentedFields.length} campos escritos`);
    } catch (e) {
      console.warn("NimbleDB: syncSchemaTables error:", e);
    }
  }

  // ── normalizeTableFields ─────────────────────────────────────────────────

  private normalizeTableFields(tableSpec: TableDef[]): TableDef[] {
    return tableSpec.map(t => ({
      ...t,
      tableFields: (t.tableFields ?? []).map((f, idx) => ({
        isSearchable: false,
        isFilter: false,
        isUnique: false,
        multiple: false,
        isEditable: true,
        isVisible: true,
        history: true,
        storeData: {},
        relationQuery: {},
        default: null,
        position: idx,
        ...f,
      } as TableField)),
    }));
  }

  // ── migrateSchema ────────────────────────────────────────────────────────

  public async migrateSchema(tableSpec: TableDef[]): Promise<{ migrated: boolean; newVersion?: number }> {
    if (this.migrationPromise) return this.migrationPromise;

    tableSpec = this.normalizeTableFields(tableSpec);
    const augmentedFields = this.buildAugmentedFields(tableSpec);
    const newHash = this.generateHash(tableSpec);
    const cached = NimbleDBManager.schemaCache.get(this.name);

    // ── Salida rápida: hash idéntico → sin cambios estructurales ───────────
    if (cached && cached.hash === newHash) {
      console.log("Using cached schema - no migration needed");
      await this.openWithCachedStores();
      await this.syncSchemaTables(this.db!, tableSpec, augmentedFields);
      return { migrated: false };
    }

    // ── Abrir DB con stores previos para poder leer el schema anterior ─────
    await this.openWithCachedStores();
    const prev = await this.readSchemaFromDB();

    // ── Sin migración estructural Dexie (campos no indexados cambiaron) ────
    if (!needsMigrationFromSpec(prev, tableSpec)) {
      await this.syncSchemaTables(this.db!, tableSpec, augmentedFields);
      this.saveToLocalStorage(this.currentVersion, tableSpec);
      return { migrated: false };
    }

    // ── Migración completa: nueva versión Dexie ───────────────────────────
    const { tableRenames, fieldRenamesByTable } = buildMigrationMappingsFromSpec(prev, tableSpec);
    const newStores = buildStoresFromSpec(tableSpec);
    const newVersion = this.currentVersion + 1;

    if ((this.db as any).isOpen()) {
      await this.db!.close();
      this.db = undefined;
    }

    const db = new Dexie(this.name);

    db.version(newVersion).stores(newStores).upgrade(async (tx) => {
      // Renombrar tablas
      for (const rename of tableRenames) {
        try {
          const oldT = tx.table(rename.oldName);
          const newT = tx.table(rename.newName);
          await oldT.toCollection().modify(() => { });
          await oldT.toCollection().each(async (record: any) => {
            const t = { ...record };
            for (const fr of fieldRenamesByTable.get(rename.newName) ?? []) {
              if (Object.prototype.hasOwnProperty.call(t, fr.oldIdentifier)) {
                t[fr.newIdentifier] = t[fr.oldIdentifier];
                delete t[fr.oldIdentifier];
              }
            }
            try {
              await newT.put(t);
            } catch (err: any) {
              if (err?.name === "ConstraintError") {
                try { await newT.put({ ...(await newT.get(record.id) ?? {}), ...t }); } catch { /* ignore */ }
              }
            }
          });
        } catch { continue; }
      }

      // Renombrar campos en tablas que conservan su identifier
      for (const [tableIdentifier, renames] of fieldRenamesByTable) {
        const table = tx.table(tableIdentifier);
        await table.toCollection().each(async (record: any) => {
          let changed = false;
          const t = { ...record };
          for (const fr of renames) {
            if (Object.prototype.hasOwnProperty.call(t, fr.oldIdentifier)) {
              t[fr.newIdentifier] = t[fr.oldIdentifier];
              delete t[fr.oldIdentifier];
              changed = true;
            }
          }
          if (changed) try { await table.put(t); } catch { /* ignore */ }
        });
      }
    });

    await db.open();

    // 1. Meta: solo versión
    await (db as any).table("meta").put({
      k: META_KEY, version: newVersion, savedAt: new Date().toISOString(),
    } satisfies StoredSchemaMeta);

    // 2. table_defs y table_fields con campos de sistema (syncStatus, createdAt, updatedAt)
    const defsToStore = tableSpec.map(({ tableFields: _tf, ...rest }) => rest);
    await (db as any).table("table_defs").clear();
    await (db as any).table("table_fields").clear();
    await (db as any).table("table_defs").bulkPut(this.stampSystemFields(defsToStore));
    await (db as any).table("table_fields").bulkPut(this.stampSystemFields(augmentedFields));

    // 3. Estado interno
    this.db = db;
    this.currentVersion = newVersion;
    this.saveToLocalStorage(newVersion, tableSpec);
    this.migrationPromise = undefined;

    return { migrated: true, newVersion };
  }

  // ── Public API ───────────────────────────────────────────────────────────

  public isInitialized(): boolean {
    return localStorage.getItem(LS_INIT_KEY(this.name)) === 'true';
  }

  public async openQuick(): Promise<void> {
    await this.openWithCachedStores();
  }

  public dbInstance(): Dexie {
    if (!this.db) throw new Error("DB no abierta. Llama a migrateSchema u openQuick antes.");
    return this.db;
  }

  public async clearDatabase(): Promise<void> {
    if (this.db && (this.db as any).isOpen()) {
      await this.db.delete();
      this.db = undefined;
    }
    this.clearLocalStorage();
  }
}