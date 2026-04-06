import TopNav from './TopNav';
import LeftMenu from './LeftMenu';
import { JSXElement, Show, createEffect, onCleanup } from 'solid-js';
import { store } from '../app';
import { useLocation, useNavigate } from '@solidjs/router';

const USER_ACTIVITY_EVENTS: Array<keyof WindowEventMap> = ['click', 'keydown', 'mousemove', 'touchstart', 'scroll'];
const SESSION_REFRESH_THROTTLE_MS = 60_000;
const SERVER_HEARTBEAT_MS = 15_000;

// Key usada para guardar la URL de destino antes de redirigir al login.
// Se guarda en sessionStorage (no en el store) porque es temporal y solo
// necesita sobrevivir la navegación a /login, no entre pestañas.
const BACK_URL_KEY = '__nimble_back_url__';

export function saveBackUrl(path: string) {
  // No guardar rutas de auth como backUrl — no tiene sentido volver al login
  if (path === '/' || path === '/login') return;
  sessionStorage.setItem(BACK_URL_KEY, path);
}

export function consumeBackUrl(): string | null {
  const url = sessionStorage.getItem(BACK_URL_KEY);
  if (url) sessionStorage.removeItem(BACK_URL_KEY);
  return url;
}

export default function Layout(props: { children: JSXElement }) {
  const isMenuOpen = store.watchSession('isMenuOpen');
  const globalSearchValue = store.watchValue('globalSearchValue', '');
  const user = store.watchSession('user');

  const isLoggedIn = () => Boolean(user());
  const location = useLocation();
  const navigate = useNavigate();

  const isAuthRoute = () => location.pathname === '/' || location.pathname === '/login';
  const isAdminRoute = () => location.pathname.startsWith('/admin');
  const defaultLoggedRoute = () => (user()?.admin ? '/admin' : '/preferences');

  // ── Guardia de rutas ────────────────────────────────────────────────────
  createEffect(() => {
    const currentPath = location.pathname;
    const isAdmin = Boolean(user()?.admin);

    if (isLoggedIn() && isAuthRoute()) {
      // Acaba de hacer login: ir a la URL guardada o a la ruta por defecto
      const backUrl = consumeBackUrl();
      navigate(backUrl ?? defaultLoggedRoute(), { replace: true });
      return;
    }

    if (!isLoggedIn() && !isAuthRoute()) {
      // Guardar la URL a la que quería ir antes de redirigir al login
      saveBackUrl(currentPath);
      navigate('/login', { replace: true });
      return;
    }

    if (isAdminRoute() && !isAdmin) {
      navigate('/preferences', { replace: true });
    }
  });

  // ── Actividad de usuario: refresh de sesión y heartbeat ─────────────────
  createEffect(() => {
    if (!isLoggedIn()) return;

    let lastRefreshAt = 0;
    let checkingServer = false;

    const refreshSession = () => {
      const now = Date.now();
      if (now - lastRefreshAt < SESSION_REFRESH_THROTTLE_MS) return;
      lastRefreshAt = now;
      // refreshUserSession ya es síncrono
      store.refreshUserSession();
    };

    const handleActivity = () => refreshSession();

    const handleOffline = () => {
      // Sin conexión → cerrar sesión
      store.logout();
    };

    // ── POR QUÉ SE ELIMINÓ handlePageExit ───────────────────────────────
    //
    // ANTES había un listener en 'beforeunload' y 'pagehide' que llamaba
    // store.clearAllSession(). Esto borraba localStorage en CADA F5,
    // explicando la redirección al login en cada recarga.
    //
    // La sesión en localStorage NO debe borrarse al cerrar/recargar la página
    // — eso es exactamente su función: persistir entre recargas.
    // Solo debe borrarse en logout() explícito.
    //
    // Si en el futuro necesitas detectar cierre real de pestaña (no F5),
    // la única forma confiable es con la Page Visibility API:
    //
    //   const handleVisibilityChange = () => {
    //     if (document.visibilityState === 'hidden') {
    //       // Aquí podrías enviar un beacon al servidor, pero NO borrar sesión
    //     }
    //   };
    //   document.addEventListener('visibilitychange', handleVisibilityChange);

    const checkServerHealth = async () => {
      if (checkingServer || !isLoggedIn()) return;
      checkingServer = true;
      try {
        await fetch('/favicon.png', { method: 'HEAD', cache: 'no-store' });
      } catch {
        console.error('Server heartbeat failed, logging out user');
        store.logout();
      } finally {
        checkingServer = false;
      }
    };

    USER_ACTIVITY_EVENTS.forEach((name) =>
      window.addEventListener(name, handleActivity, { passive: true })
    );
    window.addEventListener('offline', handleOffline);

    const heartbeat = window.setInterval(() => {
      checkServerHealth().catch((e) => console.error('Heartbeat error', e));
    }, SERVER_HEARTBEAT_MS);

    // Refresh inmediato al montar
    handleActivity();

    onCleanup(() => {
      USER_ACTIVITY_EVENTS.forEach((name) =>
        window.removeEventListener(name, handleActivity)
      );
      window.removeEventListener('offline', handleOffline);
      window.clearInterval(heartbeat);
    });
  });

  return (
    <div class="min-h-screen bg-gray-50 flex flex-col">
      <TopNav />

      <div class="flex flex-1">
        <div
          class={`transition-all duration-300 ease-in-out ${
            isLoggedIn() && !isAuthRoute()
              ? isMenuOpen()
                ? 'w-64'
                : 'w-0 md:w-12'
              : 'w-0'
          }`}
        >
          <Show when={isLoggedIn() && !isAuthRoute()}>
            <LeftMenu />
          </Show>
        </div>

        <main class="flex-1 transition-all duration-300 ease-in-out overflow-auto h-[calc(100vh-48px)]">
          <div class="min-h-full">
            <div class={globalSearchValue() ? 'hidden' : ''}>{props.children}</div>
            <Show when={globalSearchValue()}>
              <div class="p-16 flex w-full items-center justify-center">
                TODO: Implementar búsqueda general: {globalSearchValue()}
              </div>
            </Show>
          </div>
        </main>
      </div>
    </div>
  );
}