import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { createStore, produce } from "solid-js/store";
import {
  DragDropProvider, DragDropSensors, DragOverlay,
  SortableProvider, closestCenter, createSortable, useDragDropContext,
} from "@thisbeyond/solid-dnd";
import { store } from "../../app";
import { DisplayTemplate, FormItemItem } from "../../constants/table-defs";
import { MaybeSignal, unwrapSignal, useRecordQuery } from "../../hooks/useRecords";
import { FilterInput, NormalizedFilters, TableDef, TableField, TableRecord } from "../../types/schema";
import FormatAttachmentEdit from "./field-formats/Attachment/FormatAttachmentEdit";
import FormatBoolEdit from "./field-formats/Bool/FormatBoolEdit";
import FormatDateEdit from "./field-formats/Date/FormatDateEdit";
import FormatListEdit from "./field-formats/List/FormatListEdit";
import FormatNumberEdit from "./field-formats/Number/FormatNumberEdit";
import FormatRelationEdit from "./field-formats/Relation/FormatRelationEdit";
import FormatStringEdit from "./field-formats/String/FormatStringEdit";
import FormatTextEdit from "./field-formats/Text/FormatTextEdit";
import FormatJsonEdit from "./field-formats/Json/FormatJsonEdit";
import createFormController, { createFieldController } from "./form-controller";
import ItemButtonUpdate from "../record/ItemButtonUpdate";
import Button from "../ui/Button";
import Icon from "../ui/icon/Icon";
import RecordSet from "./RecordSet";
import { renderLabelFromTemplate, renderLabelToString } from "../utils/FormatInterpreter";
import WithTooltip from "../ui/tooltip/WithTooltip";
import { getColumnClasses } from "../../lib/utils/utils";
import { TABLE_DEFAULT_COLOR } from "../../pages/admin/schema/EntityNode";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type FieldController = {
  target?: HTMLElement | null;
  validate?: (options?: object) => Promise<boolean>;
  getValue?: () => any;
  reset?: (value?: any) => void;
};

export interface FieldProps {
  field: Partial<TableField>;
  tableIdentifier?: string;
  record?: any;
  value?: MaybeSignal<any>;
  controller?: FieldController;
  onInput?: (value: any) => void;
  onChange?: (value: any) => void;
  onBlur?: (event?: FocusEvent) => void;
  onFocus?: (event?: FocusEvent) => void;
  isFieldForm?: boolean;
  isOptionDisabled?: (value: any) => boolean;
  /** Pasado desde RecordSet, contiene creatableField y onNewOpenModal */
  template?: Partial<FormItemItem>;
  displayTemplate?: DisplayTemplate;
}

// ─────────────────────────────────────────────────────────────────────────────
// Metadata de items en cache
// ─────────────────────────────────────────────────────────────────────────────

type ItemMeta = "new" | "modified" | "deleted";
type CacheItem<T = any> = T & { _meta?: ItemMeta };

const META_CLASS: Record<ItemMeta, string> = {
  new: "new",
  modified: "modified",
  deleted: "deleted", // filtrado antes de renderizar
};

// ─────────────────────────────────────────────────────────────────────────────
// ManyItem — un único componente, drag desactivado si !hasPosition
// createSortable siempre se llama (regla de hooks), pero dragActivators
// solo se spreaden cuando hasPosition=true, por lo que el drag nunca
// se activa en modo estático.
// ─────────────────────────────────────────────────────────────────────────────

const ManyItem = (itemProps: {
  table: TableDef,
  item: CacheItem<TableRecord>;
  templateTableIdentifier?: string;
  template?: FormItemItem;
  displayTemplate?: DisplayTemplate;
  childTableIdentifier: string;
  hasPosition: boolean;
  onSave: (data: any) => void;
  onDelete: (id: string) => void;
}) => {
  const sortable = createSortable(itemProps.item.id);
  const [state] = useDragDropContext()!;
  const formController = createFormController(); // Esto sirve para el RecordSet en caso que el display sea de ese tipo.

  const metaClass = createMemo(() => META_CLASS[itemProps.item._meta!] ?? "");
  const size = renderLabelToString(itemProps.displayTemplate?.size, itemProps.item)

  return (
    // TODO: itemProps.template?.display indicara si se renderiza como tabla, o cards o pizarra. Por ahora es cards
    <div
      ref={sortable.ref}
      // NOTE: createSortable already registers the element as droppable.
      class={`sortable ${getColumnClasses(size)}`}
      classList={{ "opacity-25": sortable.isActiveDraggable }}
      style={{
        transform: sortable.transform
          ? `translate3d(${sortable.transform.x}px, ${sortable.transform.y}px, 0)`
          : undefined,
        transition: state.active.draggable ? "transform 200ms ease" : undefined,
      }}
    >

      <div class="form-group flex flex-col h-full p-0! bg-white rounded-lg shadow-sm hover:shadow-md transition-shadow duration-200">

        {/* Header ─ drag handle + field name + action buttons */}
        <div class={`${metaClass()} flex items-center justify-between px-3 py-2 border-b border-gray-100 bg-gray-50 rounded-t-lg`}>

          {/* Drag handle — only this div activates dragging */}
          <Show when={itemProps.hasPosition}>
            <div
              {...sortable.dragActivators}
              class="cursor-grab active:cursor-grabbing p-1 -ml-1 text-gray-400 hover:text-gray-600"
            >
              <Icon name="drag" size={16} />
            </div>
          </Show>

          {/* Field name */}
          <div class="flex-1 truncate text-sm font-medium text-gray-700 px-2">
            {unwrapSignal(renderLabelFromTemplate(itemProps.displayTemplate?.header || itemProps.table?.formatSelected || '{name}', itemProps.item))}
          </div>

          {/* Action buttons */}
          <div class="flex items-center gap-1 ml-auto">
            <ItemButtonUpdate
              tableIdentifier={itemProps.table.identifier}
              template={itemProps.template}
              record={itemProps.item}
              onSave={itemProps.onSave}
            />
            <Button size="xs" variant="danger" onClick={() => itemProps.onDelete(itemProps.item.id)}>
              <Icon name="del" size={16} stroke="var(--color-gray-200)" />
            </Button>
          </div>
        </div>

        <div class="p-3 min-h-[2.5rem]">
          <WithTooltip tooltip={itemProps.item.description}>
            <div class="text-sm text-gray-600 line-clamp-2">
              {unwrapSignal(renderLabelFromTemplate(itemProps.displayTemplate?.body || '{description}', itemProps.item))}
            </div>
          </WithTooltip>
        </div>

      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// ManyEdit
// ─────────────────────────────────────────────────────────────────────────────

const PAGE_SIZE = 20;

function ManyEdit(props: FieldProps) {
  const childTableIdentifier = props.field.tableIdentifier!;
  const childTable = store.getTable(childTableIdentifier)!;
  const foreignKey = props.field.identifier!;
  const parentId = props.record?.id || null;

  // ── ¿Tiene 'position'? ──────────────────────────────────────────────────
  const childFields = store.getTableFieldsFor(childTableIdentifier);
  const hasPosition = childFields.some((f) => f.identifier === "position");
  const queryOrder: Array<[string, 'ASC' | 'DESC']> = [["updatedAt", "DESC"]]
  if (hasPosition) queryOrder.unshift(["position", "ASC"])

  // ── Paginación ───────────────────────────────────────────────────────────
  const [limit, setLimit] = createSignal(PAGE_SIZE);
  const [hasMore, setHasMore] = createSignal(true);

  const pathsToResolve = () => {
    const allPaths = new Set<string>();
    store.extractDottedPathsFromTemplate(props.displayTemplate?.size || '').forEach(p => allPaths.add(p));
    store.extractDottedPathsFromTemplate(props.displayTemplate?.header || '').forEach(p => allPaths.add(p));
    store.extractDottedPathsFromTemplate(props.displayTemplate?.body || '').forEach(p => allPaths.add(p));
    const whenConditions = store.normalizeFilters({ ...props.template?.template?.showWhen, ...props.template?.template?.requiredWhen })
    Object.keys(whenConditions).forEach(key => {
      store.extractDottedPathsFromTemplate(key).forEach(p => allPaths.add(p));
      const vals = Array.isArray(whenConditions[key].v) ? whenConditions[key].v : [whenConditions[key].v]
      vals.forEach(v => {
        store.extractDottedPathsFromTemplate(v).forEach(p => allPaths.add(p));
      })
    });
    return Array.from(allPaths);
  };
  const includes = store.buildIncludesFromPaths(pathsToResolve())

  const { data: dbItems } = useRecordQuery<CacheItem>(
    childTableIdentifier,
    { [foreignKey]: parentId },
    { order: queryOrder, limit: limit() },
    includes,
  );

  // ── Cache con metadata ───────────────────────────────────────────────────
  // Reglas de merge para no pisar cambios locales cuando llegan datos nuevos:
  //  · Item en DB y NO en cache           → agregar sin _meta
  //  · Item en DB y en cache sin _meta    → actualizar (vino de DB sin tocar)
  //  · Item en cache con _meta            → preservar (hay cambio local)
  //  · Item en cache sin _meta y NO en DB → eliminar (borrado externamente)
  const [cacheItems, setCacheItems] = createStore<CacheItem<TableRecord>[]>([]);
  store.setSession('cached-' + childTableIdentifier, cacheItems);
  onCleanup(() => {
    store.deleteSession('cached-' + childTableIdentifier);
  })

  createEffect(() => {
    const db = dbItems as CacheItem[];
    setCacheItems(produce((cache) => {
      // Agregar / actualizar desde DB
      db.forEach((dbItem) => {
        const idx = cache.findIndex((c) => c.id === dbItem.id);
        if (idx === -1) {
          cache.push({ ...dbItem });
        } else if (!cache[idx]._meta) {
          cache[idx] = { ...dbItem };
        }
        // Si _meta existe (new/modified/deleted) → respetar versión local
      });

      // Eliminar del cache lo que ya no está en DB y no tiene cambios locales
      for (let i = cache.length - 1; i >= 0; i--) {
        if (!cache[i]._meta && !db.find((d) => d.id === cache[i].id)) {
          cache.splice(i, 1);
        }
      }

      setHasMore(db.length >= limit());
    }));
  });

  // Solo los no eliminados se renderizan
  const visibleItems = createMemo(() => cacheItems.filter((i) => i._meta !== "deleted"));
  const idsMemo = createMemo(() => visibleItems().map((i) => i.id));

  // ── Controller mutation ──────────────────────────────────────────────────
  // El controller viene de RecordSet → formController.registerField(key).
  // Lo mutamos para que el formulario padre pueda leer/resetear/validar.
  if (props.controller) {
    /** Solo los items con cambios locales — el backend solo necesita estos */
    props.controller.getValue = () => JSON.parse(JSON.stringify(cacheItems.filter((i) => i._meta))); // Para quitar los objetos reactivos

    props.controller.reset = () =>
      setCacheItems(produce((cache) => {
        for (let i = cache.length - 1; i >= 0; i--) {
          if (cache[i]._meta === "new") cache.splice(i, 1);
          else delete cache[i]._meta;
        }
      }));
    props.controller.validate = async () => true;
  }

  // ── CRUD ─────────────────────────────────────────────────────────────────
  const buildItem = (overrides?: any): CacheItem =>
    store.buildDefault(childTableIdentifier, {
      id: crypto.randomUUID(),
      [foreignKey]: parentId,
      ...(hasPosition ? { position: 0 } : {}),
      ...overrides,
    });

  const onSaveItem = (data: CacheItem) =>
    setCacheItems(produce((state) => {
      const idx = state.findIndex(i => i.id === data.id);
      if (idx === -1) {
        state.push({ ...data, _meta: "new" });
        return;
      }
      const wasNew = state[idx]._meta === "new";
      const original = dbItems.find(i => i.id === data.id);
      const isModified = original && JSON.stringify({ ...data, _meta: undefined }) !== JSON.stringify({ ...original, _meta: undefined });
      state[idx] = { ...state[idx], ...data, _meta: wasNew ? "new" : (isModified ? "modified" : "") };
    }));

  const onDeleteItem = (id: string) =>
    setCacheItems(produce((state) => {
      const idx = state.findIndex((i) => i.id === id);
      if (idx === -1) return;
      if (state[idx]._meta === "new") {
        state.splice(idx, 1); // nunca persistido → borrar directo
      } else {
        state[idx]._meta = "deleted";
      }
      if (hasPosition) {
        state
          .filter((i) => i._meta !== "deleted")
          .forEach((item, i) => (item.position = i));
      }
    }));

  // ── Drag ─────────────────────────────────────────────────────────────────
  const [activeLabel, setActiveLabel] = createSignal<string | null>(null);

  const onDragStart = ({ draggable }: any) => setActiveLabel(String(draggable.id));

  const onDragEnd = ({ draggable, droppable }: any) => {
    if (!draggable || !droppable) return;
    const visible = visibleItems();
    const fromVis = visible.findIndex((i) => i.id === draggable.id);
    const toVis = visible.findIndex((i) => i.id === droppable.id);
    if (fromVis === -1 || toVis === -1 || fromVis === toVis) return;

    setCacheItems(produce((items) => {
      const visibleIds = items.filter(i => i._meta !== "deleted").map(i => i.id);
      const [moved] = items.splice(items.findIndex(i => i.id === visibleIds[fromVis]), 1);
      const original = dbItems.find(i => i.id === moved.id);
      const wasNew = moved._meta === "new";
      const isModified = original && JSON.stringify({ ...moved, _meta: undefined }) !== JSON.stringify({ ...original, _meta: undefined });
      moved._meta = wasNew ? "new" : (isModified ? "modified" : undefined);
      items.splice(items.findIndex(i => i.id === visibleIds[toVis]), 0, moved);
      items.filter(i => i._meta !== "deleted").forEach((item, i) => item.position = i);
    }));
  };

  // ── creatableField ────────────────────────────────────────────────────────
  // Viene de props.template (FormItemItem). Si está, se renderiza como picker.
  // Si template.onNewOpenModal, al seleccionar abre el modal en lugar de
  // insertar directamente.
  const creatableField = props.template?.creatable_field
    ? store.getField(props.template.creatable_field, childTableIdentifier)
    : null;
  const pickerController = creatableField ? createFieldController() : null;
  const isOptionDisabledFieldPicker = (option: any) =>
    cacheItems.some(i => i.field_id === (option.id ?? option.value?.id))

  const newItemController: { openModal?: (data: any) => void } = {};
  const itemFields = store.getTableFieldsFor(childTableIdentifier);

  const handleCreatableChange = (value: any) => {
    if (!value) return;
    const newItem = buildItem({ [creatableField!.identifier!]: value });
    if (props.template?.onNewOpenModal) {
      newItemController.openModal?.(newItem);
      setTimeout(() => pickerController!.reset?.(), 150);
    } else {
      onSaveItem(newItem);
      pickerController!.reset?.();
    }
  };

  // ── Infinite scroll ──────────────────────────────────────────────────────
  let sentinelRef: HTMLDivElement | undefined;
  onMount(() => {
    if (!sentinelRef) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting && hasMore()) setLimit((l) => l + PAGE_SIZE); },
      { threshold: 0.1 }
    );
    observer.observe(sentinelRef);
    onCleanup(() => observer.disconnect());
  });

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div class="many-edit border border-gray-200 rounded-lg p-2" style={{
      background: `linear-gradient(90deg, ${childTable.color || TABLE_DEFAULT_COLOR}60 0%, transparent 10px, transparent calc(100% - 10px), ${childTable.color || TABLE_DEFAULT_COLOR}40 100%),
                 linear-gradient(180deg, ${childTable.color || TABLE_DEFAULT_COLOR}60 0%, transparent 56px, transparent calc(100% - 10px), ${childTable.color || TABLE_DEFAULT_COLOR}40 100%)`
    }}>

      {/* Contenedor principal flex que se adapta */}
      <div class="flex flex-col sm:flex-row items-stretch gap-2">

        {/* Título con icono (nunca se expande) */}
        <div class="flex items-center gap-2 text-gray-700 font-medium">
          <Icon name={childTable.icon || 'db-entity'} class="w-5 h-5 text-gray-500" />
          <span class="truncate">
            {props.template?.name || childTable.namePlural || childTable.name}
          </span>
        </div>

        {/* Campo de creación rápida (opcional) - ocupa el espacio disponible */}
        <Show when={creatableField}>
          <div class="flex-1 min-w-0">
            <FieldEdit
              field={creatableField!}
              tableIdentifier={childTableIdentifier}
              record={{ [foreignKey]: parentId }}
              controller={pickerController!}
              isFieldForm={false}
              onChange={handleCreatableChange}
              isOptionDisabled={creatableField?.isUnique ? isOptionDisabledFieldPicker : () => false}
            />
          </div>
        </Show>

        {/* Contenedor que empuja el botón a la derecha y ocupa el espacio restante */}
        <div class="flex-1 flex justify-end">
          <ItemButtonUpdate
            tableIdentifier={childTableIdentifier}
            template={props.template?.template || props.template?.template_id}
            onSave={onSaveItem}
            record={buildItem()}
            controller={newItemController}
            modalProps={{ ...props.template?.modalProps, title: `Añadir ${childTable.name}` }}
            buttonProps={{ class: "shrink-0" }}
          >
            <Icon name="add" size={16} />
            {/* Texto solo visible en pantallas ≥640px */}
            <span class="hidden sm:inline ml-1">Añadir</span>
          </ItemButtonUpdate>
        </div>
      </div>

      <hr class="border-gray-200 my-2" />

      {/* Lista — siempre dentro de DragDropProvider; drag inactivo si !hasPosition */}
      <DragDropProvider
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        collisionDetector={closestCenter}
      >
        <DragDropSensors />
        <div class="grid grid-cols-12 gap-1.5">
          <SortableProvider ids={idsMemo()}>
            <Show when={visibleItems().length > 0} fallback={
              <div class="text-gray-500 text-center py-4 col-span-12">{"No hay elementos"}</div>
            }>
              <For each={visibleItems()}>
                {(item) => (
                  <ManyItem
                    templateTableIdentifier={props.template?.form?.tableIdentifier}
                    item={item}
                    template={props.template?.template || props.template?.template_id}
                    displayTemplate={props.displayTemplate}
                    table={childTable}
                    childTableIdentifier={childTableIdentifier}
                    hasPosition={hasPosition}
                    onSave={onSaveItem}
                    onDelete={onDeleteItem}
                  />
                )}
              </For>
            </Show>
          </SortableProvider>
        </div>

        {/* Overlay solo tiene sentido cuando hay drag */}
        <Show when={hasPosition}>
          <DragOverlay>
            <div class="bg-white shadow-lg rounded p-2 text-sm">{activeLabel()}</div>
          </DragOverlay>
        </Show>
      </DragDropProvider>

      {/* Sentinel para carga por scroll */}
      <div ref={sentinelRef!} class="h-2" />
      <Show when={!hasMore() && visibleItems().length > 0}>
        <p class="text-xs text-center text-gray-400 py-1">— Fin de la lista —</p>
      </Show>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// FieldEdit — entry point
// ─────────────────────────────────────────────────────────────────────────────

export default function FieldEdit(props: FieldProps) {
  if (!props.field.isEditable) return <></>;

  // ── Many: el campo pertenece a otra tabla ────────────────────────────────
  if (
    props.field.tableIdentifier &&
    props.tableIdentifier &&
    props.field.tableIdentifier !== props.tableIdentifier
  ) {
    return <ManyEdit {...props} />;
  }

  // ── Normal ────────────────────────────────────────────────────────────────
  const FieldContent = (fieldProps: FieldProps) => {
    switch (props.field.fieldFormat) {
      case "list": return <FormatListEdit {...fieldProps} />;
      case "relation": return <FormatRelationEdit {...fieldProps} />;
      case "string": return <FormatStringEdit {...fieldProps} />;
      case "text": return <FormatTextEdit {...fieldProps} />;
      case "int":
      case "float": return <FormatNumberEdit {...fieldProps} />;
      case "bool": return <FormatBoolEdit {...fieldProps} />;
      case "date":
      case "datetime":
      case "time": return <FormatDateEdit {...fieldProps} />;
      case "attachment": return <FormatAttachmentEdit {...fieldProps} />;
      case "json": return <FormatJsonEdit {...fieldProps} />;
      default: return <FormatStringEdit {...fieldProps} />;
    }
  };

  if (typeof props.value === "function") {
    const controller = props.controller || createFormController();
    createEffect(() => controller?.reset?.(props.value()));
    return (
      <FieldContent
        {...props}
        record={{ [props.field.identifier!]: props.value() }}
        controller={controller}
      />
    );
  }

  return <FieldContent {...props} />;
}