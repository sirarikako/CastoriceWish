import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

/** Wait for both the native window and fresh asynchronous diagnostics from this process. */
export async function waitForNativeStartup({
  pid, launchedAt, expectedTitle, expectedVersion, readTitle, readEvents, isRunning,
  timeoutMs = 60000, now = () => performance.now(), sleep = delay
}) {
  const deadline = now() + timeoutMs;
  let visible = false;
  let startup;
  let ready = false;
  while (now() < deadline) {
    assert.ok(isRunning(), 'Native process exited before startup verification completed');
    if (!visible) visible = await readTitle(Math.max(1, Math.ceil(deadline - now()))) === expectedTitle;
    const events = (await readEvents()).filter(entry => entry.pid === pid && Date.parse(entry.at) >= launchedAt);
    startup ??= events.find(entry => entry.event === 'native.start');
    ready ||= events.some(entry => entry.event === 'frontend.ready');
    assert.ok(isRunning(), 'Native process exited before startup verification completed');
    if (visible && startup && ready && now() < deadline) {
      assert.equal(startup.metrics?.version, expectedVersion, 'Native startup version mismatch');
      return startup.metrics.version;
    }
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(400, remaining));
  }
  throw new Error(`Native startup timed out (window=${visible}, native.start=${Boolean(startup)}, frontend.ready=${ready}, pid=${pid})`);
}
