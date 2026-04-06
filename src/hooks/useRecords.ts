// useRecords.ts
import { createSignal, onCleanup, Accessor, createEffect, untrack } from 'solid-js';
import { store } from '../app';
import { FilterInput, TableRecord } from '../types/schema';
import { createStore, reconcile } from 'solid-js/store';

interface QueryOptions {
  order?: Array<[string, 'ASC' | 'DESC']>;
  page?: number;
  limit?: number;
}

export type MaybeSignal<T> = T | Accessor<T>;

export function unwrapSignal<T>(value: MaybeSignal<T>): T {
  return typeof value === 'function' ? (value as Accessor<T>)() : value;
}

function getLoadingLabel(tableId: string) {
  const schemaTable = store.getTable(tableId);
  return `Cargando ${schemaTable?.namePlural || schemaTable?.name || tableId}...`;
}

/* ------------------------------------------------------------------
   IncludeRelProps
------------------------------------------------------------------- */
export type IncludeRelProps = Record<string, {
  foreignKey?: string;
  tableSource?: string;
  filters?: MaybeSignal<FilterInput | undefined>;
  options?: MaybeSignal<QueryOptions | undefined>;
  includes?: IncludeRelProps;
}>;

/* ------------------------------------------------------------------
   useRecordQuery
------------------------------------------------------------------- */
export function useRecordQuery<T extends TableRecord = TableRecord>(
  tableId: string,
  filters?: MaybeSignal<FilterInput | undefined>,
  options?: MaybeSignal<QueryOptions | undefined>,
  includes?: IncludeRelProps
): {
  data: T[];
  loading: Accessor<string>;
  error: Accessor<Error | null>;
  refresh: () => Promise<void>;
} {
  const [data, setData]       = createStore<T[]>([]);
  const [loading, setLoading] = createSignal(getLoadingLabel(tableId));
  const [error, setError]     = createSignal<Error | null>(null);

  let unsubscribe: (() => void) | null = null;
  let version = 0;

  createEffect(() => {
    const currentVersion = ++version;

    // ── Solo trackear lo que importa: filters y options ─────────────────
    // Leemos aquí (tracked) para que el effect re-corra ÚNICAMENTE cuando
    // el componente padre cambie los filtros o las opciones de query.
    const rawFilters     = unwrapSignal(filters);
    const currentOptions = unwrapSignal(options);

    // ── Todo lo demás en untrack ─────────────────────────────────────────
    // SchemaCache ahora observa table_defs/table_fields via liveQuery, así
    // cualquier write a esas tablas (incluso posx/posy) actualiza _tableDefs
    // signal. subscribeToQuery, normalizeFilters y getLoadingLabel leen
    // internamente memos de SchemaCache (_tablesByIdentifier, _fieldsById,
    // _tableFieldsMap). Sin untrack, esas lecturas quedarían trackeadas por
    // este createEffect y lo re-ejecutarían en cada cambio de schema —
    // causando que TODOS los useRecordQuery activos se re-suscriban y
    // recarguen sus datos aunque sus filtros no hayan cambiado.
    untrack(() => {
      const normalizedFilters = store.normalizeFilters(rawFilters, tableId)

      if (unsubscribe) { unsubscribe(); unsubscribe = null; }

      setLoading(getLoadingLabel(tableId));
      setError(null);

      const onLoading = () => {
        if (currentVersion !== version) return;
        setLoading(getLoadingLabel(tableId));
      };

      const onData = (rows: TableRecord[]) => {
        if (currentVersion !== version) return;
        setData(reconcile(rows as T[], { key: 'id' }));
        setLoading('');
      };

      unsubscribe = store.subscribeToQuery(
        tableId,
        normalizedFilters,
        currentOptions ?? {},
        onData,
        includes,
        onLoading,
      );
    });

    onCleanup(() => {
      version++;
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    });
  });

  const refresh = async () => {
    try {
      setLoading(getLoadingLabel(tableId));
      const rawFilters     = unwrapSignal(filters);
      const currentOptions = unwrapSignal(options);
      const result = await store.query<T>(tableId, rawFilters, currentOptions);
      setData(reconcile(result, { key: 'id' }));
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading('');
    }
  };

  return { data, loading, error, refresh };
}

/* ------------------------------------------------------------------
   useRecordCount
------------------------------------------------------------------- */
export function useRecordCount(
  tableId: string,
  filters?: MaybeSignal<FilterInput | undefined>
): {
  count: Accessor<number>;
  loading: Accessor<string>;
  error: Accessor<Error | null>;
  refresh: () => Promise<void>;
} {
  const [count, setCount]     = createSignal(0);
  const [loading, setLoading] = createSignal(getLoadingLabel(tableId));
  const [error, setError]     = createSignal<Error | null>(null);

  let unsubscribe: (() => void) | null = null;
  let version = 0;

  createEffect(() => {
    const currentVersion = ++version;
    const rawFilters = unwrapSignal(filters);

    untrack(() => {
      const normalizedFilters = store.normalizeFilters(rawFilters, tableId)

      if (unsubscribe) { unsubscribe(); unsubscribe = null; }

      setLoading(getLoadingLabel(tableId));
      setError(null);

      unsubscribe = store.subscribeToCount(
        tableId,
        normalizedFilters,
        (newCount: number) => {
          if (currentVersion !== version) return;
          setCount(newCount);
          setLoading('');
        }
      );
    });

    onCleanup(() => {
      version++;
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    });
  });

  const refresh = async () => {
    try {
      setLoading(getLoadingLabel(tableId));
      const c = await store.count(tableId, unwrapSignal(filters));
      setCount(c);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading('');
    }
  };

  return { count, loading, error, refresh };
}

/* ------------------------------------------------------------------
   useRecordTotal
------------------------------------------------------------------- */
export function useRecordTotal(
  tableId: string,
  fieldId: string,
  filters?: MaybeSignal<FilterInput | undefined>
): {
  total: Accessor<number>;
  loading: Accessor<string>;
  error: Accessor<Error | null>;
  refresh: () => Promise<void>;
} {
  const [total, setTotal]     = createSignal(0);
  const [loading, setLoading] = createSignal(getLoadingLabel(tableId));
  const [error, setError]     = createSignal<Error | null>(null);

  let unsubscribe: (() => void) | null = null;
  let version = 0;

  createEffect(() => {
    const currentVersion = ++version;
    const rawFilters = unwrapSignal(filters);

    untrack(() => {
      const normalizedFilters = store.normalizeFilters(rawFilters, tableId)

      if (unsubscribe) { unsubscribe(); unsubscribe = null; }

      setLoading(getLoadingLabel(tableId));
      setError(null);

      unsubscribe = store.subscribeToTotal(
        tableId,
        fieldId,
        normalizedFilters,
        (newTotal: number) => {
          if (currentVersion !== version) return;
          setTotal(newTotal);
          setLoading('');
        }
      );
    });

    onCleanup(() => {
      version++;
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    });
  });

  const refresh = async () => {
    try {
      setLoading(getLoadingLabel(tableId));
      const t = await store.total(tableId, fieldId, unwrapSignal(filters));
      setTotal(t);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading('');
    }
  };

  return { total, loading, error, refresh };
}