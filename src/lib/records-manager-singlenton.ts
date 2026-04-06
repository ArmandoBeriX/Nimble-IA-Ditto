// src/lib/records-manager-singleton.ts
import { TablesSpec } from "../constants/table-defs";
import { NimbleDBManager } from "./db";
import { RecordsManager } from "./records-manager";
import type { TableDef, TableField } from "../types/schema";

export class RecordsManagerSingleton {
  private static instance: RecordsManager | null = null;
  private static initializationPromise: Promise<RecordsManager> | null = null;

  static async getInstance(): Promise<RecordsManager> {
    if (this.instance) return this.instance;
    if (this.initializationPromise) return this.initializationPromise;

    this.initializationPromise = (async () => {
      try {
        const dbManager = await NimbleDBManager.getInstance();

        if (dbManager.isInitialized()) {
          console.log("Database already initialized, opening quickly...");
          await dbManager.openQuick();
        } else {
          console.log("Initializing database for the first time...");
          // ◀ LÍNEA CLAVE: aquí se actualiza el schema según el spec recibido.
          //
          // TablesSpec es el spec estático importado desde constants/table-defs.
          // TODO: Si el schema viniera de un servidor, esta llamada sería:
          //
          //   const res = await fetch("/api/schema");
          //   const { tableDefs } = await res.json();
          //   await dbManager.migrateSchema(tableDefs);
          //
          // migrateSchema compara el spec nuevo contra el schema previo
          // (guardado en localStorage), decide si hay que bump de versión Dexie,
          // migra datos (renombres de tablas/campos) y escribe el schema resultante
          // en las tablas 'table_defs' y 'table_fields'.
          await dbManager.migrateSchema(TablesSpec);
        }

        this.instance = new RecordsManager(dbManager);

        // ── Carga eagerly del schema desde table_defs y table_fields ─────────
        //
        // SchemaCache (schema-cache.ts) arranca con signals vacíos y sólo se
        // conecta a liveQuery DESPUÉS de applySchema(). Si dejáramos que
        // startWatching() fuera la primera fuente de datos, el primer callback
        // liveQuery podría llegar con [] (IndexedDB snapshoteó la tabla antes
        // de que migrateSchema terminase de escribir), resolviendo
        // schemaReadyPromise con schema vacío y rompiendo preloadSettings.
        //
        // Solución: leer directamente desde table_defs y table_fields (donde
        // migrateSchema ya escribió los datos), llamar applySchema() con datos
        // reales, y LUEGO iniciar startWatching() para actualizaciones reactivas
        // futuras (cambios de schema en caliente desde el admin, etc.).
        //
        // En DB nueva (imposible llegar aquí sin migrateSchema, pero por si acaso):
        // applySchema([], []) resuelve la promesa con schema vacío — estado correcto.

        const db = this.instance.db;
        let defs: TableDef[] = [];
        let fields: TableField[] = [];

        try {
          defs   = await (db as any).table("table_defs").toArray();
          fields = await (db as any).table("table_fields").toArray();
        } catch (e) {
          console.warn(
            "RecordsManagerSingleton: no se pudieron leer table_defs/table_fields, arrancando con schema vacío:",
            e
          );
        }

        this.instance.schema.applySchema(defs, fields);
        this.instance.schema.startWatching();

        console.log("NimbleAI DataBase Ready");
        return this.instance;
      } catch (error) {
        this.initializationPromise = null;
        this.instance = null;
        throw error;
      }
    })();

    return this.initializationPromise;
  }

  static clearInstance(): void {
    this.instance = null;
    this.initializationPromise = null;
  }
}