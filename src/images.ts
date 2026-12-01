import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { ImageCache, type ImageSnapshot, type LoadedImage } from './imageCache';
import { trace } from './diagnostics';

export const decodeMetrics = { count: 0, totalMs: 0, maxMs: 0 };
async function decode(url: string, encodedBytes = 0, revoke = false): Promise<LoadedImage> {
  const image = new Image();
  const start = performance.now();
  trace('image.decode.start', { bytes: encodedBytes });
  image.src = url;
  try { await image.decode(); }
  catch (error) { trace('image.decode.failed', { ms: performance.now() - start }); if (revoke) URL.revokeObjectURL(url); image.src = ''; throw error; }
  const elapsed = performance.now() - start;
  trace('image.decode.done', { ms: elapsed, width: image.naturalWidth, height: image.naturalHeight });
  decodeMetrics.count++; decodeMetrics.totalMs += elapsed; decodeMetrics.maxMs = Math.max(decodeMetrics.maxMs, elapsed);
  return {
    // Two RGBA surfaces conservatively allow for decoded pixels and renderer storage.
    url, bytes: encodedBytes + image.naturalWidth * image.naturalHeight * 8,
    // Retain the decoded image so remounted <img>s can reuse WebView's image resource.
    dispose() { image.src = ''; if (revoke) URL.revokeObjectURL(url); },
  };
}

export async function loadImage(source: string): Promise<LoadedImage> {
  if (source.startsWith('https://') || source.startsWith('cw-item:')) {
    const url = await window.desktop!.cachedImage(source);
    try { return await decode(url); }
    catch {
      // One repair attempt for damaged pixel data; native writes stay atomic.
      return decode(`${await window.desktop!.cachedImage(source, true)}?retry=${Date.now()}`);
    }
  }
  const started = performance.now();
  const [prefix, payload] = source.split(',');
  const bytes = Uint8Array.from(atob(payload), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: prefix.slice(5, prefix.indexOf(';')) }));
  trace('image.blob', { ms: performance.now() - started, bytes: bytes.length });
  return decode(url, bytes.length, true);
}

export const imageCache = new ImageCache(loadImage);
const noopSubscribe = () => () => {};
export function useImage(source: string): ImageSnapshot {
  const managed = source.startsWith('data:') && source.includes(';base64,') || (source.startsWith('https://') || source.startsWith('cw-item:')) && Boolean(window.desktop);
  const subscribe = useCallback((listener: () => void) => imageCache.subscribe(source, listener), [source]);
  const snapshot = useCallback(() => imageCache.snapshot(source), [source]);
  const cached = useSyncExternalStore(managed ? subscribe : noopSubscribe, snapshot, snapshot);
  const direct = useMemo<ImageSnapshot>(() => ({ url: source, status: 'ready' }), [source]);
  // Bundled icons and generated SVG placeholders use their original resource path.
  return managed ? cached : direct;
}
export function useImageUrl(source: string): string { return useImage(source).url; }
