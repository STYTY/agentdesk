/**
 * Where the engine lives, per runtime.
 *
 * - Browser dev / preview: same origin, Vite proxies `/api` → 127.0.0.1:8021.
 * - Packaged desktop: the webview is served from `tauri.localhost` with the
 *   assets embedded, so there is no proxy and relative `/api` would 404.
 *   Point at the engine's loopback address instead (its CORS is permissive).
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const API_BASE = isTauri() ? 'http://127.0.0.1:8021' : '';

/** Absolute URL for an `/api/...` path. */
export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}
