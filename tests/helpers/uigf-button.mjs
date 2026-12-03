// Drive only the isolated acceptance executable's WebView2. File dialogs remain native.
import { setTimeout as delay } from 'node:timers/promises';
import { CDP } from './desktop-cdp.mjs';

const [port, action] = process.argv.slice(2);
const buttons = {
  settings: ['.settings-nav:not(.home-nav):not(.tools-nav)', '设置'],
  import: ['.setting-actions button', '导入'],
  export: ['.setting-actions button', '导出'],
  close: ['button.close-window', ''],
};
const [selector, label] = buttons[action];
const cdp = new CDP();
const deadline = Date.now() + 60000;
let observed;
try {
  while (Date.now() < deadline) {
    if (!cdp.ws) {
      const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json()).catch(error => { observed = String(error.cause || error); return []; });
      const page = pages.find(p => p.type === 'page' && p.url.includes('tauri.localhost'));
      if (!page) { if (pages.length) observed = pages.map(p => [p.type, p.url]); await delay(250); continue; }
      await cdp.open(page.webSocketDebuggerUrl);
    }
    const result = await cdp.eval(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(b => !b.disabled && b.textContent.includes(${JSON.stringify(label)}));
      if (!button) return { text: document.body.innerText.slice(-400) };
      setTimeout(() => button.click(), 0);
      return { clicked: true };
    })()`);
    if (result.clicked) break;
    observed = result.text;
    await delay(250);
  }
  if (Date.now() >= deadline) throw Error(`Could not activate ${action}: ${JSON.stringify(observed)}`);
} finally {
  cdp.ws?.close();
}
