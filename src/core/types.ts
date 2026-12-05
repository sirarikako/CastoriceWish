export type GameId = 'genshin' | 'starrail';
export type UpStatus = 'up' | 'lost' | 'unknown' | 'standard';
export interface WishRecord {
  id: string; game: GameId; uid: string; gachaType: string; itemId: string;
  name: string; itemType: string; rank: 3 | 4 | 5 | null; time: string;
  gachaId?: string; count?: string;
  isUp?: boolean; // Explicit evidence only. Never infer that every non-standard item was UP.
  autoUp?: AutoUp;
}
export type BannerRegion = 'utc8' | 'cn' | 'cn_official' | 'cn_channel' | 'asia' | 'cht' | 'america' | 'europe' | 'unknown';
export type PublicNames = Record<string, string>;
export interface PublicItem { itemId: string | null; type: 'character' | 'weapon' | 'light_cone'; names: PublicNames; }
export interface PublicBanner {
  id: string; gameVersion: string | null; phase: number | null; category: string; poolType: string;
  variant?: string; fatePointLimit?: number | null; names: PublicNames;
  gachaTypes: { raw: string[] | null; uigf: string[] }; gachaIds?: string[];
  featured: { fiveStar: PublicItem[] | null; fourStar: PublicItem[] | null };
  regions: { server: string; startAt: string; endAt: string | null }[];
  images?: PublicNames; sources: { provider: string; url?: string; externalId?: string }[];
}
export interface PublicDataset { schemaVersion: 1; game: GameId; generatedAt: string; banners: PublicBanner[]; }
export interface HistoryBanner {
  publicData?: PublicBanner; // Lossless public/v1 metadata shared by all projected server rows.
  revisionOf?: string; // Original public group (v1:id), or a legacy row ID.
  gameVersion?: string | null;
  id: string; game: GameId; name: string; gachaType: string; gachaId: string;
  region: BannerRegion; timezone: number | null; start: string; end: string;
  precision: 'exact' | 'date'; complete: boolean; enabled: boolean;
  identityComplete?: boolean; // Legacy verified-ID metadata retained for compatibility; not an UP matching criterion.
  openEnded?: boolean;
  unresolvedUp5?: string[];
  up5: { id: string; name: string }[]; source: 'builtin' | 'network' | 'manual';
  sourceUrl: string; updatedAt: string; notes: string;
}
export interface PublicManifest { schemaVersion: 1; generatedAt: string; games: Partial<Record<GameId, { path: string; sha256: string; bannerCount: number }>>; }
export interface BannerCache { manifestUrl: string; sha256: string; manifest?: PublicManifest; }
export interface BannerLibrary { network: HistoryBanner[]; manual: HistoryBanner[]; fetchedAt: Partial<Record<GameId, string>>; publicCache?: Partial<Record<GameId, BannerCache>>; }
export interface PublicBannerUpdate { game: GameId; sha256: string; data: unknown; }
export interface BannerUpdates { manifest: unknown; updates: PublicBannerUpdate[]; errors: string[]; checkedAt: string; }
export interface AutoUp { status: 'up' | 'lost' | 'unknown'; reason: string; bannerId: string; bannerName: string; sourceUrl: string; checkedAt: string; signature: string; }
export interface CalibrationBackup { createdAt: string; entries: { key: string; before?: AutoUp; after?: AutoUp }[]; }
export interface Account { game: GameId; uid: string; lang: string; timezone: number; records: WishRecord[]; updatedAt?: string; }
export interface AppSettings {
  appName: string; background: string; backgroundOpacity: number; // percentage, 0–100
  appearance: AppearanceSettings;
  appearanceTheme?: AppearanceThemeId;
  appearanceProfiles?: Partial<Record<AppearanceThemeId, AppearanceProfile>>;
  appearanceIntroSeen?: boolean;
  gamePaths: Record<GameId, string>; logPaths: Record<GameId, string>;
  avatarOverrides: Record<string, string>;
  accountNames?: Record<string, string>; // game:uid, kept outside imported/exported records.
  bannerManifestUrl?: string;
}
export interface AppearanceSettings {
  scope: 'records' | 'full' | 'header' | 'side';
  palette: 'midnight' | 'violet' | 'rose';
  panelOpacity: number; cardOpacity: number; blur: number; positionX: number; positionY: number;
}
export type AppearanceThemeId = 'canvas' | 'glass' | 'sakura' | 'banner' | 'gallery';
export interface AppearanceProfile { backgroundOpacity: number; appearance: AppearanceSettings; }
export interface AppState {
  version: 1; accounts: Account[]; settings: AppSettings;
  updatedAt: string | null;
  bannerLibrary?: BannerLibrary;
  calibrationBackup?: CalibrationBackup;
}
export interface BannerCategory {
  id: string; label: string; shortLabel: string; types: string[];
  pity: number; kind: 'character' | 'weapon' | 'standard' | 'beginner' | 'chronicled';
}
export interface FiveStarPull { record: WishRecord; pity: number; partial: boolean; status: UpStatus; }
export interface BannerStats {
  total: number; fiveCount: number; fourCount: number; threeCount: number;
  currentPity: number; currentPityPartial?: boolean; fiveStars: FiveStarPull[]; averagePity: number | null;
  upCount: number; lostCount: number; unknownCount: number;
  nextGuarantee: 'small' | 'large' | 'unknown' | null;
}
export type SyncMode = 'incremental' | 'full';
export type SyncCheckpoints = Record<string, Record<string, string>>;
export interface SyncResult { game: GameId; uid?: string; records: Record<string, unknown>[]; source: string; }
export interface FpsStatus { available: boolean; fps?: number; key?: string; backupAvailable?: boolean; message: string; }
export interface GithubSyncTarget { repository: string; branch: string; path: string; }
export interface GithubSyncStatus { target: GithubSyncTarget; tokenConfigured: boolean; autoPath?: string; warning?: string; }
export interface GithubSyncSummary { accounts: number; records: number; appName: string; updatedAt: string | null; }
export interface GithubSyncPreview {
  id: string; direction: 'upload' | 'download'; target: GithubSyncTarget;
  local: GithubSyncSummary; remote: GithubSyncSummary | null; exportedAt: string | null;
}
export interface GithubSyncResult { state: AppState | null; message: string; }
export interface DesktopApi {
  fetchAppRelease(): Promise<unknown>;
  downloadAppUpdate(version: string, taskId: string): Promise<import('../appUpdateDownload').UpdateArtifact>;
  cancelAppUpdate(taskId: string): Promise<void>;
  installAppUpdate(version: string): Promise<void>;
  onAppUpdateProgress(callback: (progress: import('../appUpdateDownload').UpdateProgress) => void): () => void;
  onAppUpdateInstallError(callback: (message: string) => void): () => void;
  ready(): Promise<void>;
  setTitle(title: string): Promise<void>;
  fetchBannerUpdates(manifestUrl: string, cachedHashes: Partial<Record<GameId, string>>): Promise<BannerUpdates>;
  githubTokenStatus(): Promise<boolean>;
  setGithubToken(token: string | null): Promise<boolean>;
  githubSyncStatus(): Promise<GithubSyncStatus>;
  configureGithubSync(target: GithubSyncTarget, token?: string | null): Promise<GithubSyncStatus>;
  previewGithubSync(direction: 'upload' | 'download'): Promise<GithubSyncPreview>;
  applyGithubSync(id: string): Promise<GithubSyncResult>;
  autoUploadGithubSync(): Promise<{ uploaded: boolean; path?: string }>;
  loadState(): Promise<AppState | null>;
  saveState(state: AppState): Promise<void>;
  importFile(): Promise<{ text: string; name: string } | null>;
  exportFile(text: string, suggestedName: string): Promise<boolean>;
  exportBannerFile(bytes: Uint8Array, format: 'xlsx' | 'csv' | 'zip'): Promise<boolean>;
  choosePath(kind: 'game' | 'log', game: GameId): Promise<string | null>;
  chooseImage(): Promise<string | null>;
  cachedImage(source: string, repair?: boolean): Promise<string>;
  fetchAccountName(game: GameId, uid: string): Promise<string>;
  syncGame(game: GameId, options: { gamePath: string; logPath: string; url?: string; mode?: SyncMode; checkpoints?: SyncCheckpoints }): Promise<SyncResult>;
  cancelSync(): Promise<void>;
  importLegacyData(): Promise<boolean>;
  fpsStatus(): Promise<FpsStatus>;
  setFps120(enabled: boolean): Promise<FpsStatus>;
  openDataFolder(): Promise<void>;
  openExternal(url: string): Promise<void>;
  minimize(): void;
  maximize(): void;
  close(): void;
  onSyncProgress(callback: (message: string) => void): () => void;
  onSyncAddress(callback: (url: string) => void): () => void;
  onBeforeClose(callback: (signal: AbortSignal) => Promise<void>): () => void;
}
declare global { interface Window { desktop?: DesktopApi; } }
