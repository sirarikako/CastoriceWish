import assert from 'node:assert/strict';

// Exercise real browser pointer capture and scrolling against an already decoded preview.
export async function checkPreviewPan(browser) {
  const stage = '.pixiv-preview-stage';
  const read = () => browser.execute(() => {
    const element = document.querySelector('.pixiv-preview-stage'), image = element.querySelector('img');
    const box = element.getBoundingClientRect();
    return { left: element.scrollLeft, top: element.scrollTop, maxLeft: element.scrollWidth - element.clientWidth, maxTop: element.scrollHeight - element.clientHeight,
      pannable: element.dataset.pannable, dragging: element.dataset.dragging, cursor: getComputedStyle(image).cursor, draggable: image.draggable,
      x: Math.round(box.left + box.width * .6), y: Math.round(box.top + box.height * .6), outsideY: Math.round(box.top - 15) };
  });
  const pointer = actions => browser.performActions([{ type: 'pointer', id: 'preview-pan', parameters: { pointerType: 'mouse' }, actions }]);
  const move = (x, y) => ({ type: 'pointerMove', origin: 'viewport', x, y, duration: 120 });
  const down = { type: 'pointerDown', button: 0 }, up = { type: 'pointerUp', button: 0 };
  for (let i = 0; i < 12; i++) await browser.$('[aria-label="放大"]').click();
  await browser.waitUntil(async () => (await read()).pannable === 'true');
  const initial = await read();
  assert.ok(initial.maxLeft > 150 && initial.maxTop > 150, JSON.stringify(initial));
  assert.equal(initial.cursor, 'grab'); assert.equal(initial.draggable, false);
  await pointer([move(initial.x, initial.y), down, move(initial.x - 120, initial.y - 90)]);
  const moved = await read();
  assert.equal(moved.dragging, 'true'); assert.equal(moved.cursor, 'grabbing');
  assert.ok(Math.abs(moved.left - initial.left - 120) <= 1 && Math.abs(moved.top - initial.top - 90) <= 1, JSON.stringify({ initial, moved }));
  await pointer([move(initial.x - 120, initial.outsideY), up]);
  const released = await read(); assert.equal(released.dragging, 'false');
  await pointer([move(initial.x - 40, initial.y - 40)]);
  const idle = await read(); assert.equal(idle.left, released.left); assert.equal(idle.top, released.top);

  await browser.execute(() => { const s = document.querySelector('.pixiv-preview-stage'); s.scrollTo(s.scrollWidth - s.clientWidth - 20, s.scrollHeight - s.clientHeight - 20); });
  const edge = await read();
  await pointer([move(edge.x, edge.y), down, move(edge.x - 100, edge.y - 100), up]);
  const clamped = await read(); assert.ok(Math.abs(clamped.left - clamped.maxLeft) <= 1); assert.ok(Math.abs(clamped.top - clamped.maxTop) <= 1);
  await pointer([move(edge.x, edge.y), down, move(edge.x + 50, edge.y + 50), up]);
  const reversed = await read(); assert.ok(Math.abs(reversed.left - clamped.left + 50) <= 1); assert.ok(Math.abs(reversed.top - clamped.top + 50) <= 1);

  // Window deactivation must release capture even when no pointerup reaches the page.
  await pointer([move(edge.x, edge.y), down]);
  assert.equal((await read()).dragging, 'true');
  await browser.execute(() => dispatchEvent(new Event('blur')));
  assert.equal((await read()).dragging, 'false');
  await pointer([up]);
  // The browser's pointercancel path must also leave the next drag usable.
  await browser.execute(() => document.querySelector('.pixiv-preview-stage').addEventListener('pointerdown', event => { window.__panPointerId = event.pointerId; }, { once: true }));
  await pointer([move(edge.x, edge.y), down]);
  await browser.execute(() => document.querySelector('.pixiv-preview-stage').dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.__panPointerId, bubbles: true })));
  assert.equal((await read()).dragging, 'false');
  await pointer([up]);

  await browser.$('.pixiv-preview-toolbar button:first-child').click();
  const fit = await read();
  assert.equal(fit.pannable, 'false'); assert.equal(fit.dragging, 'false'); assert.equal(fit.left, 0); assert.equal(fit.top, 0);
  await pointer([move(fit.x, fit.y), down, move(fit.x - 70, fit.y - 70), up]);
  assert.equal((await read()).dragging, 'false');
  await browser.$('[aria-label="缩小"]').click();
  for (let i = 0; i < 2; i++) await browser.$('[aria-label="缩小"]').click();
  assert.equal((await read()).pannable, 'false');
  await browser.$('.pixiv-preview-toolbar button:first-child').click();
  await browser.releaseActions();
  assert.equal(await browser.$(stage).getAttribute('data-dragging'), 'false');
  return { delta: [moved.left - initial.left, moved.top - initial.top], releaseOutside: true, edgeClamp: true, reverseDrag: true, blur: true, pointerCancel: true, fitReset: true, smallImage: true };
}
