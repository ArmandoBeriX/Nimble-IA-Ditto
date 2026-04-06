// RecordSet.tsx
import { createSignal, For, Show, createEffect, createMemo, onMount, onCleanup, createResource } from "solid-js";
import { store } from "../../app";
import { FormItem, FormItemItem } from "../../constants/table-defs";
import { MaybeSignal, unwrapSignal, useRecordQuery } from "../../hooks/useRecords";
import { FieldFormat, TableField } from "../../types/schema";
import FieldEdit from "./FieldEdit";
import type { FormController } from "./form-controller";
import { getColumnClasses } from "../../lib/utils/utils";
import { unwrap } from "solid-js/store";

/** tableIdentifier or fields: One of this is Required */
type RecordSetProps = {
  tableIdentifier: string;
  formController: FormController;
  fields?: MaybeSignal<Partial<TableField>[]>;
  record?: any;
  template?: string | Partial<FormItem>; // ID o objeto de plantilla
  onChange?: (updatedRecord: any) => void;
};

// Componente interno que envuelve cada campo para manejar su ciclo de vida y reactividad
function FieldWrapper(props: {
  item: FormItemItem;
  baseField: TableField;
  formData: () => any;
  tableIdentifier: string;
  record: any;
  formController: FormController;
  onFieldChange: (fieldIdentifier: string, value: any) => void;
}) {
  // Clave compuesta para el registro (soporta campos de tablas relacionadas)
  const registerKey = createMemo(() =>
    props.baseField.tableIdentifier === props.tableIdentifier
      ? props.baseField.identifier
      : `${props.baseField.tableIdentifier}.${props.baseField.identifier}`
  );

  const pathsToResolve = (template: Partial<FormItem>) => {
    const allPaths = new Set<string>();
    const whenConditions = store.normalizeFilters({ ...template.showWhen, ...template.requiredWhen })
    Object.keys(whenConditions).forEach(key => {
      store.extractDottedPathsFromTemplate(`{${key}}`).forEach(p => allPaths.add(p));
      const vals = Array.isArray(whenConditions[key].v) ? whenConditions[key].v : [whenConditions[key].v]
      vals.forEach(v => {
        store.extractDottedPathsFromTemplate(v).forEach(p => allPaths.add(p));
      })
    });
    return Array.from(allPaths);
  };

  const [formData, { refetch }] = createResource(async () => {
    const includes = store.buildIncludesFromPaths(pathsToResolve(props.item))
    const formData = (await store.resolveIncludes([props.formData()], props.tableIdentifier, includes))[0]
    return formData
  }, { initialValue: props.formData() });

  createEffect(() => { props.formData(); refetch() })
  // Crear versión reactiva del campo con visibilidad y requerido calculados
  const field = createMemo(() => {
    // Evaluar condiciones de visibilidad

    const visibleWhen = store.buildPredicate(props.item.showWhen, props.tableIdentifier!);
    const isVisible = props.baseField.isVisible && [formData()].filter((r) => visibleWhen(r)).length > 0;

    // Evaluar condiciones de requerido
    const requiredWhen = store.buildPredicate(props.item.requiredWhen, props.tableIdentifier!);
    const isRequired =
      props.baseField.isRequired ||
      (Object.keys(props.item.requiredWhen ?? {}).length > 0 &&
        [formData()].filter((r) => requiredWhen(r)).length > 0);

    return { ...props.baseField, isVisible, isRequired };
  });

  props.formController.registerField(registerKey());

  // Limpiar el controlador al desmontarse
  onCleanup(() => {
    props.formController.unregisterField(registerKey()); // Esto es por si elimino el elemento.
  });

  return (
    <Show when={field().isVisible && field().isEditable}>
      <div class={getColumnClasses(props.item.size)}>
        <FieldEdit
          tableIdentifier={props.tableIdentifier}
          field={field()}
          record={props.record}
          controller={props.formController.getController?.(registerKey())}
          template={props.item}
          displayTemplate={props.item.displayTemplate}
          onChange={(value) => {
            props.onFieldChange(props.baseField.identifier!, value);
            if (props.item.callback) {
              try {
                console.warn("⚠️ Evita usar eval. Implementa un mapa de funciones.");
                eval(props.item.callback);
              } catch (e: any) {
                console.error("Error en callback:", e);
              }
            }
          }}
        />
      </div>
    </Show>
  );
}

export default function RecordSet(props: RecordSetProps) {
  // Estado interno sincronizado con props.record
  const [formData, setFormData] = createSignal(props.record || {});

  // Mantener formData actualizado si props.record cambia externamente
  createEffect(() => {
    setFormData(props.record || {});
  });

  // Manejador de cambios en campos
  const handleFieldChange = (fieldIdentifier: string, value: any) => {
    const newRecord = { ...props.record, [fieldIdentifier]: value };
    props.onChange?.(newRecord);
    setFormData(newRecord);
  };

  // Obtener el ID del template (si es objeto, extraer id; si es string, usarlo directamente)
  const templateId = createMemo(() => {
    if (!props.template) return null;
    return typeof props.template === "object" ? props.template.id : props.template;
  });

  // Recurso para cargar los items desde la BD cuando hay template
  const [dbFormItems] = createResource(templateId, async (id) => {
    if (!id) return [];
    // Nota: useRecordQuery es un hook, pero aquí lo llamamos dentro de una función asíncrona.
    // Como useRecordQuery usa createResource internamente, no podemos usarlo directamente.
    // En su lugar, debemos usar la lógica de consulta directamente (ej. store.query)
    // O si useRecordQuery es solo un wrapper, podemos importar la función de consulta.
    // Suponiendo que existe store.query (promesa), lo usamos:
    const result = await store.query<FormItemItem>("form_items", {
      form_id: id,
    }, {
      order: [["position", "ASC"]],
      includes: { field_id: {}, form_id: {} }
    });
    return result || [];
  });

  // Crear formItems: si hay template, usa los datos cargados; si no, genera desde fields
  const formItems = createMemo<FormItemItem[]>(() => {
    if (props.template) {
      const items = dbFormItems() || [];
      return items;
    } else {
      const fields = unwrapSignal(props.fields ?? store.getTableFieldsFor(props.tableIdentifier!));
      return fields.map((f) => {
        const fieldFormat = f.fieldFormat;
        const size = fieldFormat === FieldFormat.TEXT || fieldFormat === FieldFormat.JSON ? 12 : 6;
        return store.buildDefault("form_items", { field_id: f.id!, field: f, size });
      });
    }
  });

  return (
    <div class="field-form">
      <div class="grid grid-cols-12 gap-2 p-2">
        <For each={formItems()}>
          {(item) => {
            const baseField = store.getField(item.field_id, props.tableIdentifier);
            if (!baseField) return null;

            return (
              <FieldWrapper
                item={item}
                baseField={baseField}
                formData={formData}
                tableIdentifier={props.tableIdentifier}
                record={props.record}
                formController={props.formController}
                onFieldChange={handleFieldChange}
              />
            );
          }}
        </For>
      </div>
    </div>
  );
}