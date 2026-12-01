import { categories } from '../../src/core';
import type { GameId, WishRecord } from '../../src/core/types';

export function syntheticRecords(game: GameId, count = 6000): WishRecord[] {
  const types = categories(game).flatMap(category => category.types);
  return Array.from({ length: count }, (_, i) => ({
    game, uid: '100000001', id: String(9000000000000000000n + BigInt(i)), gachaType: types[i % types.length],
    itemId: String(i % 21), name: `合成物品${i % 21}`, itemType: game === 'starrail' ? '光锥' : '武器',
    rank: i % 17 === 0 ? 5 : i % 7 === 0 ? 4 : 3, time: '2026-10-01 12:00:00',
    ...(i % 2 === 0 ? { isUp: i % 4 === 0 } : {}),
  }));
}
