import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { currentHomeBanners, homeItemImage, homeTime, publicName } from './core/homeBanners';
import type { HomeBanner } from './core/homeBanners';
import type { BannerLibrary, GameId, PublicItem } from './core/types';
import { imageCache, useImage } from './images';
import './home-dashboard.css';
import PixivGallery from './PixivGallery';

const FeaturedImage = memo(function FeaturedImage({ game, item }: { game: GameId; item: PublicItem }) {
  const source = homeItemImage(game, item);
  const image = useImage(source);
  const name = publicName(item.names);
  return <figure className={`home-featured home-featured-${item.type}`} aria-label={name}>
    <div className="home-art">{image.url ? <img src={image.url} alt={name} decoding="async" onError={() => imageCache.fail(source, image.url)} /> : <div className="home-placeholder"><ImageOff size={24} /><span>{source && image.status === 'loading' ? '图片加载中' : '暂无图片'}</span></div>}</div>
  </figure>;
});
const BannerTitle = memo(function BannerTitle({ name, game }: { name: string; game: GameId }) {
  const displayName = game === 'starrail' ? name.split(/[•·・]/, 1)[0].trim() || name : name;
  const titleRef = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const title = titleRef.current;
    if (!title) return;
    let disposed = false;
    const fit = () => {
      if (disposed || !title.clientWidth) return;
      // Reset to the responsive maximum before measuring, so widening restores the font.
      title.style.removeProperty('--home-title-size');
      const maximum = parseFloat(getComputedStyle(title).fontSize);
      const textWidth = title.firstElementChild!.getBoundingClientRect().width;
      if (textWidth > 0) {
        const size = Math.max(11, Math.min(maximum, Math.floor(maximum * (title.clientWidth - 1) / textWidth * 10) / 10));
        title.style.setProperty('--home-title-size', size + 'px');
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(title);
    void document.fonts.ready.then(fit);
    return () => { disposed = true; observer.disconnect(); };
  }, [displayName]);
  return <h3 ref={titleRef} title={name} aria-label={name}><span>{displayName}</span></h3>;
});
function BannerTime({ value, end = false }: { value: number; end?: boolean }) {
  const full = homeTime(value);
  const description = `${full} · 国服 UTC+8${end ? ' · 结束时刻不包含' : ''}`;
  return <time dateTime={new Date(value).toISOString()} title={description} aria-label={description} tabIndex={0}>{full.slice(5, 16).replace('-', '/')}</time>;
}
const BannerCard = memo(function BannerCard({ banner }: { banner: HomeBanner }) {
  const names = banner.featured.map(item => publicName(item.names));
  return <article className="home-banner" data-banner-id={banner.id}>
    <div className="home-visual">
      <span className="home-pool-type">{banner.type}</span>
      <div className={`home-featured-list${banner.featured.length > 1 ? ' home-multi-up' : ''}`}>{banner.featured.length ? banner.featured.map((item, index) => <FeaturedImage key={`${item.itemId ?? 'unknown'}:${index}`} game={banner.game} item={item} />) : <div className="home-placeholder home-unknown"><ImageOff size={24} /><span>五星 UP 信息待补充</span></div>}</div>
      <span className="home-stars" aria-label="五星">★★★★★</span>
    </div>
    <div className="home-banner-info">
      <BannerTitle name={banner.name} game={banner.game} />
      <div className="home-up"><span className="home-up-label">UP</span><p title={names.join(' / ')}>{names.length ? names.map((name, index) => <span key={index}>{index > 0 && <i aria-hidden="true"> / </i>}{name}</span>) : '五星信息待补充'}</p></div>
      <dl className="home-dates"><div><dt>开始</dt><dd><BannerTime value={banner.start} /></dd></div><div><dt>结束</dt><dd>{banner.end === null ? <span title="长期开放 · 结束时间未定">长期开放</span> : <BannerTime value={banner.end} end />}</dd></div></dl>
    </div>
  </article>;
});

export default function HomeDashboard({ library, updating, loadError, onGame }: { library?: BannerLibrary; updating: boolean; loadError: boolean; onGame: (game: GameId) => void }) {
  const [now, setNow] = useState(Date.now);
  const selections = useMemo(() => ({ genshin: currentHomeBanners(library, 'genshin', now), starrail: currentHomeBanners(library, 'starrail', now) }), [library, now]);
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const next = [selections.genshin.nextChange, selections.starrail.nextChange].filter((value): value is number => value !== null);
    // Re-evaluate at the next boundary; also recover after sleep, focus or clock changes.
    const wait = next.length ? Math.min(60000, Math.max(1, Math.min(...next) - Date.now())) : 60000;
    const timer = window.setTimeout(refresh, wait);
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { clearTimeout(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [selections]);
  return <div className="content home-content">
    <header className="page-header home-header"><div><h1>当前卡池</h1><p>当期祈愿与跃迁 · 记录下一次相遇</p></div></header>
    {loadError && <div className="error-banner">本地档案读取异常，已暂停保存。请通过数据目录备份并恢复原始文件。</div>}
    <div className="home-games">{(['genshin', 'starrail'] as const).map(game => {
      const selection = selections[game], name = game === 'genshin' ? '原神' : '崩坏：星穹铁道';
      return <section className={`home-game home-game-${game}`} key={game} aria-label={`${name}当前卡池`}>
        <div className="home-game-heading"><button onClick={() => onGame(game)} aria-label={`进入${name}`}><img className="small-game-symbol" src={`./game-icons/${game}.png`} alt="" /><span><h2>{name}</h2><span className="home-game-en">{game === 'genshin' ? 'GENSHIN IMPACT' : 'HONKAI: STAR RAIL'}</span></span></button></div>
        {selection.total ? <div className="home-banner-list">{selection.cards.map(banner => <BannerCard key={banner.id} banner={banner} />)}</div>
          : <div className="home-empty"><img className="home-empty-image" src="./no-up-banners.png" alt="" width={168} height={168} /><p>{updating ? '正在检查卡池数据，已有本地数据将优先显示。' : '当前没有开放的UP卡池'}</p></div>}
      </section>;
    })}</div>
    <PixivGallery />
  </div>;
}
