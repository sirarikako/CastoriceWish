import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
import './appearance.css';
import './interactions.css';
import { initializeDesktop } from './desktop';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { errorCode, installDiagnostics, trace } from './diagnostics';

installDiagnostics();
const root = ReactDOM.createRoot(document.getElementById('root')!, {
  onUncaughtError(error) {
    window.dispatchEvent(new Event('frontend-fatal'));
    trace('react.error', { code: errorCode(error) });
    // React otherwise removes the entire failed tree, leaving only the dark body.
    queueMicrotask(() => root.render(<main role="alert" style={{ padding: 32, color: '#eac0b9', background: '#111b2c', minHeight: '100vh' }}>
      <h1>界面运行遇到异常</h1><p>已保存的档案和备份仍在数据目录中；最近的修改可能尚未保存。请关闭后重新启动，并保留 diagnostic.jsonl 用于排查。</p>
      <button onClick={() => window.desktop?.close()}>关闭程序</button>
    </main>));
  },
});
initializeDesktop().then(() => root.render(<React.StrictMode><App /></React.StrictMode>)).catch(error => {
  root.render(<main role="alert" style={{ padding: 32, color: '#eac0b9', background: '#111b2c', minHeight: '100vh' }}>桌面服务初始化失败：{error instanceof Error ? error.message : String(error)}。请重新启动程序；档案尚未修改。</main>);
  if (isTauri()) void invoke('frontend_failed').catch(() => {});
});
