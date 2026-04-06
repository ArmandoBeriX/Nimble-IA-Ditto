import { createSignal, createEffect, onCleanup, Show, createMemo, onMount } from "solid-js";
import { store } from "../../../../app";
import { FieldProps } from "../../FieldEdit";
import { createSimpleHash } from "../../../../lib/utils/utils";
import WithTooltip from "../../../ui/tooltip/WithTooltip";
import FilterSelectorButton from "../../../utils/FilterSelector";
import { ColumnSelectorButton } from "../../../utils/ColumnSelector"; // nuevo import

export default function FormatJsonEdit(props: FieldProps) {
  const isFieldForm = props.isFieldForm ?? true;
  if (isFieldForm && !props.field.isEditable) return <></>;

  const cacheKey = () =>
    'val_' +
    (props.record?.id ?? props.field.tableIdentifier ?? createSimpleHash(props.record)) +
    '_' + props.field.identifier;

  const getInitialValue = (): string => {
    const cached = store.watchSession(cacheKey())();
    if (cached !== undefined) return cached;
    const recordVal = props.record?.[props.field.identifier!];
    if (recordVal !== undefined && recordVal !== null) {
      return typeof recordVal === 'string' ? recordVal : JSON.stringify(recordVal);
    }
    return props.field.default ?? '';
  };

  const initialValue = getInitialValue();

  const [value, setValue] = createSignal<string>(initialValue);
  const [isFocused, setIsFocused] = createSignal(false);
  const [errors, setErrors] = createSignal<string[]>([]);
  const [isModified, setIsModified] = createSignal(false);
  const [autoFormat, setAutoFormat] = createSignal(true);

  let inputEl!: HTMLTextAreaElement | HTMLInputElement;

  const setValueAndCache = (val: string) => {
    setValue(val);
    store.setSession(cacheKey(), val);
  };

  const jsonFormat = createMemo(() => props.field.storeData?.jsonFormat || '');

  const filterTableIdentifier = createMemo(() =>
    store.resolveTableIdentifier(props.field.relationTableIdentifier, props.record) || props.field.tableIdentifier!
  );

  // Nuevo: identificador de tabla para el selector de columnas (misma lógica que filtros)
  const columnTableIdentifier = createMemo(() =>
    store.resolveTableIdentifier(props.field.relationTableIdentifier, props.record) || props.field.tableIdentifier!
  );

  const fieldName = createMemo(() => `${props.field.tableIdentifier}.${props.field.identifier}`);
  const fieldId = createMemo(() => fieldName().replace(/\./g, '-'));

  const inputClass = createMemo(() => {
    let cls = 'form-input hover:border-gray-400 transition-colors';
    if (errors().length > 0) cls += ' error hover:border-red-400';
    if (isModified()) cls += ' modified';
    return cls + ' field-json';
  });

  const lengthInfo = createMemo(() => {
    if (!isFocused() || (jsonFormat() === 'filter') || (jsonFormat() === 'column')) return null;
    return `${value().length} caracteres`;
  });

  createEffect(() => setIsModified(value() !== initialValue));

  const validateField = async (newValue?: string): Promise<boolean> => {
    const v = newValue ?? value();
    const errs: string[] = [];

    if (isFieldForm) {
      if (props.field.isRequired && v.length === 0) {
        errs.push('Este campo es requerido');
      }

      // Validación JSON según el formato
      if (jsonFormat() === 'filter' && v) {
        try {
          JSON.parse(v);
        } catch {
          errs.push('El valor almacenado no es un JSON válido');
        }
      }

      if (jsonFormat() === 'column' && v) {
        try {
          const parsed = JSON.parse(v);
          if (!Array.isArray(parsed)) {
            errs.push('El valor debe ser un arreglo de columnas');
          }
        } catch {
          errs.push('JSON inválido');
        }
      }

      if (!(jsonFormat() === 'filter') && !(jsonFormat() === 'column') && v) {
        try {
          JSON.parse(v);
        } catch {
          errs.push('JSON inválido');
        }
      }
    }

    setErrors(errs);
    return errs.length === 0;
  };

  const handleInput = (e: Event) => {
    const target = e.target as HTMLTextAreaElement;
    const newValue = target.value;
    setValueAndCache(newValue);
    props.onInput?.(newValue);
    setTimeout(() => props.onChange?.(newValue), 250);
    void validateField(newValue);
  };

  const handleBlur = (e: FocusEvent) => {
    setIsFocused(false);
    props.onBlur?.(e);
    if (!(jsonFormat() === 'filter') && !(jsonFormat() === 'column') && autoFormat()) {
      try {
        const parsed = JSON.parse(value());
        const formatted = JSON.stringify(parsed, null, 2);
        if (formatted !== value()) {
          setValueAndCache(formatted);
          if (inputEl) (inputEl as HTMLTextAreaElement).value = formatted;
        }
      } catch {
        // No formateamos si no es válido
      }
    }
    void validateField();
  };

  const handleFocus = (e: FocusEvent) => {
    setIsFocused(true);
    props.onFocus?.(e);
  };

  const handleFormatClick = () => {
    try {
      const parsed = JSON.parse(value());
      const formatted = JSON.stringify(parsed, null, 2);
      setValueAndCache(formatted);
      if (inputEl) (inputEl as HTMLTextAreaElement).value = formatted;
    } catch {
      // No hacer nada
    }
  };

  onMount(() => {
    if (inputEl) {
      inputEl.value = initialValue;
    }

    const ctrl = props.controller;
    if (!ctrl) return;
    ctrl.target = inputEl as any;
    ctrl.validate = () => validateField();
    ctrl.getValue = () => JSON.parse(value() || '{}');
    ctrl.reset = (val?: any) => {
      store.deleteSession(cacheKey());
      const v = val !== undefined ? val : getInitialValue();
      if (inputEl) inputEl.value = v;
      setValueAndCache(v);
      setErrors([]);
      setIsModified(false);
    };
  });

  onCleanup(() => {
    if (props.controller) {
      delete props.controller.validate;
      delete props.controller.getValue;
      delete props.controller.reset;
    }
  });

  // Nuevo: parsea el valor JSON como arreglo de columnas, con fallback a []
  const visibleColumns = createMemo(() => {
    try {
      const parsed = JSON.parse(value());
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });

  // Nuevo: setter para visibleColumns – actualiza el valor JSON y notifica cambios
  const setVisibleColumns = (newColumns: string[]) => {
    const str = JSON.stringify(newColumns);
    if (inputEl) inputEl.value = str;
    setValueAndCache(str);
    props.onChange?.(str);
    void validateField(str);
  };

  // Nuevo: obtiene los campos disponibles para la tabla objetivo
  const availableFields = createMemo(() => {
    const tableId = columnTableIdentifier();
    if (!tableId) return [];
    return store.getTableFieldsFor(tableId) || [];
  });

  // Nuevo: columnas fijas y predeterminadas desde storeData
  const frozenColumns = createMemo(() => props.field.storeData?.frozenColumns || []);
  const defaultColumns = createMemo(() => props.field.storeData?.defaultColumns || []);

  const renderInput = () => {
    if (jsonFormat() === 'filter') {
      return (
        <>
          <input type="hidden" ref={(el) => { inputEl = el; }} id={fieldId()} name={fieldName()} value={value()} />
          <FilterSelectorButton
            tableIdentifier={filterTableIdentifier()}
            filters={() => {
              try {
                return JSON.parse(value() || '{}');
              } catch {
                return {};
              }}
            }
            setFilters={(v) => {
              const str = JSON.stringify(v);
              if (inputEl) inputEl.value = str;
              setValueAndCache(str);
              props.onChange?.(str);
              void validateField(str);
            }}
            buttonProps={{ variant: 'outline', size: 'sm', text: 'Editar filtros', showBadge: true, }}
          />
          {/* Elemento oculto para que el selector .form-group:has(.modified) funcione */}
          <Show when={isModified()}>
            <span style="display: none" class="modified" />
          </Show>
        </>
      );
    } else if (jsonFormat() === 'column') {
      return (
        <>
          <input type="hidden" ref={(el) => { inputEl = el; }} id={fieldId()} name={fieldName()} value={value()} />
          <ColumnSelectorButton
            availableFields={availableFields()}
            visibleColumns={visibleColumns}
            setVisibleColumns={setVisibleColumns}
            frozenColumns={frozenColumns()}
            defaultColumns={defaultColumns()}
            buttonProps={{
              variant: 'outline',
              size: 'sm',
              text: 'Editar columnas',
            }}
          />
          <Show when={isModified()}>
            <span style="display: none" class="modified" />
          </Show>
        </>
      );
    } else {
      return (
        <>
          <textarea
            ref={(el) => { inputEl = el; }}
            id={fieldId()}
            name={fieldName()}
            class={`${inputClass()} json-textarea w-full font-mono`}
            placeholder="Ingresa JSON válido"
            onInput={handleInput}
            onBlur={handleBlur}
            onFocus={handleFocus}
            rows={5}
          />
          <div class="flex items-center gap-2 mt-1">
            <label class="auto-format-checkbox text-sm text-gray-600">
              <input
                type="checkbox"
                checked={autoFormat()}
                onChange={(e) => setAutoFormat(e.currentTarget.checked)}
              />
              <span class="ml-1">Formatear al salir</span>
            </label>
            <button
              type="button"
              onClick={handleFormatClick}
              class="text-xs px-2 py-1 rounded bg-gray-200 hover:bg-gray-300 transition-colors"
            >
              Formatear ahora
            </button>
          </div>
        </>
      );
    }
  };

  if (isFieldForm) {
    return (
      <div class="form-group">
        <WithTooltip tooltip={props.field.description}>
          <label for={fieldId()} class="field-label">
            {props.field.name}
            {props.field.isRequired && <span class="required-asterisk"> *</span>}
            <Show when={lengthInfo()}>
              <span class="length-info"> ({lengthInfo()})</span>
            </Show>
          </label>
        </WithTooltip>

        <div class="input-container">
          {renderInput()}
        </div>

        <Show when={errors().length > 0}>
          <div class="field-error">{errors().join('. ')}</div>
        </Show>
      </div>
    );
  }

  return (
    <div title={errors().length > 0 ? errors().join('. ') : undefined} style="width:100%">
      <div class="input-container">
        {renderInput()}
      </div>
    </div>
  );
}