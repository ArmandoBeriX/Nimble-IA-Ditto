import { For, onCleanup, onMount, createSignal, JSXElement } from "solid-js";
import Icon from "../components/ui/icon/Icon";

type ToastKind = "info" | "success" | "error" | "warning";
type ToastItem = {
  id: string;
  kind: ToastKind;
  content: string | JSXElement;
  ttl: number;
  visible: boolean;
};

type TimerEntry = {
  timeoutId?: number;
  removeId?: number;
  startedAt: number;
  remaining: number;
};

const uid = () => Math.random().toString(36).slice(2, 9);
const EXIT_ANIMATION_MS = 220;
const DEFAULT_TTL = 4500;

// ─── Estilos por tipo ────────────────────────────────────────────────────────
// IMPORTANTE: todas las clases son estáticas para que Tailwind no las purgue.
// Se usan cyan/green/red/yellow porque están en el sistema de variables dark.
//
// `icon` es una FUNCIÓN, no un JSXElement. En SolidJS los nodos JSX son nodos
// DOM reales: si los guardas como valor estático el primer toast consume el
// nodo y los siguientes reciben una referencia ya montada → sin icono.
// Llamar icon() en el render crea un nodo nuevo cada vez.
const kindStyles: Record<
  ToastKind,
  { container: string; iconBg: string; icon: () => JSXElement }
> = {
  info: {
    container: "bg-cyan-500/80 hover:bg-cyan-500",
    iconBg: "bg-cyan-100 text-cyan-700",
    icon: () => <Icon name="info" size={20} class="stroke-current" />,
  },
  success: {
    container: "bg-green-500/80 hover:bg-green-500",
    iconBg: "bg-green-100 text-green-700",
    icon: () => <Icon name="checked" size={20} class="stroke-current" />,
  },
  error: {
    container: "bg-red-500/80 hover:bg-red-500",
    iconBg: "bg-red-100 text-red-700",
    icon: () => <Icon name="error" size={20} class="stroke-current" />,
  },
  warning: {
    container: "bg-yellow-500/80 hover:bg-yellow-500",
    iconBg: "bg-yellow-100 text-yellow-700",
    icon: () => <Icon name="warning" size={20} class="stroke-current" />,
  },
};

// ─── API pública ─────────────────────────────────────────────────────────────
export const toast = {
  _push: (item: Omit<ToastItem, "id" | "visible">) => {
    const id = uid();
    _add({ id, visible: false, ...item });
    return id;
  },
  info: (content: string | JSXElement, duration?: number) =>
    toast._push({ kind: "info", content, ttl: duration ?? DEFAULT_TTL }),
  success: (content: string | JSXElement, duration?: number) =>
    toast._push({ kind: "success", content, ttl: duration ?? DEFAULT_TTL }),
  error: (content: string | JSXElement, duration?: number) =>
    toast._push({ kind: "error", content, ttl: duration ?? DEFAULT_TTL }),
  warning: (content: string | JSXElement, duration?: number) =>
    toast._push({ kind: "warning", content, ttl: duration ?? DEFAULT_TTL }),
  dismiss: (id: string) => _remove(id),
};

let _add: (t: ToastItem) => void = () => {};
let _remove: (id: string) => void = () => {};

// ─── Posición ─────────────────────────────────────────────────────────────────
type Position = "top-right" | "bottom-right" | "top-left" | "bottom-left";

const containerPositionClass: Record<Position, string> = {
  "top-right": "top-4 right-4 items-end",
  "bottom-right": "bottom-4 right-4 items-end",
  "top-left": "top-4 left-4 items-start",
  "bottom-left": "bottom-4 left-4 items-start",
};

// Clases de animación: hidden → visible y hidden de salida.
// top-* : entra desde arriba (-translate-y-2), bottom-* desde abajo (translate-y-2)
const hiddenClass: Record<Position, string> = {
  "top-right": "-translate-y-2 scale-95 opacity-0",
  "top-left": "-translate-y-2 scale-95 opacity-0",
  "bottom-right": "translate-y-2 scale-95 opacity-0",
  "bottom-left": "translate-y-2 scale-95 opacity-0",
};

// ─── Componente ───────────────────────────────────────────────────────────────
export function ToastRoot(props: { position?: Position }) {
  const [items, setItems] = createSignal<ToastItem[]>([]);
  const position = (props.position ?? "top-right") as Position;
  const timers = new Map<string, TimerEntry>();

  // ── Timers ────────────────────────────────────────────────────────────────
  const clearTimer = (id: string) => {
    const timer = timers.get(id);
    if (!timer) return;
    if (timer.timeoutId) window.clearTimeout(timer.timeoutId);
    if (timer.removeId) window.clearTimeout(timer.removeId);
    timers.delete(id);
  };

  const startDismissTimer = (id: string, ttl: number) => {
    if (ttl <= 0) return;
    const existing = timers.get(id);
    if (existing?.timeoutId) window.clearTimeout(existing.timeoutId);
    const startedAt = Date.now();
    const timeoutId = window.setTimeout(() => _remove(id), ttl);
    timers.set(id, {
      startedAt,
      remaining: ttl,
      timeoutId,
      removeId: existing?.removeId,
    });
  };

  const pauseDismissTimer = (id: string) => {
    const timer = timers.get(id);
    if (!timer || !timer.timeoutId) return;
    window.clearTimeout(timer.timeoutId);
    timers.set(id, {
      ...timer,
      timeoutId: undefined,
      remaining: Math.max(0, timer.remaining - (Date.now() - timer.startedAt)),
    });
  };

  const resumeDismissTimer = (id: string) => {
    const timer = timers.get(id);
    if (!timer || timer.timeoutId || timer.remaining <= 0) return;
    startDismissTimer(id, timer.remaining);
  };

  // ── _remove ───────────────────────────────────────────────────────────────
  _remove = (id: string) => {
    // 1. Marcar como invisible → dispara animación de salida
    setItems((current) =>
      current.map((item) =>
        item.id === id ? { ...item, visible: false } : item
      )
    );

    const timer = timers.get(id);
    if (timer?.timeoutId) window.clearTimeout(timer.timeoutId);
    if (timer?.removeId) window.clearTimeout(timer.removeId);

    // 2. Eliminar del DOM tras la duración de la animación
    const removeId = window.setTimeout(() => {
      setItems((current) => current.filter((item) => item.id !== id));
      clearTimer(id);
    }, EXIT_ANIMATION_MS);

    timers.set(id, {
      startedAt: timer?.startedAt ?? Date.now(),
      remaining: 0,
      removeId,
    });
  };

  // ── _add ──────────────────────────────────────────────────────────────────
  _add = (t: ToastItem) => {
    // 1. Insertar con visible=false (estado inicial de la animación)
    setItems((current) => [{ ...t }, ...current]);

    // 2. Doble rAF: garantiza que SolidJS haya flusheado el DOM antes de
    //    aplicar las clases de "visible", de lo contrario la transición
    //    CSS no detecta el cambio y el elemento aparece sin animación.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setItems((current) =>
          current.map((item) =>
            item.id === t.id ? { ...item, visible: true } : item
          )
        );
      });
    });

    if (t.ttl > 0) startDismissTimer(t.id, t.ttl);
  };

  // ── Hint mechanic (sin cambios) ───────────────────────────────────────────
  let hintEl: HTMLDivElement | null = null;
  let hintHideTimer: number | undefined;
  let showDelayTimer: number | undefined;
  let touchTimer: number | undefined;
  const SHOW_DELAY = 200;
  const HINT_TTL = 5000;
  const LONG_TOUCH_MS = 600;

  function sanitizeHtml(s: string) {
    return s.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, "");
  }

  function showHintFor(
    target: Element,
    html: string | null,
    text: string | null
  ) {
    if (!hintEl) return;
    window.clearTimeout(hintHideTimer);
    if (html) hintEl.innerHTML = sanitizeHtml(html);
    else hintEl.textContent = text ?? "";
    hintEl.style.maxWidth = "320px";
    hintEl.style.position = "absolute";
    hintEl.style.whiteSpace = "normal";
    const rect = target.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const hintW = Math.min(120, viewportW - 16);
    hintEl.style.width = `${hintW}px`;
    const centerX = rect.left + rect.width / 2 + window.scrollX;
    let top = rect.bottom + 8 + window.scrollY;
    if (top + hintEl.offsetHeight > window.scrollY + viewportH - 8)
      top = rect.top - 8 - hintEl.offsetHeight + window.scrollY;
    top = Math.max(
      8 + window.scrollY,
      Math.min(top, window.scrollY + viewportH - 8 - hintEl.offsetHeight)
    );
    let left = centerX;
    left = Math.max(
      window.scrollX + 8 + hintW / 2,
      Math.min(left, window.scrollX + viewportW - 8 - hintW / 2)
    );
    hintEl.style.left = `${left}px`;
    hintEl.style.top = `${top}px`;
    hintEl.style.transform = `translateX(-50%)`;
    hintEl.classList.add("nimble-hint-visible");
    hintHideTimer = window.setTimeout(() => hideHint(), HINT_TTL);
  }

  function hideHint() {
    if (!hintEl) return;
    hintEl.classList.remove("nimble-hint-visible");
    window.clearTimeout(hintHideTimer);
  }

  function attachDelegatedHandlers() {
    const doc = document;

    function onPointerOver(e: PointerEvent) {
      const el = (e.target as Element).closest?.(
        "[title],[data-hint]"
      ) as Element | null;
      if (!el) return;
      const title = el.getAttribute("title");
      if (title) {
        el.setAttribute("data-nimble-title", title);
        el.removeAttribute("title");
      }
      window.clearTimeout(showDelayTimer);
      showDelayTimer = window.setTimeout(() => {
        const html = el.getAttribute("data-hint");
        const text =
          el.getAttribute("data-nimble-title") ?? el.getAttribute("title");
        showHintFor(el, html ?? null, text ?? null);
      }, SHOW_DELAY);
    }

    function onPointerOut(e: PointerEvent) {
      const el = (e.target as Element).closest?.(
        "[data-nimble-title],[data-hint]"
      ) as Element | null;
      if (!el) return;
      window.clearTimeout(showDelayTimer);
      const stored = el.getAttribute("data-nimble-title");
      if (stored) {
        el.setAttribute("title", stored);
        el.removeAttribute("data-nimble-title");
      }
      window.clearTimeout(hintHideTimer);
      hintHideTimer = window.setTimeout(() => hideHint(), 180);
    }

    function onTouchStart(e: TouchEvent) {
      const el = (e.target as Element).closest?.(
        "[title],[data-hint]"
      ) as Element | null;
      if (!el) return;
      touchTimer = window.setTimeout(() => {
        const html = el.getAttribute("data-hint");
        const text =
          el.getAttribute("title") ?? el.getAttribute("data-nimble-title");
        showHintFor(el, html ?? null, text ?? null);
      }, LONG_TOUCH_MS);
    }

    function onTouchEnd() {
      window.clearTimeout(touchTimer);
    }

    doc.addEventListener("pointerover", onPointerOver);
    doc.addEventListener("pointerout", onPointerOut);
    doc.addEventListener("touchstart", onTouchStart, { passive: true });
    doc.addEventListener("touchend", onTouchEnd);

    onCleanup(() => {
      doc.removeEventListener("pointerover", onPointerOver);
      doc.removeEventListener("pointerout", onPointerOut);
      doc.removeEventListener("touchstart", onTouchStart);
      doc.removeEventListener("touchend", onTouchEnd);
    });
  }

  onMount(() => {
    hintEl = document.createElement("div");
    hintEl.className = "nimble-hint";
    hintEl.addEventListener("pointerenter", () =>
      window.clearTimeout(hintHideTimer)
    );
    hintEl.addEventListener("pointerleave", () => {
      hintHideTimer = window.setTimeout(() => hideHint(), 300);
    });
    document.body.appendChild(hintEl);
    attachDelegatedHandlers();
  });

  onCleanup(() => {
    window.clearTimeout(hintHideTimer);
    window.clearTimeout(showDelayTimer);
    window.clearTimeout(touchTimer);
    timers.forEach((_, id) => clearTimer(id));
    const el = document.querySelector(".nimble-hint");
    if (el) el.remove();
  });

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div
      class={`pointer-events-none fixed z-[99999] flex w-full max-w-sm flex-col gap-2 ${containerPositionClass[position]}`}
    >
      <For each={items()}>
        {(t) => {
          const styles = kindStyles[t.kind];
          return (
            <div
              role="status"
              aria-live="polite"
              onPointerEnter={() => pauseDismissTimer(t.id)}
              onPointerLeave={() => resumeDismissTimer(t.id)}
              class={`pointer-events-auto relative w-full rounded-lg border border-white/20 shadow-lg transition-all duration-200 ease-out ${styles.container} ${
                t.visible
                  ? "translate-y-0 scale-100 opacity-100"
                  : hiddenClass[position]
              }`}
            >
              <div class="flex items-center gap-2 px-3 py-2">
                <div
                  class={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${styles.iconBg}`}
                >
                  {styles.icon()}
                </div>

                <div class="min-w-0 flex-1 text-white">
                  {typeof t.content === "string" ? (
                    <span class="text-sm font-medium">{t.content}</span>
                  ) : (
                    t.content
                  )}
                </div>

                <button
                  type="button"
                  aria-label="Cerrar"
                  onClick={() => _remove(t.id)}
                  class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white/70 transition hover:bg-white/20 hover:text-white focus:outline-none focus:ring-2 focus:ring-white/50"
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );
}