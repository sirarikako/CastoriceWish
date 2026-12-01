import type { GameId, PublicDataset } from './types';
export const PUBLIC_MAPPINGS: Record<GameId, Record<string, [string, string, string]>>;
export function allowsOpenEnd(game: GameId, poolType: string): boolean;
export function validatePublicDataset(value: unknown): PublicDataset;
