import type { AutoUp, BannerLibrary, CalibrationBackup, HistoryBanner } from './types';
export function validTime(value: unknown): boolean;
export function validateBanner(value: unknown): HistoryBanner;
export function validateLibrary(value: unknown): BannerLibrary;
export function validateAutoUp(value: unknown): AutoUp | undefined;
export function validateCalibrationBackup(value: unknown): CalibrationBackup | undefined;
