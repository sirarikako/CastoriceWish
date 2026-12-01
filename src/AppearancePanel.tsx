import { useEffect, useRef } from 'react';
import Select from './Select';
import { Check, ExternalLink, ImagePlus, RotateCcw, Sparkles, X } from 'lucide-react';
import { PRESETS, RECOMMENDED_BACKGROUND_URL } from './appearance';
import { currentAppearanceTheme } from './core/appearance';
import type { AppSettings, AppearanceSettings } from './core/types';
import { trace } from './diagnostics';

export default function AppearancePanel({ settings, imageUrl, showFirstLaunchRecommendation, onSkipRecommendation, onChange, onChooseImage, onRecommend, onClose }: {
  showFirstLaunchRecommendation: boolean; onSkipRecommendation: () => void;
  settings: AppSettings; imageUrl: string; onChange: (patch: Partial<AppSettings>) => void; onChooseImage: () => void; onRecommend: (url: string) => void; onClose: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    trace('appearance.mount');
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', close);
    return () => { trace('appearance.unmount'); window.removeEventListener('keydown', close); previous?.focus(); };
  }, [onClose]);
  const a = settings.appearance;
  const update = (patch: Partial<AppearanceSettings>) => onChange({ appearance: { ...a, ...patch } });
  const active = currentAppearanceTheme(settings);
  const previewUrl = imageUrl;
  const slider = (label: string, key: 'panelOpacity' | 'cardOpacity' | 'blur' | 'positionX' | 'positionY', max = 100) => <label className="appearance-slider">{label}<output>{a[key]}{key === 'blur' ? ' px' : '%'}</output><input type="range" min="0" max={max} value={a[key]} onChange={e => update({ [key]: Number(e.target.value) })} /></label>;
  return <aside ref={panel} tabIndex={-1} className="appearance-panel" aria-label="外观工作台">
    <div className="appearance-heading"><div><span>MAKE IT YOURS</span><h2>外观工作台</h2></div><button className="icon-button" aria-label="关闭外观工作台" onClick={onClose}><X size={19} /></button></div>
    <p className="appearance-intro">选一种氛围，再慢慢调成你的样子。<br />即时预览，各主题设置自动保存。</p>
    {showFirstLaunchRecommendation && <section className="appearance-recommendation" aria-labelledby="first-launch-recommendation-title">
      <div className="recommendation-heading"><Sparkles size={20} aria-hidden="true" /><h3 id="first-launch-recommendation-title">推荐设置主题背景</h3></div>
      <p className="recommendation-description">当前主题以八城惺架的《マダム・キャストリス》图片为设计灵感。使用推荐图片可以获得更完整的视觉效果。</p>
      <div className="recommendation-actions"><button className="primary-button" onClick={() => onRecommend(RECOMMENDED_BACKGROUND_URL)}><ExternalLink size={15} />获取推荐图片</button><button className="recommendation-skip" onClick={onSkipRecommendation}>暂时跳过</button></div>
      <p className="recommendation-help">图片由原作者发布，打开原始页面后可自行保存，再返回外观工作台选择图片。</p>
    </section>}
    <div className="appearance-image">{previewUrl ? <img src={previewUrl} alt="当前背景图片" /> : <div className="appearance-image-empty" aria-label="尚未选择背景图片"><ImagePlus size={25} /></div>}<div><strong>{previewUrl ? '我的背景图片' : '选择你的背景图片'}</strong><button onClick={onChooseImage}><ImagePlus size={13} />更换图片</button><button onClick={() => onRecommend(RECOMMENDED_BACKGROUND_URL)}><ExternalLink size={13} />获取推荐主题图片</button></div></div>
    <div className="appearance-label">01 / 选择氛围 <span>{active.name}</span></div>
    <div className="preset-list">{PRESETS.map((preset, index) => <button key={preset.id} className={`preset-option ${active.id === preset.id ? 'selected' : ''}`} aria-pressed={active.id === preset.id} onClick={() => onChange({ appearanceTheme: preset.id })}>
      <span className={`preset-thumb thumb-${preset.id}`} style={{ backgroundImage: previewUrl ? `url(${JSON.stringify(previewUrl)})` : undefined }}><i /><i /><i /></span><span><strong>{preset.name}<small>0{index + 1}</small></strong><em>{preset.description}</em></span>{active.id === preset.id && <Check size={15} />}
    </button>)}</div>
    <div className="appearance-label">02 / 构图与配色</div>
    <div className="appearance-fields"><div><span className="appearance-field-label">图片显示区域</span><Select label="图片显示区域" value={a.scope} onChange={value => update({ scope: value as AppearanceSettings['scope'] })} options={[{ value: 'records', label: '仅抽卡部分' }, { value: 'full', label: '全界面' }, { value: 'header', label: '顶部横幅' }, { value: 'side', label: '右侧画廊' }]} /></div><div><span className="appearance-field-label">界面配色</span><Select label="界面配色" value={a.palette} onChange={value => update({ palette: value as AppearanceSettings['palette'] })} options={[{ value: 'midnight', label: '深海蓝' }, { value: 'violet', label: '暮紫' }, { value: 'rose', label: '樱雾白' }]} /></div></div>
    <div className="appearance-label">03 / 细调质感</div>
    <p className="appearance-tip">不透明度越低，图片越通透；文字保持清晰。</p>
    <label className="appearance-slider">图片不透明度<output>{settings.backgroundOpacity}%</output><input type="range" min="0" max="100" value={settings.backgroundOpacity} onChange={e => onChange({ backgroundOpacity: Number(e.target.value) })} /></label>
    {slider('面板不透明度', 'panelOpacity')}{slider('卡片不透明度', 'cardOpacity')}{slider('图片柔焦', 'blur', 20)}
    <details><summary>调整图片取景</summary>{slider('水平位置', 'positionX')}{slider('垂直位置', 'positionY')}</details>
    <div className="appearance-bottom"><button className="secondary-button" onClick={() => onChange({ background: '' })}>关闭背景图片</button><button className="secondary-button" title={`恢复${active.name}的默认参数`} onClick={() => onChange({ appearanceTheme: active.id, backgroundOpacity: active.opacity, appearance: { ...active.appearance } })}><RotateCcw size={13} />恢复默认</button></div>
  </aside>;
}
