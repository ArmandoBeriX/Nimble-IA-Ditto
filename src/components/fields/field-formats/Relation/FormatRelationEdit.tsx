import {
  createMemo, createSignal, createResource, createEffect,
  onCleanup, onMount, Show, For, on,
} from "solid-js";
import { createSelect } from "@thisbeyond/solid-select";
import { FieldProps } from "../../FieldEdit";
import { renderLabelFromTemplate, renderLabelToString } from '../../../utils/FormatInterpreter';
import { store } from "../../../../app";
import Icon from "../../../ui/icon/Icon";
import { createSimpleHash, isValidUUID } from "../../../../lib/utils/utils";
import WithTooltip from "../../../ui/tooltip/WithTooltip";
import Button from "../../../ui/Button";
import { FieldFormat, TableField } from "../../../../types/schema";
import { IncludeRelProps, unwrapSignal } from "../../../../hooks/useRecords";
import { TABLE_DEFAULT_COLOR } from "../../../../pages/admin/schema/EntityNode";

const PAGE_SIZE = 10;

// ─────────────────────────────────────────────────────────────────────────────
// Iconos SVG inline
// ─────────────────────────────────────────────────────────────────────────────
const ChevronIcon = (p: { open: boolean }) => (
  <svg
    width="16" height="16" viewBox="0 0 16 16" fill="none"
    class={`transition-transform duration-150 text-gray-400 shrink-0 ${p.open ? "rotate-180" : ""}`}
  >
    <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

const SpinnerIcon = () => (
  <svg class="animate-spin h-4 w-4 text-gray-400 shrink-0" viewBox="0 0 24 24" fill="none">
    <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
    <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
  </svg>
);

const ClearIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
    <path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
  </svg>
);

// ─────────────────────────────────────────────────────────────────────────────
// Utilidad para extraer paths dotted de un template
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Construye un objeto IncludeRelProps a partir de paths dotted
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// FormatRelationEdit
// ─────────────────────────────────────────────────────────────────────────────
const FormatRelationEdit = (props: FieldProps) => {
  const field = props.field;
  const record = props.record;
  const isFieldForm = props.isFieldForm ?? true;

  if (isFieldForm && !field.isEditable) return <></>;

  const resolvedTableIdentifier = store.resolveTableIdentifier(
    field.relationTableIdentifier, props.record
  );
  const relTable = store.getTable(resolvedTableIdentifier)!;

  const simpleLabelKey = relTable?.tableFields?.find(tf => tf.fieldFormat === "string")?.identifier;
  const formatSelection = field.storeData?.template ?? relTable?.formatSelection ?? `{${simpleLabelKey}}`;
  const formatSelected = field.storeData?.template ?? relTable?.formatSelected ?? formatSelection;
  const formatSelectedMultiple = field.storeData?.template ?? relTable?.formatSelectedMultiple ?? formatSelected;
  const storageKey = field.relationKey || 'id';

  // ── Extraer paths necesarios de los templates ────────────────────────────
  const pathsToResolve = createMemo(() => {
    const allPaths = new Set<string>();
    store.extractDottedPathsFromTemplate(formatSelection).forEach(p => allPaths.add(p));
    store.extractDottedPathsFromTemplate(formatSelected).forEach(p => allPaths.add(p));
    store.extractDottedPathsFromTemplate(formatSelectedMultiple).forEach(p => allPaths.add(p));
    return Array.from(allPaths);
  });

  // ── Construir includes a partir de los paths ─────────────────────────────
  const includesForQuery = createMemo(() => store.buildIncludesFromPaths(pathsToResolve()));

  // ── Normalizadores ───────────────────────────────────────────────────────
  const normalizeToIds = (value: any): any => {
    if (!value) return field.multiple ? [] : null;
    const extractId = (item: any) => {
      if (!item) return null;
      const raw = item[storageKey] ?? item;
      if (raw && typeof raw === 'object') return raw.id ?? String(raw);
      return raw;
    };
    if (field.multiple) {
      if (!Array.isArray(value)) return [];
      return value.map(v => extractId(v)).filter(id => id != null);
    }
    return extractId(value);
  };

  // ── idsToObjects (ahora usa query con includes) ──────────────────────────
  const idsToObjects = async (keys: any): Promise<any> => {
    if (!keys) return field.multiple ? [] : null;
    const keyArray = field.multiple ? (Array.isArray(keys) ? keys : [keys]) : [keys];
    const normalizedKeys = keyArray
      .map((k: any) => typeof k === 'object' && k !== null ? k[storageKey] : k)
      .filter(Boolean);
    if (normalizedKeys.length === 0) return field.multiple ? [] : null;

    // Consultar los objetos existentes con includes
    const objects = await store.query(
      resolvedTableIdentifier,
      { [storageKey]: normalizedKeys },
      { includes: includesForQuery() }
    );

    // Mapa de objetos encontrados por su clave
    const objMap = new Map(objects.map((obj: any) => [obj[storageKey], obj]));

    // Para cada clave solicitada, si existe retornamos el objeto, si no un placeholder
    const result = normalizedKeys.map(key => {
      const found = objMap.get(key);
      if (found) return found;
      return { [storageKey]: key, __unresolved: true };
    });

    if (field.multiple) return result;
    return result[0] ?? null;
  };

  // ── toOption — ahora usa el objeto ya enriquecido ────────────────────────
  const toOption = (rec: any, idx = 0) => {
    if (!rec) return null;
    if (rec.value && rec.label && rec.id !== undefined) return rec; // ya es option

    const isUnresolved = rec.__unresolved === true;
    const optionId = isUnresolved
      ? rec[storageKey]
      : (rec[storageKey] ?? rec.id ?? `idx-${idx}`);

    let text: string;
    if (isUnresolved) {
      text = isValidUUID(optionId) ? `ID: ${optionId}` : `${optionId}`;
    } else {
      text = formatSelection
        ? renderLabelToString(formatSelection, rec)
        : rec.label ?? String(optionId);
    }

    return {
      id: optionId,
      text,
      value: rec,                // objeto enriquecido
      position: rec.position ?? idx,
      iconName: relTable?.icon ?? null,
      __unresolved: isUnresolved,
    };
  };

  // ── Estados ──────────────────────────────────────────────────────────────
  const [selectedValues, setSelectedValues] = createSignal<any>(field.multiple ? [] : null);
  const [errors, setErrors] = createSignal<string[]>([]);
  const [modified, setModified] = createSignal(false);
  const [isInitialized, setIsInitialized] = createSignal(false);
  const [showSelect, setShowSelect] = createSignal(true);

  // Opciones acumuladas (paginación)
  const [accOptions, setAccOptions] = createSignal<any[]>([]);
  const [hasMore, setHasMore] = createSignal(false);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [loading, setLoading] = createSignal(false);

  // IDs ya en uso para isUnique (storageKey values ocupados en field.tableIdentifier)
  const [usedIds, setUsedIds] = createSignal<Set<string>>(new Set());

  let currentInput = "";
  const lastEmittedRef: { current: any } = { current: null };

  // ── awaitQuery ───────────────────────────────────────────────────────────
  const awaitQuery = async (): Promise<any> => {
    return await store.resolveQuery(field.relationQuery, field.tableIdentifier!, record);
  };

  const buildSearchQuery = (input: string, baseQuery: any) => {
    if (!input) return baseQuery;

    const collectSearchablePaths = (
      tableId: string,
      visitedTables: Set<string> = new Set(),
      currentPath: string[] = []
    ): string[] => {
      if (visitedTables.has(tableId)) return [];
      visitedTables.add(tableId);

      const fields = store.getTableFieldsFor(tableId) ?? [];
      const paths: string[] = [];

      for (const field of fields) {
        if (!field.isSearchable) continue;

        const fullPath = [...currentPath, field.identifier].join('.');

        if (field.fieldFormat === "relation" && field.tableIdentifier) {
          const subPaths = collectSearchablePaths(
            field.tableIdentifier,
            new Set(visitedTables),
            [...currentPath, field.identifier]
          );
          paths.push(...subPaths);
        } else {
          paths.push(fullPath);
        }
      }
      return paths;
    };

    const searchablePaths = collectSearchablePaths(relTable.identifier);
    if (isValidUUID(input)) searchablePaths.push('id');
    if (searchablePaths.length === 0) return baseQuery;

    return {
      ...(baseQuery ?? {}),
      [searchablePaths.join('+')]: { op: "~~~", v: input, or: "search" },
    };
  };

  const queryPage = async (input: string, offset: number): Promise<any[]> => {
    const baseQuery = await awaitQuery();
    const query = buildSearchQuery(input, baseQuery);
    const orderArray = field.storeData?.sortable || [];
    if (orderArray.length === 0) {
      store.getTableFieldsFor(field.relationTableIdentifier!)
        .filter(f => f.isSearchable && f.fieldFormat === FieldFormat.STRING)
        .forEach(f => orderArray.push([f.identifier, 'ASC']));
    }
    const opts: any = {
      limit: PAGE_SIZE + 1,
      page: 1 + offset / PAGE_SIZE,
      order: orderArray,
      includes: includesForQuery(),
    };
    if (simpleLabelKey) opts.order = [[simpleLabelKey!, "ASC"]];

    const results = await store.query(resolvedTableIdentifier, query, opts) ?? [];

    return results.map((r: any, i: number) => toOption(r, offset + i)).filter(Boolean);
  };

  const fetchOptions = async (inputValue: string): Promise<void> => {
    currentInput = inputValue;
    setLoading(true);
    try {
      const results = await queryPage(inputValue, 0);
      setHasMore(results.length > PAGE_SIZE);
      setAccOptions(results.slice(0, PAGE_SIZE));
    } catch (e) {
      console.error("FormatRelationEdit: error cargando opciones", e);
      setAccOptions([]);
    } finally {
      setLoading(false);
    }
  };

  // Debounce para onInput de createSelect
  let searchTimeout: ReturnType<typeof setTimeout> | undefined;
  const debouncedFetch = (inputValue: string) => {
    const pred = store.buildPredicate(buildSearchQuery(inputValue, field.relationQuery));
    setAccOptions((prev) => prev.filter((item) => pred(item.value)));
    if (searchTimeout) clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => fetchOptions(inputValue), 300);
  };

  // ── Infinite scroll ──────────────────────────────────────────────────────
  const loadMore = async () => {
    if (!hasMore() || loadingMore()) return;
    setLoadingMore(true);
    try {
      const more = await queryPage(currentInput, accOptions().length);
      if (more.length < PAGE_SIZE) setHasMore(false);
      if (more.length > 0) setAccOptions(prev => [...prev, ...more]);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleListScroll = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 40) loadMore();
  };

  // ── Carga de IDs ya en uso (solo si isUnique) ────────────────────────────
  const fetchUsedIds = async () => {
    if (!field.isUnique || !field.tableIdentifier || !field.identifier) return;

    try {
      // Consultar todos los registros del padre que ya tengan el FK asignado
      const existing = await store.query(
        field.tableIdentifier,
        { [field.identifier]: { op: '*' }, syncStatus: { op: '*' } }
      );
      const taken = new Set<string>(
        existing.map((r: any) => String(r[field.identifier!])).filter(Boolean)
      );

      // También revisar la caché de sesión (registros nuevos aún no persistidos)
      const cached = store.watchSession('cached-' + field.tableIdentifier, [])();
      if (Array.isArray(cached)) {
        cached.forEach((r: any) => {
          if (r[field.identifier!]) taken.add(String(r[field.identifier!]));
        });
      }

      // Si estamos editando, el valor actual del propio record no cuenta como "ocupado"
      const ownValue = record?.[field.identifier!];
      if (ownValue != null) taken.delete(String(ownValue));

      setUsedIds(taken);
    } catch (e) {
      console.error("FormatRelationEdit: error cargando IDs en uso", e);
    }
  };

  // ── createSelect ─────────────────────────────────────────────────────────
  const select = createSelect({
    options: accOptions,
    multiple: field.multiple,
    disabled: field.disabled,
    onInput: debouncedFetch,
    onChange: handleSelectChange,
    isOptionDisabled: (opt: any) => {
      if (props.isOptionDisabled?.(opt)) return true;
      if (field.isUnique && usedIds().has(String(opt?.id))) return true;
      if (field.multiple) return (select.value() as any[])?.some((s: any) => s?.id === opt?.id);
      return select.value()?.id === opt?.id;
    },
  });

  function handleSelectChange(selected: any) {
    const newPayload = normalizeToIds(
      field.multiple
        ? selected?.map((s: any) => s?.value ?? s) ?? []
        : selected?.value ?? selected
    );
    if (JSON.stringify(newPayload) === JSON.stringify(lastEmittedRef.current)) return;
    lastEmittedRef.current = newPayload;

    setSelectedValues(selected);
    cacheSelection(selected);

    if (!isInitialized()) return;

    validate();
    try { props.onChange?.(newPayload); } catch (e) { console.error("onChange error:", e); }
  }

  createEffect(on(selectedValues, (val) => {
    const current = select.value();
    if (JSON.stringify(current) !== JSON.stringify(val)) {
      select.setValue(val ?? (field.multiple ? [] : null));
    }
  }, { defer: true }));

  // ── Cache de sesión ──────────────────────────────────────────────────────
  const sessionKey = () =>
    `val_${props.record?.id ?? createSimpleHash(props.record) ?? props.field.tableIdentifier}_${props.field.identifier}`;

  const cacheSelection = (val: any) => {
    const keys = normalizeToIds(val);
    if (Array.isArray(keys) ? keys.length === 0 : !keys) {
      store.deleteSession(sessionKey());
    } else {
      store.setSession(sessionKey(), keys);
    }
  };

  // ── Valor inicial ────────────────────────────────────────────────────────
  const makeInitialSelected = async (val?: any) => {
    const rawValue = val !== undefined
      ? val
      : store.watchSession(sessionKey())()
      ?? record?.[field.identifier!]
      ?? field.default
      ?? (field.multiple ? [] : null);
    const objects = await idsToObjects(rawValue);
    if (field.multiple) {
      if (!Array.isArray(objects)) return [];
      return objects.map((obj: any, idx: number) => toOption(obj, idx)).filter(Boolean);
    }
    return objects ? toOption(objects, 0) : null;
  };

  // ── Validación ───────────────────────────────────────────────────────────
  const validate = async (): Promise<boolean> => {
    const errs: string[] = [];
    const sel = select.value() as any;
    const currentIds = normalizeToIds(
      field.multiple ? sel?.map((s: any) => s?.value ?? s) ?? [] : sel?.value ?? sel
    );
    if (field.isRequired) {
      if (field.multiple) {
        if (!Array.isArray(currentIds) || currentIds.length === 0) errs.push("Es requerido");
      } else {
        if (!currentIds) errs.push("Es requerido");
      }
    }
    setErrors(errs);
    const initialIds = normalizeToIds(
      record?.[field.identifier!] ?? field.default ?? (field.multiple ? [] : null)
    );
    setModified(JSON.stringify(initialIds) !== JSON.stringify(currentIds));
    return errs.length === 0;
  };

  // ── Reset ────────────────────────────────────────────────────────────────
  const reset = async (val?: any) => {
    setShowSelect(false);
    await Promise.resolve();
    store.deleteSession(sessionKey());
    const initial = await makeInitialSelected(val);
    setSelectedValues(initial);
    select.setValue(initial ?? (field.multiple ? [] : null));
    setErrors([]);
    setModified(false);
    setShowSelect(true);
  };

  // ── Quitar un chip (multiple) ────────────────────────────────────────────
  const removeChip = (idx: number) => {
    const arr = (select.value() as any[]) ?? [];
    const next = [...arr.slice(0, idx), ...arr.slice(idx + 1)];
    select.setValue(next);
    handleSelectChange(next);
  };

  // ── Quick pick ───────────────────────────────────────────────────────────
  const quickPickOptions = createMemo(() => {
    const sel: any[] = field.multiple ? (select.value() as any[] ?? []) : [];
    return accOptions()
      .filter(opt =>
        field.multiple
          ? !sel.some((s: any) => s?.id === opt?.id)
          : select.value()?.id !== opt?.id
      )
      .slice(0, 3)
      .map(opt => ({
        ...opt,
        text: renderLabelFromTemplate(
          formatSelectedMultiple,
          opt.value,
          opt.iconName ? <Icon name={opt.iconName} size={16} /> : <></>
        ),
      }));
  });

  const handleQuickPickClick = (option: any) => {
    const newValue = field.multiple ? [...(select.value() as any[] ?? []), option] : option;
    select.setValue(newValue);
    handleSelectChange(newValue);
  };

  // ── formatOptionLabel — maneja placeholders no resueltos ─────────────────
  const formatOptionLabel = (option: any, type: "label" | "value") => {
    if (option?.__unresolved) {
      const isUUID = isValidUUID(option.id);
      return (
        <WithTooltip tooltip={isUUID ? "Elemento no encontrado (posiblemente eliminado)" : "Personalizado"}>
          <span class="text-gray-400 italic flex items-center gap-1">
            {isUUID ? (
              <Icon name="warning" size={14} class="text-amber-500" />
            ) : (
              <Icon name="info" size={14} class="text-blue-500" />
            )}
            {unwrapSignal(option.text)}
          </span>
        </WithTooltip>
      );
    }

    const rec = option?.value ?? option ?? {};
    const iconEl = option?.iconName ? <Icon name={option.iconName} size={16} /> : null;
    const template = type === "label" ? (option?.template || formatSelection) : formatSelected;
    if (!template) return <>{iconEl}<span class="truncate">{unwrapSignal(option?.text) ?? "—"}</span></>;
    const useIcon = template.includes('|icon') ? null : iconEl;
    const rendered = renderLabelFromTemplate(template, rec, useIcon);
    return <><span class="truncate">{unwrapSignal(rendered)}</span></>;
  };

  // ── Inicialización ───────────────────────────────────────────────────────
  let inputRef!: HTMLInputElement;

  onMount(async () => {
    const initial = await makeInitialSelected();
    setSelectedValues(initial);
    select.setValue(initial ?? (field.multiple ? [] : null));
    await fetchOptions("");
    await fetchUsedIds();
    setIsInitialized(true);

    const ctrl = props.controller;
    if (!ctrl) return;
    ctrl.target = inputRef;
    ctrl.validate = validate;
    ctrl.getValue = () => {
      const sel = select.value() as any;
      return normalizeToIds(
        field.multiple ? sel?.map((s: any) => s?.value ?? s) ?? [] : sel?.value ?? sel
      );
    };
    ctrl.reset = reset;
  });

  onCleanup(() => {
    if (searchTimeout) clearTimeout(searchTimeout);
    if (props.controller) {
      delete props.controller.validate;
      delete props.controller.getValue;
      delete props.controller.reset;
    }
  });

  // ── Memos de UI ──────────────────────────────────────────────────────────
  const fieldName = createMemo(() => `${props.field.tableIdentifier}.${props.field.identifier}`);
  const fieldId = createMemo(() => fieldName().replace(/\./g, "-"));

  const hasValue = createMemo(() =>
    field.multiple
      ? Array.isArray(select.value()) && (select.value() as any[]).length > 0
      : !!select.value()
  );

  // Clase del contenedor principal
  const containerClass = createMemo(() => {
    const base = "relative flex items-center gap-1 min-h-[30px] w-full rounded-md border bg-white px-2.5 py-1 text-sm transition-colors cursor-text";
    const wrap = field.multiple ? "flex-wrap" : "flex-nowrap";
    const focus = select.isActive() ? "border-blue-500 ring-2 ring-blue-500/20" : "border-gray-300 hover:border-gray-400";
    const err = errors().length ? "error border-red-400 ring-2 ring-red-400/20" : "";
    const mod = modified() ? "modified" : "";
    const dis = select.disabled ? "bg-gray-50 opacity-60 cursor-not-allowed" : "";
    return [base, wrap, err || mod || focus, dis].filter(Boolean).join(" ");
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Render del Select personalizado
  // ─────────────────────────────────────────────────────────────────────────
  const customSelect = (
    <Show when={showSelect()}>
      <div class="relative w-full">
        <div style={{ background: `linear-gradient(90deg, transparent 0%, ${relTable.color || TABLE_DEFAULT_COLOR}25 16px, ${relTable.color || TABLE_DEFAULT_COLOR}20 85%, transparent 100%),
linear-gradient(180deg, transparent 0%, ${relTable.color || TABLE_DEFAULT_COLOR}15 20%, transparent 100%)`}}
          class={containerClass()}
          onFocusIn={select.onFocusIn}
          onFocusOut={select.onFocusOut}
          onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest("[data-chip]")) return;
            select.onMouseDown(e);
            if (!select.disabled) setTimeout(() => inputRef?.focus(), 0);
          }}
          onClick={() => !select.disabled && !select.isOpen() && select.toggleOpen()}
        >
          {/* Chips (multiple) */}
          <Show when={field.multiple}>
            <For each={select.value() as any[]}>
              {(val, idx) => (
                <span
                  data-chip
                  class={`
                    inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-md border max-w-[200px]
                    ${val?.__unresolved
                      ? 'bg-gray-100 border-gray-300 text-gray-500 italic'
                      : 'bg-blue-50 text-blue-800 border-blue-200'
                    }
                  `}
                >
                  <span class="truncate">{formatOptionLabel(val, "value")}</span>
                  <Show when={!select.disabled}>
                    <button
                      type="button"
                      data-chip
                      class="text-blue-400 hover:text-blue-700 shrink-0 transition-colors"
                      onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                      onClick={(e) => { e.stopPropagation(); removeChip(idx()); }}
                      tabIndex={-1}
                    >
                      <ClearIcon />
                    </button>
                  </Show>
                </span>
              )}
            </For>
          </Show>

          {/* Valor único */}
          <Show when={!field.multiple && select.hasValue() && !select.hasInputValue()}>
            <span class="absolute inset-y-0 left-2.5 flex items-center gap-1.5 pointer-events-none text-gray-800 text-sm max-w-[calc(100%-60px)]">
              {formatOptionLabel(select.value(), "value")}
            </span>
          </Show>

          {/* Input de búsqueda */}
          <input
            ref={inputRef}
            id={fieldId()}
            class="flex-1 bg-transparent outline-none text-sm text-gray-800 placeholder-gray-400 disabled:cursor-not-allowed"
            style={{ "min-width": "60px" }}
            value={select.inputValue()}
            placeholder={hasValue() ? "" : (field.storeData?.placeholder || "Buscar…")}
            disabled={select.disabled}
            onInput={(e) => select.setInputValue(e.currentTarget.value)}
            onKeyDown={select.onKeyDown}
            autocomplete="off"
          />

          {/* Acciones */}
          <span class="ml-auto flex items-center gap-1 pl-1 shrink-0">
            <Show when={field.storeData?.showClearButton !== false && hasValue() && !select.disabled}>
              <button
                type="button"
                title="Limpiar"
                tabIndex={-1}
                class="text-gray-400 hover:text-red-500 transition-colors p-0.5 rounded"
                onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                onClick={(e) => {
                  e.stopPropagation();
                  const empty = field.multiple ? [] : null;
                  select.setValue(empty);
                  handleSelectChange(empty);
                }}
              >
                <ClearIcon />
              </button>
            </Show>
            <Show when={loading()}>
              <SpinnerIcon />
            </Show>
            <Show when={!loading()}>
              <ChevronIcon open={select.isOpen()} />
            </Show>
          </span>
        </div>

        {/* Dropdown */}
        <Show when={select.isOpen()}>
          <div
            role="listbox"
            class="absolute z-50 mt-1 w-full rounded-md border border-gray-200 bg-white shadow-lg overflow-hidden"
            onMouseDown={select.onMouseDown}
          >
            <ul class="max-h-56 overflow-y-auto py-1 divide-y divide-gray-50" onScroll={handleListScroll}>
              <Show
                when={!loading()}
                fallback={
                  <li class="flex items-center justify-center gap-2 py-3 text-sm text-gray-400">
                    <SpinnerIcon /> Cargando…
                  </li>
                }
              >
                <For
                  each={select.options()}
                  fallback={
                    <li class="py-3 text-center text-sm text-gray-400">No hay resultados</li>
                  }
                >
                  {(option) => (
                    <li
                      role="option"
                      aria-selected={select.isOptionFocused(option)}
                      class={[
                        "flex items-center gap-2 px-3 py-2 text-sm cursor-pointer select-none transition-colors",
                        select.isOptionFocused(option) ? "bg-blue-50 text-blue-900" : "text-gray-800 hover:bg-gray-50",
                        select.isOptionDisabled(option) ? "opacity-40 cursor-not-allowed pointer-events-none" : "",
                      ].filter(Boolean).join(" ")}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => !select.isOptionDisabled(option) && select.pickOption(option)}
                    >
                      {formatOptionLabel(option, "label")}
                    </li>
                  )}
                </For>
              </Show>

              <Show when={loadingMore()}>
                <li class="flex items-center justify-center gap-2 py-2 text-xs text-gray-400">
                  <SpinnerIcon /> Cargando más…
                </li>
              </Show>
              <Show when={!loadingMore() && hasMore() && !loading()}>
                <li class="py-1.5 text-center text-xs text-gray-300">Desplázate para ver más</li>
              </Show>
            </ul>
          </div>
        </Show>
      </div>
    </Show>
  );

  // ── Quick pick bar ───────────────────────────────────────────────────────
  const quickPickBar = (
    <Show when={field.storeData?.quickPick && quickPickOptions().length > 0}>
      <div class="flex items-center flex-wrap gap-1 mt-1.5">
        <span class="text-gray-400 text-xs shrink-0">Quick pick:</span>
        <For each={quickPickOptions()}>
          {(option) => (
            <Button
              size="xs"
              variant="secondary"
              onClick={() => handleQuickPickClick(option)}
              class="px-2 py-0.5 text-xs"
            >
              {unwrapSignal(option.text)}
            </Button>
          )}
        </For>
      </div>
    </Show>
  );

  // ── Render final ─────────────────────────────────────────────────────────
  if (isFieldForm) {
    return (
      <div class="form-group relative">
        <label for={fieldId()} class="field-label">
          <WithTooltip tooltip={props.field.description}>
            <span class="inline-flex items-center gap-1">
              <Icon name={relTable.icon || 'db-entity'} size={14} class="inline-block align-middle" />
              {props.field.name}
            </span>
          </WithTooltip>
          {props.field.isRequired && <span class="required-asterisk"> *</span>}
        </label>
        <div class="input-container">
          {customSelect}
          {quickPickBar}
          {errors().length > 0 && (
            <div data-invalid class="field-error">{errors().join(". ")}</div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      title={errors().length > 0 ? errors().join(". ") : undefined}
      style={{ width: "100%" }}
    >
      {customSelect}
      {quickPickBar}
    </div>
  );
};

export default FormatRelationEdit;