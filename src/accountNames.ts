import type { Account, GameId } from './core/types';

/** Query each imported game/UID once; one unavailable account must not stop the others. */
export async function lookupAccountNames(accounts: Account[], fetchName: (game: GameId, uid: string) => Promise<string>) {
  const names: Record<string, string> = {};
  const warnings: string[] = [];
  const unique = new Map(accounts.filter(account => account.records.length).map(account => [`${account.game}:${account.uid}`, account]));
  for (const [key, account] of unique) {
    try {
      const name = (await fetchName(account.game, account.uid)).trim();
      if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Enka 未返回有效用户名。');
      names[key] = name;
    } catch (error) { warnings.push(`${account.uid}：${error instanceof Error ? error.message : String(error)}`); }
  }
  return { names, warnings };
}
