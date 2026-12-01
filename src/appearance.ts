import { type CSSProperties } from 'react';
import type { AppSettings } from './core/types';
import { useImageUrl } from './images';

export const BUILTIN_BACKGROUND = 'builtin:castorice';
// Keep v1 archives readable after removing the bundled illustration.
export const backgroundUrl = (background: string) => background === BUILTIN_BACKGROUND ? '' : background;
export const RECOMMENDED_BACKGROUND_URL = 'https://x.com/yashiro_seika/status/1974444435686748276/photo/1';
export { PRESETS } from './core/appearance';

// Blink limits the size of CSS custom property values. A full-size base64 image
// can exceed that limit while <img> previews still work. Keep the saved data URL
// intact and share one short, temporary URL across all background surfaces.
export function useBackgroundUrl(background: string): string {
  return useImageUrl(backgroundUrl(background));
}

export function appearanceStyle(settings: AppSettings, imageUrl: string): CSSProperties {
  const a = settings.appearance;
  return {
    '--art-image': imageUrl ? `url(${JSON.stringify(imageUrl)})` : 'none',
    '--art-opacity': settings.backgroundOpacity / 100,
    '--panel-alpha': a.panelOpacity / 100,
    '--card-alpha': a.cardOpacity / 100,
    '--art-blur': `${a.blur}px`,
    '--art-position': `${a.positionX}% ${a.positionY}%`,
  } as CSSProperties;
}
