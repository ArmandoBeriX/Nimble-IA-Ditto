// FormatNumberEdit.tsx
import { createSignal, createEffect, onCleanup, Show, createMemo, onMount, For } from "solid-js";
import { FieldProps } from "../../FieldEdit";
import { store } from "../../../../app";
import { createSimpleHash } from "../../../../lib/utils/utils";
import WithTooltip from "../../../ui/tooltip/WithTooltip";

/**
 * FieldNumber con soporte opcional de range slider:
 * - Si props.field.storeData.range === true y existen min y max, se muestra un <input type="range">.
 * - Mover el range actualiza el input numérico y viceversa.
 * - storeData.step se usa como step del range; si no existe, step = 1.
 * - Si field.fieldFormat === 'float' el input acepta decimales; en otro caso exige enteros.
 */
export default function FormatNumberEdit(props: FieldProps) {
  const isFieldForm = props.isFieldForm ?? true;

  if (isFieldForm && !props.field.isEditable) {
    return <></>;
  }

  // --- Cache key y valor inicial constante (no reactivo a cambios posteriores)
  const cacheKey = () =>
    'val_' +
    (props.record?.id ?? props.field.tableIdentifier ?? createSimpleHash(props.record)) +
    '_' + props.field.identifier;

  const getInitialValue = (): string => {
    const sessionValue = store.watchSession(cacheKey())();
    const v = sessionValue ?? props.record?.[props.field.identifier!] ?? props.field.default;
    if (v === null || typeof v === "undefined" || v === "") return "";
    return String(v);
  };

  const initialRawValue = getInitialValue(); // constante

  const [inputValue, setInputValue] = createSignal<string>(initialRawValue);
  const setInputValueAndCache = (val: string) => {
    setInputValue(val);
    store.setSession(cacheKey(), val);
  };

  const [sliderValue, setSliderValue] = createSignal<string>(""); // sincronizado con input cuando hay range
  const [isFocused, setIsFocused] = createSignal(false);
  const [errors, setErrors] = createSignal<string[]>([]);
  const [isModified, setIsModified] = createSignal(false);

  const isFloat = createMemo(() => props.field.fieldFormat === "float");

  const fieldName = createMemo(() =>
    `${props.field.tableIdentifier}.${props.field.identifier}`
  );

  const fieldId = createMemo(() =>
    fieldName().replace(/\./g, "-")
  );

  // helpers para min/max
  const minValue = createMemo(() => {
    const m = props.field.storeData?.min;
    if (m === undefined || m === null) return null;
    const n = Number(m);
    return Number.isNaN(n) ? null : n;
  });
  const maxValue = createMemo(() => {
    const m = props.field.storeData?.max;
    if (m === undefined || m === null) return null;
    const n = Number(m);
    return Number.isNaN(n) ? null : n;
  });

  const hasRange = createMemo(() => {
    return !!props.field.storeData?.range && minValue() !== null && maxValue() !== null;
  });

  const rangeStep = createMemo(() => {
    const s = props.field.storeData?.step;
    const n = Number(s);
    return (!Number.isNaN(n) && s !== undefined && s !== null) ? n : 1;
  });

  // parsea input a número o null
  const parseNumber = (s: string): number | null => {
    if (s === null || s === undefined) return null;
    const trimmed = String(s).trim();
    if (trimmed === "") return null;
    const normalized = trimmed.replace(",", ".");
    const n = Number(normalized);
    if (Number.isNaN(n)) return null;
    return n;
  };

  // validación principal
  const validateField = async (newValue?: string): Promise<boolean> => {
    const s = typeof newValue !== "undefined" ? newValue : inputValue();
    const errs: string[] = [];

    const parsed = parseNumber(s);

    if (props.field.isRequired && parsed === null) {
      errs.push("Es requerido");
    }

    if (s !== "" && parsed === null) {
      errs.push("Valor numérico inválido");
    }

    if (parsed !== null && !isFloat()) {
      if (!Number.isInteger(parsed)) errs.push("Debe ser un número entero");
    }

    if (isFieldForm) {
      const min = minValue();
      const max = maxValue();
      if (parsed !== null && min !== null && parsed < min) {
        errs.push(`Mínimo ${min}`);
      }
      if (parsed !== null && max !== null && parsed > max) {
        errs.push(`Máximo ${max}`);
      }
    }

    setErrors(errs);
    setIsModified(s !== initialRawValue);
    return errs.length === 0;
  };

  // Sincronización inicial del slider (solo si hay range)
  createEffect(() => {
    if (!hasRange()) return;
    const parsed = parseNumber(inputValue());
    if (parsed !== null) {
      const min = minValue()!;
      const max = maxValue()!;
      let v = parsed;
      if (v < min) v = min;
      if (v > max) v = max;
      if (String(v) !== sliderValue()) setSliderValue(String(v));
    } else {
      // Si no hay valor, establecer slider al mínimo
      const min = minValue()!;
      setSliderValue(String(min));
    }
  });

  // manejadores
  let onInputTimeout: ReturnType<typeof setTimeout> | null = null;

  const handleInput = (event: Event) => {
    const val = (event.target as HTMLInputElement).value;
    setInputValueAndCache(val);
    const parsed = parseNumber(val);

    if (hasRange() && parsed !== null) {
      const min = minValue()!;
      const max = maxValue()!;
      let v = parsed;
      if (v < min) v = min;
      if (v > max) v = max;
      setSliderValue(String(v));
    }

    props.onInput?.(parsed);
    if (onInputTimeout) clearTimeout(onInputTimeout);
    onInputTimeout = setTimeout(() => {
      props.onChange?.(parsed);
    }, 400);
    void validateField(val);
  };

  const handleRangeInput = (event: Event) => {
    const val = (event.target as HTMLInputElement).value;
    setSliderValue(val);
    setInputValueAndCache(val);
    const parsed = parseNumber(val);
    props.onInput?.(parsed);
    void validateField(val);
  };

  const handleBlur = (event: FocusEvent) => {
    setIsFocused(false);
    props.onBlur?.(event);
    void validateField();
  };

  const handleFocus = (event: FocusEvent) => {
    setIsFocused(true);
    props.onFocus?.(event);
  };

  createEffect(() => {
    setIsModified(inputValue() !== initialRawValue);
  });

  let inputEl: HTMLInputElement;

  onMount(() => {
    const ctrl = props.controller;
    if (!ctrl) return;
    ctrl.target = inputEl;
    ctrl.validate = (opts?: any) => validateField();
    ctrl.getValue = () => parseNumber(inputValue());
    ctrl.reset = (val?: any) => {
      store.deleteSession(cacheKey());
      const init = val !== undefined ? val : initialRawValue;
      setInputValueAndCache(init);
      if (hasRange()) {
        const parsed = parseNumber(init);
        if (parsed !== null) setSliderValue(String(parsed));
        else setSliderValue(String(minValue() ?? 0));
      }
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
    if (onInputTimeout) clearTimeout(onInputTimeout);
  });

  const inputClass = () => {
    let cls = "form-input hover:border-gray-400 transition-colors";
    if (errors().length > 0) cls += " error hover:border-red-400";
    if (isModified()) cls += " modified";
    cls += isFloat() ? " field-float" : " field-int";
    if (hasRange()) cls += " input-with-range";
    return cls;
  };

  const stepAttr = () => (isFloat() ? "any" : "1");
  const inputModeAttr = () => (isFloat() ? "decimal" : "numeric");
  const minAttr = () => (minValue() !== null ? String(minValue()!) : undefined);
  const maxAttr = () => (maxValue() !== null ? String(maxValue()!) : undefined);
  const rangeMinAttr = () => (minValue() !== null ? String(minValue()!) : undefined);
  const rangeMaxAttr = () => (maxValue() !== null ? String(maxValue()!) : undefined);
  const rangeStepAttr = () => String(rangeStep());

  // Posición del thumb en % para la burbuja flotante
  const thumbPercent = createMemo(() => {
    const v = parseNumber(sliderValue());
    const min = minValue();
    const max = maxValue();
    if (v === null || min === null || max === null || max === min) return 0;
    return Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
  });

  // Ticks: min, 25%, 50%, 75%, max
  const ticks = createMemo(() => {
    const min = minValue();
    const max = maxValue();
    if (min === null || max === null) return [];
    const step = rangeStep();
    const range = max - min;
    const positions = [0, 25, 50, 75, 100];
    return positions.map(pct => {
      let val = min + (range * pct) / 100;
      // snap al step más cercano
      val = Math.round(val / step) * step;
      val = Math.min(max, Math.max(min, val));
      return { pct, val: isFloat() ? parseFloat(val.toFixed(2)) : Math.round(val) };
    });
  });

  if (isFieldForm) {
    return (
      <div class="form-group">
        <WithTooltip tooltip={props.field.description}>
          <label for={fieldId()} class="field-label">
            {props.field.name}
            {props.field.isRequired && <span class="required-asterisk"> *</span>}
          </label>
        </WithTooltip>

        <div class="input-container">
          {/* Input numérico: oculto visualmente cuando hay range, pero mantiene ref para el controller */}
          <input
            ref={el => inputEl = el}
            id={fieldId()}
            name={fieldName()}
            class={hasRange() ? "sr-only" : inputClass()}
            placeholder={props.field.storeData?.placeholder ?? ""}
            required={props.field.isRequired}
            onBlur={handleBlur}
            onFocus={handleFocus}
            onInput={handleInput}
            type="number"
            inputMode={inputModeAttr()}
            step={stepAttr()}
            min={minAttr()}
            max={maxAttr()}
            value={inputValue()}
            tabIndex={hasRange() ? -1 : 0}
            aria-hidden={hasRange()}
          />

          <Show when={hasRange()}>
            <div class="relative w-full group">
              {/* Burbuja flotante */}
              <div
                class="absolute -translate-x-1/2 pointer-events-none transition-[left,opacity] duration-100 opacity-40 group-hover:opacity-100"
                style={{
                  top: '-15px',
                  left: `calc(${thumbPercent()}% + ${(8 - thumbPercent() * 0.16).toFixed(1)}px)`
                }}
              >
                <div class="flex items-center justify-center rounded bg-blue-500/90 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm whitespace-nowrap">
                  {sliderValue() !== "" ? sliderValue() : (minValue() ?? '')}
                </div>
                <span class="block mx-auto w-0 h-0 border-x-[3px] border-x-transparent border-t-[3px] border-t-blue-500/90" />
              </div>

              {/* Slider */}
              <input
                type="range"
                aria-label={props.field.name}
                min={rangeMinAttr()}
                max={rangeMaxAttr()}
                step={rangeStepAttr()}
                value={sliderValue()}
                onInput={handleRangeInput}
                class="w-full h-1 cursor-pointer appearance-none rounded-full bg-gray-200 accent-blue-500"
              />

              {/* Ticks numéricos */}
              <div class="relative h-3 mt-0.5">
                <For each={ticks()}>
                  {(tick) => {
                    const tOffset = (8 - tick.pct * 0.16).toFixed(1);
                    return (
                      <span
                        class="absolute -translate-x-1/2 text-[9px] leading-none text-gray-400 select-none"
                        style={{ left: `calc(${tick.pct}% + ${tOffset}px)` }}
                      >
                        {tick.val}
                      </span>
                    );
                  }}
                </For>
              </div>
            </div>
          </Show>
        </div>

        <Show when={errors().length > 0}>
          <div class="field-error">{errors().join(". ")}</div>
        </Show>
      </div>
    );
  } else {
    return (
      <div title={errors().length > 0 ? errors().join(". ") : undefined} style="width:100%">
        <div class="input-container">
          <input
            ref={el => inputEl = el}
            id={fieldId()}
            name={fieldName()}
            class={hasRange() ? "sr-only" : inputClass()}
            placeholder={props.field.storeData?.placeholder ?? ""}
            required={props.field.isRequired}
            onBlur={handleBlur}
            onFocus={handleFocus}
            onInput={handleInput}
            type="number"
            inputMode={inputModeAttr()}
            step={stepAttr()}
            min={minAttr()}
            max={maxAttr()}
            value={inputValue()}
            tabIndex={hasRange() ? -1 : 0}
            aria-hidden={hasRange()}
          />
          <Show when={hasRange()}>
            {/* mismo bloque de slider, podrías extraerlo a un componente si se repite */}
            <div class="relative w-full group">
              <div
                class="absolute -translate-x-1/2 pointer-events-none transition-[left,opacity] duration-100 opacity-40 group-hover:opacity-100"
                style={{
                  top: '-15px',
                  left: `calc(${thumbPercent()}% + ${(8 - thumbPercent() * 0.16).toFixed(1)}px)`
                }}
              >
                <div class="flex items-center justify-center rounded bg-blue-500/90 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm whitespace-nowrap">
                  {sliderValue() !== "" ? sliderValue() : (minValue() ?? '')}
                </div>
                <span class="block mx-auto w-0 h-0 border-x-[3px] border-x-transparent border-t-[3px] border-t-blue-500/90" />
              </div>
              <input
                type="range"
                aria-label={props.field.name}
                min={rangeMinAttr()}
                max={rangeMaxAttr()}
                step={rangeStepAttr()}
                value={sliderValue()}
                onInput={handleRangeInput}
                class="w-full h-1 cursor-pointer appearance-none rounded-full bg-gray-200 accent-blue-500"
              />
              <div class="relative h-3 mt-0.5">
                <For each={ticks()}>
                  {(tick) => {
                    const tOffset = (8 - tick.pct * 0.16).toFixed(1);
                    return (
                      <span
                        class="absolute -translate-x-1/2 text-[9px] leading-none text-gray-400 select-none"
                        style={{ left: `calc(${tick.pct}% + ${tOffset}px)` }}
                      >
                        {tick.val}
                      </span>
                    );
                  }}
                </For>
              </div>
            </div>
          </Show>
        </div>
      </div>
    );
  }
}