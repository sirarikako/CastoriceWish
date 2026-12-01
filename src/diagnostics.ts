import { invoke, isTauri } from '@tauri-apps/api/core';

export type DiagnosticEvent = 'intro.loaded' | 'intro.skip' | 'intro.render' | 'appearance.mount' | 'appearance.unmount'
  | 'image.request' | 'image.received' | 'image.commit.start' | 'image.commit.done' | 'image.render'
  | 'image.blob' | 'image.decode.start' | 'image.decode.done' | 'image.decode.failed'
  | 'gallery.ready' | 'gallery.display' | 'gallery.first'
  | 'save.queued' | 'save.ipc.start' | 'save.ipc.done' | 'save.ipc.failed'
  | 'banner.start' | 'banner.done' | 'close.frontend.start' | 'close.frontend.done' | 'close.frontend.failed'
  | 'frontend.ready' | 'frontend.error' | 'frontend.rejection' | 'frontend.longtask' | 'react.error';
export type DiagnosticMetrics = Partial<Record<'ms' | 'bytes' | 'width' | 'height' | 'first' | 'present' | 'code', number>>;

// Never pass error messages, URLs, paths, archive contents or image data to this boundary.
export function trace(event: DiagnosticEvent, metrics: DiagnosticMetrics = {}): void {
  if (typeof window === 'undefined' || !isTauri()) return;
  void invoke('diagnostic_event', { event, metrics }).catch(() => {});
}

export function errorCode(error: unknown): number {
  const message = error instanceof Error ? error.message : '';
  const react = /Minified React error #(\d+)/.exec(message);
  return react ? Number(react[1]) : /Maximum update depth/.test(message) ? 185 : 0;
}

export function installDiagnostics(): void {
  window.addEventListener('error', event => trace('frontend.error', { code: errorCode(event.error) }));
  window.addEventListener('unhandledrejection', event => trace('frontend.rejection', { code: errorCode(event.reason) }));
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.duration >= 250) trace('frontend.longtask', { ms: entry.duration });
    }).observe({ type: 'longtask', buffered: false });
  } catch { /* Optional WebView performance API. */ }
}
