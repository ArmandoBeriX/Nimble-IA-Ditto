import { Accessor, Setter, createSignal, onCleanup } from "solid-js";
import { FilterInput, TableField } from "../../types/schema";
import Icon from "../ui/icon/Icon";

interface SearchBarProps {
  availableFields: Array<TableField | string>;
  searchFilters: Accessor<FilterInput>;
  setSearchFilters: Setter<FilterInput>;
  placeholder?: string;
  debounceDelay?: number;
  onInputRef?: (input: HTMLInputElement) => void;
  class?: string;
  style?: string;
}

export function SearchBar(props: SearchBarProps) {
  const delay = () => props.debounceDelay ?? 200;

  const searchableFields = (): string[] => {
    if (props.availableFields.length === 0) return [];
    return typeof props.availableFields[0] === "object"
      ? (props.availableFields as TableField[]).filter(f => f.isSearchable).map(f => f.identifier)
      : (props.availableFields as string[]);
  };

  const getCurrentValue = () => {
    const entry = Object.values(props.searchFilters()).find(f => f.or === "search");
    return entry?.v ?? "";
  };

  const buildSearchFilter = (value: string): FilterInput => {
    const trimmed = value.trim();
    const fields = searchableFields();
    if (!trimmed || !fields.length) return {};
    return {
      [fields.join("+")]: { op: "~~~", v: trimmed, or: "search" },
    };
  };

  const [pendingValue, setPendingValue] = createSignal(getCurrentValue());
  let timer: number | undefined;

  const onInput = (value: string) => {
    setPendingValue(value);
    if (timer) clearTimeout(timer);
    timer = window.setTimeout(() => {
      props.setSearchFilters(() => buildSearchFilter(value));
      timer = undefined;
    }, delay());
  };

  onCleanup(() => { if (timer) clearTimeout(timer); });

  const isDisabled = () => searchableFields().length === 0;
  const placeholder = () =>
    isDisabled()
      ? "No hay campos de búsqueda"
      : (props.placeholder ?? "Buscar…");

  return (
    <div class={`relative flex items-center ${props.class ?? ""}`}>
      <input
        ref={el => props.onInputRef?.(el)}
        type="search"
        placeholder={placeholder()}
        disabled={isDisabled()}
        value={pendingValue()}
        onInput={e => onInput(e.currentTarget.value)}
        style={props.style}
        class={[
          "w-full rounded-lg border py-1 pl-8 pr-3 text-sm",
          "transition-all duration-200 ease-in-out",

          // Estado normal
          "bg-white/50 border-gray-200 placeholder:text-gray-400",

          // Hover
          "hover:bg-white/70 hover:border-gray-300 hover:shadow-sm hover:placeholder:text-gray-500",

          // Focus
          "focus:outline-none focus:ring-2 focus:ring-blue-500/50 focus:border-blue-500 focus:bg-white/80 focus:shadow-md",

          // Disabled
          "disabled:bg-gray-50/70 disabled:text-gray-400 disabled:cursor-not-allowed disabled:border-gray-200",
          "disabled:hover:bg-gray-50 disabled:hover:border-gray-200 disabled:hover:shadow-none",
        ].join(" ")}
      />

      {/* Search icon — hidden when there's text (input[type=search] adds its own clear) */}
      <span class="pointer-events-none absolute left-2.5 text-gray-400">
        <Icon name="search" size={14} stroke="currentColor" />
      </span>
    </div>
  );
}