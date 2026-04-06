const GOOGLE_IDENTITY_SCRIPT_ID = 'google-identity-services';
const GOOGLE_IDENTITY_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';
const GOOGLE_OAUTH_SCOPES = 'openid email profile';

type GoogleTokenClientConfig = {
  client_id: string;
  scope: string;
  callback: (response: { access_token?: string; error?: string; error_description?: string }) => void;
  error_callback?: (error: { type: string }) => void;
};

type GoogleTokenClient = {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
};

type GoogleAccountsWindow = Window & {
  google?: {
    accounts?: {
      oauth2?: {
        initTokenClient: (config: GoogleTokenClientConfig) => GoogleTokenClient;
      };
    };
  };
};

export type GoogleProfile = {
  sub: string;
  email: string;
  email_verified?: boolean;
  given_name?: string;
  family_name?: string;
  name?: string;
  picture?: string;
};

function getGoogleClientId(): string {
  return String(import.meta.env.VITE_GOOGLE_CLIENT_ID ?? '').trim();
}

export function isGoogleAuthConfigured(): boolean {
  return getGoogleClientId().length > 0;
}

function getGoogleWindow(): GoogleAccountsWindow {
  return window as GoogleAccountsWindow;
}

export async function loadGoogleIdentityScript(): Promise<void> {
  if (typeof window === 'undefined') {
    throw new Error('Google Sign-In solo está disponible en el navegador.');
  }

  const googleWindow = getGoogleWindow();
  if (googleWindow.google?.accounts?.oauth2) return;

  const existing = document.getElementById(GOOGLE_IDENTITY_SCRIPT_ID) as HTMLScriptElement | null;
  if (existing) {
    await new Promise<void>((resolve, reject) => {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('No se pudo cargar Google Identity Services.')), { once: true });
    });
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.id = GOOGLE_IDENTITY_SCRIPT_ID;
    script.src = GOOGLE_IDENTITY_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('No se pudo cargar Google Identity Services.'));
    document.head.appendChild(script);
  });
}

export async function requestGoogleAccessToken(): Promise<string> {
  const clientId = getGoogleClientId();
  if (!clientId) {
    throw new Error('Falta configurar VITE_GOOGLE_CLIENT_ID para habilitar Google Sign-In.');
  }

  await loadGoogleIdentityScript();

  const googleOauth = getGoogleWindow().google?.accounts?.oauth2;
  if (!googleOauth?.initTokenClient) {
    throw new Error('Google Identity Services no quedó disponible después de cargar el script.');
  }

  return await new Promise<string>((resolve, reject) => {
    const tokenClient = googleOauth.initTokenClient({
      client_id: clientId,
      scope: GOOGLE_OAUTH_SCOPES,
      callback: ({ access_token, error, error_description }) => {
        if (error) {
          reject(new Error(error_description || error));
          return;
        }

        if (!access_token) {
          reject(new Error('Google no devolvió un access token.'));
          return;
        }

        resolve(access_token);
      },
      error_callback: ({ type }) => {
        reject(new Error(type === 'popup_closed' ? 'Cerraste la ventana emergente de Google antes de completar el acceso.' : `Google Sign-In falló: ${type}`));
      },
    });

    tokenClient.requestAccessToken({ prompt: 'select_account' });
  });
}

export async function fetchGoogleProfile(accessToken: string): Promise<GoogleProfile> {
  const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error('No se pudo obtener el perfil del usuario desde Google.');
  }

  return await response.json() as GoogleProfile;
}
