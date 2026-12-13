export function isTauriEnv(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function apiUrl(path: string): string {
  if (isTauriEnv() && window.location.port !== '5173') {
    return `http://127.0.0.1:4317${path}`;
  }
  return path;
}
