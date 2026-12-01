export interface GalleryImage { id: string; title: string; artist: string; key: string; lease: string; url: string; width: number; height: number; readyAt?: number; }
export interface GalleryCandidate { id: string; author?: string; unavailable?: boolean; }
export interface GalleryList { ids: string[]; source: string; candidates?: GalleryCandidate[]; recent?: string[]; cached?: string[]; pending?: string[]; }
export interface GalleryBackend {
  list(taskId: string, refresh: boolean): Promise<GalleryList>;
  image(id: string, regular: boolean, taskId: string, cachedOnly?: boolean): Promise<GalleryImage>;
  discover?(taskId: string): Promise<GalleryList>;
  replenish?(taskId: string): Promise<void>;
  recordShown?(ids: string[]): Promise<void>;
  cancel(taskId: string): void;
  release(image: GalleryImage): void;
}
/** One bag per session, consumed only by explicit batches, never by React render. */
export class ShuffleBag {
  private ids: string[] = [];
  private remaining: string[] = [];
  private previous = new Set<string>();
  private recent: string[] = [];
  private authors = new Map<string, string>();
  constructor(private random = Math.random) {}
  private shuffle(ids: string[]) {
    const result = [...ids];
    for (let i = result.length - 1; i > 0; i--) { const j = Math.floor(this.random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]; }
    return result;
  }
  metadata(candidates: GalleryCandidate[]) { this.authors = new Map(candidates.filter(c => c.author).map(c => [c.id, c.author!])); }
  history(ids: string[]) { this.recent = [...new Set(ids)].slice(0, 60); }
  record(ids: string[]) { this.history([...ids, ...this.recent]); }
  update(ids: string[]) {
    const next = [...new Set(ids)];
    const valid = new Set(next), old = new Set(this.ids);
    this.remaining = this.shuffle([...this.remaining.filter(id => valid.has(id)), ...next.filter(id => !old.has(id))]);
    this.ids = next;
  }
  next(count: number, preferred?: ReadonlySet<string>, pending?: ReadonlySet<string>) {
    if (!this.remaining.length) {
      const shuffled = this.shuffle(this.ids);
      this.remaining = [...shuffled.filter(id => !this.previous.has(id)), ...shuffled.filter(id => this.previous.has(id))];
    }
    const batch = this.take(count, preferred, false, pending);
    this.previous = new Set(batch); return batch;
  }
  /** Failed cache hints may consume other cached candidates, without starting a new round. */
  nextCached(cached: ReadonlySet<string>) { return this.take(1, cached, true)[0]; }
  private take(count: number, preferred?: ReadonlySet<string>, onlyPreferred = false, pending?: ReadonlySet<string>) {
    const batch: string[] = [], authors = new Set<string>();
    while (batch.length < Math.max(0, count) && this.remaining.length) {
      const available = this.remaining.filter(id => !onlyPreferred || preferred?.has(id));
      if (!available.length) break;
      // Unseen/least recently shown first; within that group prefer a different known author.
      const rank = (id: string) => (pending && !pending.has(id) ? 122 : 0) + (preferred && !preferred.has(id) ? 61 : 0) + (this.recent.includes(id) ? 60 - this.recent.indexOf(id) : 0);
      const best = Math.min(...available.map(rank));
      const eligible = (id: string) => (!onlyPreferred || preferred?.has(id)) && rank(id) === best;
      let index = this.remaining.findIndex(id => eligible(id) && (!this.authors.get(id) || !authors.has(this.authors.get(id)!)));
      if (index < 0) index = this.remaining.findIndex(eligible);
      const [id] = this.remaining.splice(index, 1); batch.push(id);
      const author = this.authors.get(id); if (author) authors.add(author);
    }
    return batch;
  }
  all() { return [...this.ids]; }
  initialize(ids: string[]) { this.ids = [...new Set(ids)]; this.remaining = []; }
}
export interface GallerySlot { id: string; image?: GalleryImage; failed?: boolean; }
export interface GallerySnapshot { items: GallerySlot[]; loading: boolean; message: string; }
export class GalleryController {
  private state: GallerySnapshot = { items: [], loading: true, message: '' };
  private listeners = new Set<() => void>();
  private bag: ShuffleBag;
  private tasks = new Set<string>();
  private backgroundTasks = new Set<string>();
  private curated: string[] = [];
  private candidates: GalleryCandidate[] = [];
  private startupOnlyCached = false;
  private historyWrite = Promise.resolve();
  private discoveryDone = Promise.resolve();
  private displayedLeases = new Set<string>();
  private firstDisplayed = false;
  private replenished = false;
  private refillTask?: string;
  private retired = new Map<string, GalleryImage>();
  private generation = 0;
  private started = false;
  private ready = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private backend: GalleryBackend, random = Math.random) { this.bag = new ShuffleBag(random); }
  snapshot = () => this.state;
  subscribe = (callback: () => void) => { this.listeners.add(callback); return () => { this.listeners.delete(callback); }; };
  private publish(state: GallerySnapshot) { this.state = state; this.listeners.forEach(callback => callback()); }
  private async list(refresh: boolean) {
    const task = crypto.randomUUID(); this.backgroundTasks.add(task);
    try { return await this.backend.list(task, refresh); } finally { this.backgroundTasks.delete(task); }
  }
  private updatePool() {
    this.startupOnlyCached = false;
    this.bag.metadata(this.candidates);
    this.bag.update([...this.curated, ...this.candidates.filter(c => !c.unavailable).map(c => c.id)]);
  }
  async start() {
    if (this.started) return;
    this.started = true;
    try {
      const local = await this.list(false);
      if (this.stopped) return;
      this.curated = local.ids; this.candidates = local.candidates ?? [];
      this.bag.history(local.recent ?? []); this.bag.metadata(this.candidates);
      const pool = [...this.curated, ...this.candidates.filter(c => !c.unavailable).map(c => c.id)];
      this.startupOnlyCached = (local.cached ?? []).some(id => !pool.includes(id));
      this.bag.initialize([...pool, ...(local.cached ?? [])]); this.ready = true; void this.batch(new Set(local.cached ?? []), new Set(local.pending ?? []));
      // Local images can start before the remote list request settles.
      void this.list(true).then(remote => { if (!this.stopped) { this.curated = [...new Set([...this.curated, ...remote.ids])]; this.updatePool(); } }).catch(() => {});
      if (this.backend.discover) {
        const task = crypto.randomUUID(); this.backgroundTasks.add(task);
        this.discoveryDone = this.backend.discover(task).then(found => {
          if (!this.stopped) { this.candidates = found.candidates ?? found.ids.map(id => ({ id })); this.updatePool(); }
        }).catch(() => {}).finally(() => this.backgroundTasks.delete(task));
      }
    } catch { if (!this.stopped) { this.started = false; this.publish({ items: [], loading: false, message: '画廊暂不可用，请稍后换一批。' }); } }
  }
  next = () => {
    if (this.stopped) return;
    if (!this.ready) { void this.start(); return; }
    clearTimeout(this.timer);
    if (this.startupOnlyCached) this.updatePool();
    this.cancelRefill();
    // A manual batch takes foreground priority for the remainder of this session.
    this.replenished = true;
    // Coalesce rapid clicks without adding another network queue.
    this.timer = setTimeout(() => { void this.batch(); }, 180);
  };
  private async load(id: string, cachedOnly = false) {
    const task = crypto.randomUUID(); this.tasks.add(task);
    try { return await this.backend.image(id, false, task, cachedOnly); } finally { this.tasks.delete(task); }
  }
  private batch(cached?: ReadonlySet<string>, pendingPool?: ReadonlySet<string>) {
    if (this.stopped) return;
    const generation = ++this.generation;
    for (const task of this.tasks) this.backend.cancel(task);
    this.tasks.clear();
    const ids = this.bag.next(3, cached, pendingPool);
    this.publish({ ...this.state, loading: true, message: '' });
    const items: GallerySlot[] = ids.map(id => ({ id }));
    let pending = ids.length, published = false;
    const current = () => !this.stopped && generation === this.generation;
    const publish = () => {
      if (!published && items.some(item => item.image)) {
        for (const item of this.state.items) if (item.image) this.retired.set(item.image.lease, item.image);
        published = true;
      }
      if (published || !pending) {
        if (!published && this.state.items.some(item => item.image)) {
          this.publish({ ...this.state, loading: false, message: '本批暂不可用，已保留当前图片。' });
        } else {
          this.publish({ items: [...items], loading: pending > 0, message: published ? '' : '画廊暂不可用，可稍后换一批。' });
        }
      }
    };
    if (!pending) publish();
    ids.forEach((initial, index) => { void (async () => {
      let id = initial;
      try {
        let image: GalleryImage | undefined;
        if (cached?.has(id)) {
          // The list contains cheap disk hints. Verify only selected files; a bad hint
          // tries another cached thumbnail before allowing any download for this slot.
          while (current()) {
            try { image = await this.load(id, true); break; } catch { /* Try remaining local candidates. */ }
            if (!current()) return;
            const replacement = this.bag.nextCached(cached);
            if (!replacement) break;
            id = replacement;
          }
        }
        if (!image && current()) image = await this.load(id);
        if (!image) return;
        if (!current()) { this.backend.release(image); return; }
        items[index] = { id, image };
      } catch { items[index] = { id, failed: true }; }
      finally { if (current()) { pending--; publish(); this.maybeReplenish(); } }
    })(); });
  }
  /** Only a load event for a currently visible lease can consume a pending work. */
  displayed(image: GalleryImage) {
    if (this.stopped || this.displayedLeases.has(image.lease) || !this.state.items.some(item => item.image?.lease === image.lease)) return;
    this.displayedLeases.add(image.lease); this.firstDisplayed = true;
    this.bag.record([image.id]);
    if (this.backend.recordShown) this.historyWrite = this.historyWrite.then(() => this.backend.recordShown!([image.id])).catch(() => {});
    this.maybeReplenish();
  }
  private maybeReplenish() {
    if (this.stopped || this.replenished || !this.firstDisplayed || this.state.loading || !this.backend.replenish) return;
    this.replenished = true;
    void this.discoveryDone.then(async () => {
      await this.historyWrite;
      if (this.stopped || this.generation !== 1) return;
      const task = this.refillTask = crypto.randomUUID(); this.backgroundTasks.add(task);
      try { await this.backend.replenish!(task); } catch { /* Best effort; native state gates retries. */ }
      finally { this.backgroundTasks.delete(task); if (this.refillTask === task) this.refillTask = undefined; }
    });
  }
  private cancelRefill() { if (this.refillTask) this.backend.cancel(this.refillTask); }
  /** Called after DOM commit: old pixels stay pinned throughout React's transition. */
  commit(visible: GallerySlot[]) {
    const leases = new Set(visible.flatMap(item => item.image ? [item.image.lease] : []));
    for (const [lease, image] of this.retired) if (!leases.has(lease)) { this.retired.delete(lease); this.backend.release(image); }
    for (const lease of this.displayedLeases) if (!leases.has(lease)) this.displayedLeases.delete(lease);
  }
  stop() {
    if (this.stopped) return this.historyWrite;
    this.stopped = true; this.generation++; clearTimeout(this.timer);
    for (const task of this.tasks) this.backend.cancel(task); this.tasks.clear();
    for (const task of this.backgroundTasks) this.backend.cancel(task); this.backgroundTasks.clear();
    for (const item of this.state.items) if (item.image) this.backend.release(item.image);
    for (const image of this.retired.values()) this.backend.release(image); this.retired.clear();
    return this.historyWrite;
  }
}
/** Preview cancellation owns the lease even if native completion races with closing. */
export class PreviewRequest {
  private version = 0;
  private task?: string;
  private image?: GalleryImage;
  constructor(private backend: GalleryBackend) {}
  async load(id: string, complete: (image?: GalleryImage) => void) {
    this.close(); const version = this.version, task = this.task = crypto.randomUUID();
    try {
      const image = await this.backend.image(id, true, task);
      if (version !== this.version) { this.backend.release(image); return; }
      this.image = image; complete(image);
    } catch { if (version === this.version) complete(); } finally { if (version === this.version) this.task = undefined; }
  }
  close() { this.version++; if (this.task) this.backend.cancel(this.task); this.task = undefined; if (this.image) this.backend.release(this.image); this.image = undefined; }
}
