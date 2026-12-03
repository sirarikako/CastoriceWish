import test from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore standalone Node acceptance helper
import { waitForNativeStartup } from './release-native-probe.mjs';

const launchedAt = Date.parse('2026-12-03T00:00:00Z');
const event = (name: string, pid = 42, version = '0.4.1', at = launchedAt) => ({
  event: name, pid, at: new Date(at).toISOString(), metrics: { version }
});

function scenario(frames: ReturnType<typeof event>[][], options: { titleAt?: number, exitAt?: number } = {}) {
  let tick = 0, titleReads = 0, elapsed = 0;
  const run = () => waitForNativeStartup({
    pid: 42, launchedAt, expectedTitle: 'acceptance', expectedVersion: '0.4.1',
    readTitle: () => { titleReads++; return tick >= (options.titleAt ?? 0) ? 'acceptance' : ''; },
    readEvents: () => frames[Math.min(tick,frames.length-1)],
    isRunning: () => tick < (options.exitAt ?? Infinity),
    timeoutMs: 1200, now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; tick++; }
  });
  return { run, tick: () => tick, titleReads: () => titleReads };
}

test('visible native window waits for asynchronously written diagnostics from its own PID', async () => {
  const s = scenario([
    [event('native.start', 41), event('frontend.ready', 41)],
    [event('native.start'), event('frontend.ready', 41)],
    [event('frontend.ready')]
  ]);
  assert.equal(await s.run(), '0.4.1');
  assert.equal(s.tick(), 2);
  assert.equal(s.titleReads(), 1);
});

test('diagnostics before window visibility are retained and checked once the title is ready', async () => {
  const s = scenario([[event('native.start'), event('frontend.ready')], []], { titleAt: 1 });
  assert.equal(await s.run(), '0.4.1');
  assert.equal(s.tick(), 1);
});

test('stale PID, earlier same-PID events and missing readiness cannot satisfy startup', async () => {
  const s = scenario([[event('native.start'), event('frontend.ready',41), event('frontend.ready',42,'0.4.1',launchedAt-1)]]);
  await assert.rejects(s.run(), /timed out.*frontend.ready=false/);
  assert.equal(s.tick(), 3);
});

test('wrong runtime version and process exit are rejected, not reported as a successful startup', async () => {
  await assert.rejects(scenario([[event('native.start',42,'0.4.0'),event('frontend.ready')]]).run(), /version mismatch/);
  await assert.rejects(scenario([[event('native.start')]],{exitAt:1}).run(), /exited before/);
});
