export type ImageSnapshot = Readonly<{ url: string; status: 'loading' | 'ready' | 'error' }>;
export interface LoadedImage { url: string; bytes: number; dispose(): void; }
type Entry = { users: number; listeners: Set<() => void>; snapshot: ImageSnapshot; resource?: LoadedImage; running: boolean; retryAt?: number };
const LOADING: ImageSnapshot = Object.freeze({ url: '', status: 'loading' });
const ERROR: ImageSnapshot = Object.freeze({ url: '', status: 'error' });
// Match the native failure cooldown; active failures must not stay stuck for a whole session.
const RETRY_MS = 10 * 60 * 1000;

/** Budget includes encoded bytes, retained source text and estimated RGBA pixels.
 * Active images are pinned; trim all idle resources first if the visible page exceeds budget.
 * Only six decoders/IPC requests run at once; unused queued requests are cancelled.
 */
export class ImageCache {
  private entries = new Map<string, Entry>();
  private running = 0;
  private scheduled = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryTimerAt = 0;
  readonly metrics = { hits: 0, loads: 0, failures: 0, evictions: 0 };

  constructor(private load: (source: string) => Promise<LoadedImage>, readonly budget = 64 * 1024 * 1024, private maxEntries = 256) {}

  snapshot(source: string): ImageSnapshot { return this.entries.get(source)?.snapshot ?? LOADING; }
  get usage() {
    let bytes = 0;
    let activeBytes = 0;
    for (const [source, entry] of this.entries) {
      const size = (entry.resource?.bytes ?? 0) + source.length * 2 + 1024;
      bytes += size;
      if (entry.users) activeBytes += size;
    }
    return { bytes, activeBytes, entries: this.entries.size, running: this.running };
  }

  subscribe(source: string, listener: () => void): () => void {
    let entry = this.entries.get(source);
    if (!entry) {
      entry = { users: 0, listeners: new Set(), snapshot: LOADING, running: false };
      this.entries.set(source, entry);
    } else {
      if (entry.snapshot.status === 'ready') this.metrics.hits++;
      this.touch(source, entry);
    }
    entry.users++;
    entry.listeners.add(listener);
    this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.users--;
      entry.listeners.delete(listener);
      if (!entry.users && (entry.snapshot.status === 'error' || (!entry.running && !entry.resource))) this.remove(source, entry);
      this.trim();
      this.scheduleRetry();
    };
  }

  /** Failed display pixels stay pinned until retry or the last consumer detaches. */
  fail(source: string, url: string) {
    const entry = this.entries.get(source);
    if (!entry || entry.snapshot.url !== url) return;
    entry.snapshot = ERROR;
    entry.retryAt = Date.now() + RETRY_MS;
    this.metrics.failures++;
    for (const listener of entry.listeners) listener();
    if (!entry.users) this.remove(source, entry);
    this.scheduleRetry();
  }

  private touch(source: string, entry: Entry) { this.entries.delete(source); this.entries.set(source, entry); }
  private remove(source: string, entry: Entry) {
    if (entry.users || entry.running) return;
    this.entries.delete(source);
    entry.resource?.dispose();
    this.metrics.evictions++;
  }
  private trim() {
    let { bytes, entries } = this.usage;
    for (const [source, entry] of this.entries) {
      if (bytes <= this.budget && entries <= this.maxEntries) break;
      if (entry.users || entry.running) continue;
      bytes -= (entry.resource?.bytes ?? 0) + source.length * 2 + 1024;
      entries--;
      this.remove(source, entry);
    }
  }
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.pump(); });
  }
  private pump() {
    for (const [source, entry] of this.entries) {
      if (this.running >= 6) break;
      if (entry.users && !entry.running && entry.snapshot.status === 'error' && entry.retryAt !== undefined && entry.retryAt <= Date.now()) {
        entry.resource?.dispose(); entry.resource = undefined;
        entry.snapshot = LOADING; entry.retryAt = undefined;
        for (const listener of entry.listeners) listener();
      }
      if (entry.running || entry.snapshot.status !== 'loading' || !entry.users) continue;
      entry.running = true;
      this.running++;
      this.metrics.loads++;
      void Promise.resolve().then(() => this.load(source)).then(resource => {
        entry.resource = resource;
        entry.snapshot = { url: resource.url, status: 'ready' };
        entry.retryAt = undefined;
      }, () => { entry.snapshot = ERROR; entry.retryAt = Date.now() + RETRY_MS; this.metrics.failures++; }).finally(() => {
        entry.running = false;
        this.running--;
        // No React callbacks survive unsubscription. Completed orphan requests may warm the LRU.
        for (const listener of entry.listeners) listener();
        if (!entry.users && entry.snapshot.status === 'error') this.remove(source, entry);
        this.trim();
        this.schedule();
      });
    }
    this.scheduleRetry();
  }

  /** One timer for visible failures; detaching the last consumer cancels its retry. */
  private scheduleRetry() {
    let next = Infinity;
    if (this.running < 6) for (const entry of this.entries.values()) {
      if (entry.users && !entry.running && entry.snapshot.status === 'error' && entry.retryAt !== undefined) next = Math.min(next, entry.retryAt);
    }
    if (this.retryTimer !== undefined && next === this.retryTimerAt) return;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryTimerAt = next;
    if (!Number.isFinite(next)) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.schedule(); }, Math.max(1, next - Date.now()));
    if (typeof this.retryTimer === 'object') this.retryTimer.unref?.();
  }
}
