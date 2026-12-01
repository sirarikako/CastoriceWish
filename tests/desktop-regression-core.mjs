import { createHash } from 'node:crypto';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function makePlan(mode = 'light', repeats = 20, mixed = 100, seed = 20261023) {
  if (!['light', 'special'].includes(mode)) throw Error('mode 必须是 light 或 special');
  if (![repeats, mixed, seed].every(Number.isSafeInteger) || repeats < 1 || mixed < 0 || repeats > 200 || mixed > 2000) throw Error('次数或 seed 超出范围');
  const plan = [
    'intro-skip', 'intro-cancel', 'intro-select',
    'normal-image', 'large-image', 'same-image', 'cancel-image',
    'image-then-page', 'image-then-image', 'pages', 'window-restore',
    'invalid-image', 'close-during-image', 'close-during-save', 'network-timeout',
    'close-button', 'close-altf4', 'close-taskbar',
  ];
  if (mode === 'special') {
    const risky = [...plan.slice(0, 9), 'close-during-image', 'close-during-save'];
    for (let i = 1; i < repeats; i++) plan.push(...risky);
    const actions = ['normal-image', 'large-image', 'same-image', 'cancel-image', 'image-then-page', 'image-then-image', 'pages', 'window-restore'];
    let value = seed >>> 0;
    for (let i = 0; i < mixed; i++) { value = (Math.imul(value, 1664525) + 1013904223) >>> 0; plan.push(actions[(value >>> 16) % actions.length]); }
  }
  return plan;
}

// A browser exit is expected only inside a completed, successful native close.
// A close request alone (or a later recovery) must not hide a failure.
export function classifyEvents(rows) {
  const prepared = rows.find(r => r.event === 'close.prepared');
  const at = row => Date.parse(row.at ?? row.ts ?? row.time ?? row.timestamp);
  return rows.filter(r => ['webview.process_failed', 'frontend.failed', 'frontend.error', 'frontend.rejection', 'react.error', 'close.watchdog', 'frontend.recovered'].includes(r.event)).map(row => ({
    ...row,
    expectedShutdown: row.event === 'webview.process_failed' && row.metrics?.category === 'browser-exited' && Boolean(prepared) && Number.isFinite(at(row)) && at(row) >= at(prepared),
    details: row.event === 'webview.process_failed' ? { kind: row.metrics?.kind ?? null, category: row.metrics?.category ?? null, reason: row.metrics?.reason ?? null, exitCode: row.metrics?.exitCode ?? null, extendedAvailable: row.metrics?.extendedAvailable ?? null } : undefined,
  }));
}

export function originalRecords(state) {
  return state.accounts.map(a => ({ ...a, records: a.records.map(({ autoUp, ...record }) => record).sort((a, b) => a.id.localeCompare(b.id)) })).sort((a, b) => `${a.game}:${a.uid}`.localeCompare(`${b.game}:${b.uid}`));
}

export async function bounded(action, ms, label) {
  let timer;
  try { return await Promise.race([action(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`超时 ${ms}ms：${label}`)), ms); })]); }
  finally { clearTimeout(timer); }
}

export function closeOverlap(rows, kind) {
  const close = rows.find(r => r.event === 'close.request');
  if (!close) return { status: 'not-hit', reason: '没有 close.request' };
  const time = Date.parse(close.at);
  const pairs = kind === 'save' ? [['save.ipc.start', 'save.ipc.done'], ['image.commit.start', 'image.commit.done']] : [['dialog.selected', 'image.read'], ['image.decode.start', 'image.decode.done']];
  for (const [startName, endName] of pairs) for (const start of rows.filter(r => r.event === startName)) {
    const end = rows.find(r => r.event === endName && Date.parse(r.at) >= Date.parse(start.at));
    if (end && Date.parse(start.at) <= time && time <= Date.parse(end.at)) return { status: 'hit', start: start.at, close: close.at, end: end.at };
  }
  return { status: 'not-hit', reason: '关闭时间未落在完整读取／解码／保存区间；需要人工重试，不能算并发关闭通过' };
}
