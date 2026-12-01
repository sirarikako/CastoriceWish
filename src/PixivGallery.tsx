import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ExternalLink, Maximize, RefreshCw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { PreviewRequest, type GalleryImage } from './core/pixivGallery';
import { gallery, galleryBackend } from './galleryBridge';
import { trace } from './diagnostics';
import dozingCastorice from './assets/castorice-dozing.png?inline';
import './pixiv-gallery.css';

function GalleryPlaceholder({ loading }: { loading: boolean }) {
  return <div className="pixiv-placeholder" data-state={loading ? 'loading' : 'unavailable'} role="status">
    <img className="pixiv-placeholder-character" src={dozingCastorice} width={112} height={100} alt="" aria-hidden="true" draggable={false} decoding="async" />
    <span>{loading ? '正在加载画作' : '画作暂不可用'}</span>
  </div>;
}

function traceDisplay(image: GalleryImage, regular = false) {
  const now = performance.now();
  trace('gallery.display', { ms: now - (image.readyAt ?? now), code: regular ? 1 : 0, width: image.width, height: image.height });
}

function Preview({ thumbnail, close }: { thumbnail: GalleryImage; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pan = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);
  const [image, setImage] = useState<GalleryImage>();
  const [status, setStatus] = useState('正在加载大图…');
  const [zoom, setZoom] = useState<number | null>(null);
  const [canPan, setCanPan] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [linkError, setLinkError] = useState('');
  const endPan = () => {
    const pointerId = pan.current?.pointerId;
    pan.current = null;
    setDragging(false);
    if (pointerId !== undefined && stage.current?.hasPointerCapture(pointerId)) stage.current.releasePointerCapture(pointerId);
  };
  useEffect(() => {
    const stop = () => endPan();
    window.addEventListener('blur', stop);
    return () => window.removeEventListener('blur', stop);
  }, []);
  useLayoutEffect(() => {
    endPan();
    const element = stage.current!;
    if (zoom === null) element.scrollTo(0, 0);
    const measure = () => setCanPan(zoom !== null && !!image && (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const picture = element.querySelector('img');
    if (picture) observer.observe(picture);
    return () => observer.disconnect();
  }, [image, zoom]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current!; element.showModal();
    const request = new PreviewRequest(galleryBackend);
    void request.load(thumbnail.id, result => { setImage(result); if (!result) setStatus('大图暂不可用，请稍后重试或打开原作品。'); });
    return () => { request.close(); element.close(); previous?.focus(); };
  }, [thumbnail.id]);
  const changeZoom = (delta: number) => setZoom(value => Math.max(.25, Math.min(4, Math.round(((value ?? 1) + delta) * 100) / 100)));
  return <dialog ref={dialog} className="pixiv-preview" aria-labelledby="pixiv-preview-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header><div className="pixiv-preview-info"><h2 id="pixiv-preview-title">{image?.title || thumbnail.title || `作品 ${thumbnail.id}`}</h2><p>{image?.artist || thumbnail.artist || '画师信息暂缺'}</p></div><div className="pixiv-preview-actions"><div className="pixiv-preview-toolbar">
      <button onClick={() => setZoom(null)}><Maximize size={15} />适应窗口</button>
      <button aria-label="缩小" disabled={!image} onClick={() => changeZoom(-.25)}><ZoomOut size={16} /></button>
      <span>{zoom === null ? '自适应' : `${Math.round(zoom * 100)}%`}</span>
      <button aria-label="放大" disabled={!image} onClick={() => changeZoom(.25)}><ZoomIn size={16} /></button>
      <button className="pixiv-source" onClick={() => { setLinkError(''); void window.desktop?.openExternal(`https://www.pixiv.net/artworks/${thumbnail.id}`).catch(() => setLinkError('打开失败，请稍后重试。')); }}><ExternalLink size={15} />Pixiv 原作品</button>
    </div><button aria-label="关闭大图预览" onClick={close}><X size={20} /></button></div></header>
    <div ref={stage} className="pixiv-preview-stage" data-pannable={canPan} data-dragging={dragging}
      onPointerMove={event => {
        const current = pan.current;
        if (!current || event.pointerId !== current.pointerId) return;
        event.currentTarget.scrollLeft = current.left + current.x - event.clientX;
        event.currentTarget.scrollTop = current.top + current.y - event.clientY;
      }}
      onPointerUp={event => { if (event.pointerId === pan.current?.pointerId) endPan(); }}
      onPointerCancel={event => { if (event.pointerId === pan.current?.pointerId) endPan(); }}
      onLostPointerCapture={event => { if (event.pointerId === pan.current?.pointerId) endPan(); }}
      onWheel={event => { if (event.ctrlKey && image) { event.preventDefault(); changeZoom(event.deltaY < 0 ? .25 : -.25); } }}>
      {status && <p role="status">{status}</p>}
      {image && <img src={image.url} alt={image.title || `作品 ${image.id}`} decoding="async" draggable={false} className={zoom === null ? 'pixiv-fit' : 'pixiv-zoom'} style={zoom === null ? undefined : { width: image.width * zoom, height: image.height * zoom }}
        onPointerDown={event => {
          if (!canPan || !event.isPrimary || event.button !== 0 || pan.current) return;
          const element = stage.current!;
          event.preventDefault();
          element.setPointerCapture(event.pointerId);
          pan.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
          setDragging(true);
        }}
        onLoad={() => { setStatus(''); traceDisplay(image, true); }} onError={() => { setImage(undefined); setStatus('图片显示失败，请关闭后重试或打开原作品。'); }} />}
    </div>
    {linkError && <p role="status" className="pixiv-link-error">{linkError}</p>}
  </dialog>;
}

export default memo(function PixivGallery() {
  const state = useSyncExternalStore(gallery.subscribe, gallery.snapshot);
  const [preview, setPreview] = useState<GalleryImage>();
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const mountedAt = useRef(performance.now()), firstShown = useRef(false);
  const displayed = (image: GalleryImage) => {
    gallery.displayed(image);
    const now = performance.now();
    traceDisplay(image);
    if (!firstShown.current) { firstShown.current = true; trace('gallery.first', { ms: now - mountedAt.current }); }
  };
  useEffect(() => { void gallery.start(); return window.desktop?.onBeforeClose(async () => { await gallery.stop(); }); }, []);
  useLayoutEffect(() => {
    gallery.commit(state.items);
    const leases = new Set(state.items.flatMap(slot => slot.image ? [slot.image.lease] : []));
    setBroken(current => [...current].some(lease => !leases.has(lease)) ? new Set([...current].filter(lease => leases.has(lease))) : current);
  }, [state.items]);
  return <section className="pixiv-gallery" aria-label="Pixiv 画廊">
    <div className="pixiv-gallery-heading"><div><h2>Pixiv 画廊</h2><p>画中偶遇 · 点击欣赏大图</p></div><button onClick={gallery.next} aria-busy={state.loading}><RefreshCw size={14} className={state.loading ? 'spin' : undefined} />换一批</button></div>
    <div className="pixiv-gallery-grid" aria-busy={state.loading}>
      {state.items.length ? state.items.map(slot => <button className="pixiv-gallery-card" key={slot.id} data-artwork-id={slot.id} disabled={!slot.image || broken.has(slot.image.lease)} aria-label={slot.image ? `查看 ${slot.image.title || slot.id} 的大图` : `作品 ${slot.id} ${slot.failed || !state.loading ? '暂不可用' : '正在加载'}`} onClick={() => slot.image && setPreview(slot.image)}>
        {slot.image && !broken.has(slot.image.lease) ? <><img src={slot.image.url} alt={slot.image.title || `作品 ${slot.id}`} decoding="async" onLoad={() => displayed(slot.image!)} onError={() => setBroken(current => new Set(current).add(slot.image!.lease))} /><span><strong>{slot.image.title || `作品 ${slot.id}`}</strong><small>{slot.image.artist || '画师信息暂缺'}</small></span></> : <GalleryPlaceholder loading={!slot.image && !slot.failed && state.loading} />}
      </button>) : <GalleryPlaceholder loading={state.loading} />}
    </div>
    {!state.loading && state.message && <p className="pixiv-gallery-status" role="status">{state.message}</p>}
    {preview && <Preview key={preview.id} thumbnail={preview} close={() => setPreview(undefined)} />}
  </section>;
});
