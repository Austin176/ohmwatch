const DEFAULT_BRIDGE_BASE = 'http://127.0.0.1:4317';

let bridgeBaseUrl = DEFAULT_BRIDGE_BASE;
let sessionToken = '';
let fetchHooked = false;

export function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function isLocalApiTarget(input: RequestInfo | URL): boolean {
  if (typeof window === 'undefined') return false;
  const rawUrl =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const resolved = new URL(rawUrl, window.location.origin);
    if (!resolved.pathname.startsWith('/api/')) return false;
    if (resolved.origin === window.location.origin) return true;
    return isTauriEnv() && resolved.origin === new URL(bridgeBaseUrl).origin;
  } catch {
    return false;
  }
}

function installFetchAuthHook(): void {
  if (fetchHooked || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  fetchHooked = true;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!sessionToken || !isLocalApiTarget(input)) {
      return nativeFetch(input, init);
    }
    const headers = new Headers(
      init?.headers ?? (typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined),
    );
    if (!headers.has('X-OhmWatch-Token')) {
      headers.set('X-OhmWatch-Token', sessionToken);
    }
    if (typeof input !== 'string' && !(input instanceof URL)) {
      return nativeFetch(new Request(input, { ...init, headers }));
    }
    return nativeFetch(input, { ...init, headers });
  };
}

export async function initApiSession(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (isTauriEnv() && window.location.port !== '5173') {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const cfg = await invoke<{ baseUrl?: string; token?: string }>('get_bridge_config');
      if (cfg?.baseUrl?.trim()) bridgeBaseUrl = cfg.baseUrl.trim();
      if (cfg?.token?.trim()) sessionToken = cfg.token.trim();
    } catch {
      // Fallback to meta tag if Tauri bridge config command is unavailable.
    }
  }
  if (!sessionToken && typeof document !== 'undefined') {
    sessionToken =
      document.querySelector('meta[name="ohmwatch-session-token"]')?.getAttribute('content')?.trim() || '';
  }
  installFetchAuthHook();
}

export function apiUrl(path: string): string {
  if (isTauriEnv() && window.location.port !== '5173') {
    return `${bridgeBaseUrl}${path}`;
  }
  return path;
}

export async function copyHandoffCredentials(): Promise<void> {
  const port = Number(new URL(apiUrl('/api/handoff/focus'), window.location.href).port);
  if (!sessionToken || !port) throw new Error('Desktop session unavailable');
  await navigator.clipboard.writeText(JSON.stringify({ port, token: sessionToken }));
}

export function apiMediaUrl(path: string): string {
  const base = apiUrl(path);
  if (!sessionToken) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(sessionToken)}`;
}
