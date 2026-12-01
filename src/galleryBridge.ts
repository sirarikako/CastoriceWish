import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { GalleryController, type GalleryBackend, type GalleryImage } from './core/pixivGallery';
import { trace } from './diagnostics';

export const galleryBackend: GalleryBackend = {
  async discover(taskId) { return invoke('gallery_discover', { taskId }); },
  async replenish(taskId) { return invoke('gallery_replenish', { taskId }); },
  async list(taskId, refresh) { return invoke('gallery_list', { taskId, refresh }); },
  async recordShown(ids) { return invoke('gallery_record_shown', { ids }); },
  async image(id, regular, taskId, cachedOnly = false) {
    const started = performance.now();
    try {
      const image = await invoke<Omit<GalleryImage, 'url' | 'readyAt'>>('gallery_image', { id, regular, taskId, cachedOnly });
      const readyAt = performance.now();
      trace('gallery.ready', { ms: readyAt - started, code: regular ? 1 : 0, present: 1 });
      return { ...image, url: convertFileSrc(image.key, 'cw-gallery'), readyAt };
    } catch (error) {
      trace('gallery.ready', { ms: performance.now() - started, code: regular ? 1 : 0, present: 0 });
      throw error;
    }
  },
  cancel(taskId) { void invoke('gallery_cancel', { taskId }).catch(() => {}); },
  release(image) { void invoke('gallery_release', { lease: image.lease }).catch(() => {}); },
};
export const gallery = new GalleryController(galleryBackend);
