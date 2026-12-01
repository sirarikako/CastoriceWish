/** Main-program boundary. The helper's on-disk job protocol is deliberately absent. */
export interface UpdateProgress { taskId: string; phase: 'downloading' | 'verifying'; received: number; total: number; }
export interface UpdateArtifact { version: string; }
export interface UpdateDownloadApi {
  download(version: string, taskId: string): Promise<UpdateArtifact>;
  cancel(taskId: string): Promise<void>;
  /** Native code revalidates the current one-shot download before handing it off. */
  install(version: string): Promise<void>;
  onProgress(callback: (progress: UpdateProgress) => void): () => void;
  onInstallError?(callback: (message: string) => void): () => void;
}
export interface DownloadState {
  phase: 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';
  version: string | null;
  received: number;
  total: number;
  background: boolean;
  confirmInstall: boolean;
  cancelling: boolean;
  error: string;
}
export const emptyDownload = (): DownloadState => ({ phase: 'idle', version: null, received: 0, total: 0, background: false, confirmInstall: false, cancelling: false, error: '' });
export const downloadBusy = (state: DownloadState) => state.phase === 'downloading' || state.phase === 'verifying';
export function downloadPercent(state: DownloadState): number {
  return state.total > 0 ? Math.min(100, Math.floor(state.received * 100 / state.total)) : 0;
}
