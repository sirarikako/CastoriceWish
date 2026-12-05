import type { Account, GameId, SyncCheckpoints } from './types';

export function syncCheckpoints(accounts: Account[], game: GameId): SyncCheckpoints {
  const checkpoints: SyncCheckpoints = {};
  for (const account of accounts) {
    if (account.game !== game) continue;
    const pools: Record<string, string> = {};
    for (const { gachaType, id, rank } of account.records) {
      if (rank === null) continue;
      const previous = pools[gachaType];
      if (previous === undefined || BigInt(id) > BigInt(previous)) pools[gachaType] = id;
    }
    if (Object.keys(pools).length) checkpoints[account.uid] = pools;
  }
  return checkpoints;
}
