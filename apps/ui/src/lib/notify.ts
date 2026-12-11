/**
 * Desktop notifications.
 *
 * The webview keeps running while the window is hidden in the tray, so raising
 * notifications from here is enough — no Rust-side polling needed. In a plain
 * browser every call is a no-op.
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function notifyDesktop(title: string, body: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const mod = await import('@tauri-apps/plugin-notification');
    let granted = await mod.isPermissionGranted();
    if (!granted) {
      const res = await mod.requestPermission();
      granted = res === 'granted';
    }
    if (granted) mod.sendNotification({ title, body });
  } catch {
    /* plugin missing or denied — silently skip */
  }
}
