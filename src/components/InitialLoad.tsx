// InitialLoad.tsx - Versión corregida con soporte para claves compuestas en relaciones
import { createSignal, JSXElement, onMount } from "solid-js"
import { store } from "../app"
import { formItemsSeed, formsSeed, iconsSeed, interfacesSeed, menuItemsSeed, usersSeed } from "../constants/seed-users"
import { wait } from "../lib/utils/utils"
import { TableRecord } from "../types/schema"

/**
 * Función para upsert (insert/update) elementos en una tabla
 * @param tableIdentifier - Nombre de la tabla (ej: "menu_items")
 * @param specItems - Array de elementos del spec
 * @param lookupKeys - Clave(s) mediante la cual buscar, puede ser simple ("identifier") o compuesta ("identifier+tableIdentifier")
 * @param relationKeys - Mapeo de campos de relación: { campo_local: "campo_referencia_en_tabla_relacionada" }
 *                     El valor puede ser simple o compuesto (ej: "identifier+tableIdentifier")
 */
async function upsertFromSpec(
  tableIdentifier: string,
  specItems: any[],
  lookupKeys: string,
  relationKeys?: Record<string, string>,
): Promise<void> {
  if (!specItems || specItems.length === 0) return

  const table = store.getTable(tableIdentifier)!

  // Dividir lookupKeys en campos individuales
  const lookupFields = lookupKeys.includes('+') ? lookupKeys.split('+') : [lookupKeys];

  // Generar mapa de claves compuestas para los specItems
  const specMap = new Map<string, any>();
  specItems.forEach(item => {
    const hasAllValues = lookupFields.every(field => item[field] != null);
    if (!hasAllValues) return;
    const compositeKey = lookupFields.map(field => String(item[field])).join('|');
    specMap.set(compositeKey, item);
  });

  if (specMap.size === 0) return;

  // Obtener todos los registros existentes de la tabla
  const existingItems = await store.query(table.identifier, {});
  const existingMap = new Map<string, TableRecord>();
  existingItems.forEach((item: any) => {
    const hasAllValues = lookupFields.every(field => item[field] != null);
    if (!hasAllValues) return;
    const compositeKey = lookupFields.map(field => String(item[field])).join('|');
    existingMap.set(compositeKey, item);
  });

  // --- Procesar relaciones (con soporte para claves compuestas) ---
  const relationMaps: Record<string, Map<string, TableRecord>> = {}

  if (relationKeys) {
    for (const [localField, remoteLookupField] of Object.entries(relationKeys)) {
      const fieldDef = store.getField(localField, tableIdentifier)
      if (!fieldDef?.relationTableIdentifier) {
        console.warn(`Campo ${localField} en tabla ${tableIdentifier} no es una relación válida`)
        continue
      }

      // Determinar si la referencia remota es compuesta
      const remoteFields = remoteLookupField.includes('+') ? remoteLookupField.split('+') : [remoteLookupField];

      // Recopilar valores únicos del campo local en los specItems (pueden ser compuestos)
      const localValues = specItems
        .map(item => item[localField])
        .filter(v => v != null)
        .map(v => String(v));

      if (localValues.length === 0) continue;

      // Obtener TODOS los registros de la tabla relacionada (para seed data es aceptable)
      // Alternativa: filtrar solo los que coincidan con los valores locales, pero por simplicidad usamos todos
      const allRemoteRecords = await store.query(fieldDef.relationTableIdentifier, {});

      // Construir mapa de registros remotos indexados por la clave compuesta (usando el mismo separador '|')
      const map = new Map<string, TableRecord>();
      allRemoteRecords.forEach(remoteRecord => {
        // Verificar que todos los campos remotos existan
        const hasAll = remoteFields.every(field => remoteRecord[field] != null);
        if (!hasAll) return;
        const compositeKey = remoteFields.map(field => String(remoteRecord[field])).join('|');
        map.set(compositeKey, remoteRecord);
      });

      relationMaps[localField] = map;
    }
  }

  // --- Procesar cada item del spec para decidir si es nuevo o actualización ---
  const newItems = [];
  const updateItems = [];

  for (const [compositeKey, specItem] of specMap.entries()) {
    // Clonar para no mutar el original
    const processedItem = { ...specItem };

    // Resolver relaciones: reemplazar el valor local por el ID del registro relacionado
    if (relationKeys) {
      for (const [localField, remoteLookupField] of Object.entries(relationKeys)) {
        const fieldDef = store.getField(localField, tableIdentifier);
        const relationMap = relationMaps[localField];
        if (!relationMap || processedItem[localField] == null) continue;

        const localValue = String(processedItem[localField]).replace(/\+/g, '|');
        const relatedRecord = relationMap.get(localValue); // localValue ya es la clave compuesta (ej: "description|projects")

        if (relatedRecord) {
          // Usar el campo que almacena la relación (generalmente 'id')
          const relationKeyField = fieldDef?.relationKey || 'id';
          processedItem[localField] = relatedRecord[relationKeyField];
        } else {
          console.warn(`No se encontró registro relacionado para ${localField}=${localValue} en tabla ${tableIdentifier}`);
          delete processedItem[localField];
        }
      }
    }

    const existingItem = existingMap.get(compositeKey);

    if (!existingItem) {
      // Nuevo registro
      newItems.push(store.buildDefault(table.identifier, processedItem));
    } else {
      // Actualización: preservar el ID original
      const mergedItem = {
        ...existingItem,
        ...processedItem,
        id: existingItem.id
      };
      updateItems.push(mergedItem);
    }
  }

  // Ejecutar operaciones en la base de datos
  if (newItems.length > 0) {
    await store.insert(tableIdentifier, newItems);
  }

  if (updateItems.length > 0) {
    await store.update(tableIdentifier, updateItems);
  }
}

export default function InitialLoad(): JSXElement {
  const [loading, setLoading] = createSignal(true)

  onMount(async () => {
    try {
      // Cargar en orden correcto: primero las tablas referenciadas
      await upsertFromSpec("icons", iconsSeed, "name");
      await upsertFromSpec("users", usersSeed, "username");
      await upsertFromSpec("interfaces", interfacesSeed, "route");
      await upsertFromSpec("forms", formsSeed, "tableIdentifier");

      // Limpiar form_items antes de insertar (opcional)
      await store.delete("form_items", 'all');

      // Relación compuesta: field_id = "identifier+tableIdentifier" apunta a table_fields
      await upsertFromSpec(
        "form_items",
        formItemsSeed,
        "form_id+field_id",
        {
          form_id: "tableIdentifier",      // simple: busca en forms por tableIdentifier
          template_id: "tableIdentifier",  // simple
          field_id: "identifier+tableIdentifier", // compuesta: busca en table_fields por (identifier, tableIdentifier)
          creatable_field_id: "identifier+tableIdentifier",
        }
      );

      // menu_items: primero insertar sin resolver parent_id (aún no existen)
      await upsertFromSpec(
        "menu_items",
        menuItemsSeed,
        "identifier",
        { interface_id: "route" } // solo interface_id, parent_id se resolverá después
      );

      // Segunda pasada para resolver parent_id (ahora ya existen los items)
      await upsertFromSpec(
        "menu_items",
        menuItemsSeed,
        "identifier",
        {
          interface_id: "route",
          parent_id: "identifier" // parent_id apunta al mismo menú por 'identifier'
        }
      );

      console.log("Carga inicial completada exitosamente");
    } catch (error) {
      console.error("Error en carga inicial:", error);
    } finally {
      setLoading(false);
    }
  });

  return (
    <>
      {loading() && (
        <div class="w-full flex items-center justify-center">
          <div class="text-center">
            <div class="flex items-center justify-center space-x-2 p-2">
              <div class="animate-spin rounded-full h-5 w-5 border-t-2 border-b-2 border-blue-500"></div>
              <p class="text-gray-600 text-lg font-medium">Cargando datos iniciales...</p>
            </div>
          </div>
        </div>
      )}
    </>
  );
}