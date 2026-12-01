import type { AppUpdates } from '../appUpdates';
import type { UpdateScenario, UpdateTestStore } from './runtime';

const scenarios: [UpdateScenario, string][] = [
  ['available', '模拟发现新版本'], ['latest', '模拟已是最新'], ['checking', '模拟检查中'],
  ['network', '模拟网络失败'], ['403', '模拟 HTTP 403'], ['real', '恢复真实检查'],
];
export function UpdateTestControls({ store }: { store: AppUpdates }) {
  const testStore = store as UpdateTestStore;
  const selected = testStore.getScenario();
  return <div className="update-test-controls" style={{ marginBottom: 16, padding: 12, border: '1px dashed var(--border)', borderRadius: 10 }} role="group" aria-labelledby="update-test-heading">
    <strong id="update-test-heading">P3 异机人工验收 · 测试专用</strong>
    <p>当前模式：{selected === 'real' ? '真实匿名检查（需要联网）' : scenarios.find(([key]) => key === selected)?.[1]}。测试版始终禁用更新下载和安装。</p>
    <div className="setting-actions" style={{ flexWrap: 'wrap', gap: 8 }}>{scenarios.map(([key, label]) => <button key={key} className="secondary-button" style={selected === key ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined} data-update-scenario={key} aria-pressed={selected === key} onClick={() => { void testStore.selectScenario(key); }}>{label}</button>)}</div>
    <p>模拟无需联网、不保存；检查中会保持至切换场景。重启恢复离线模拟。档案与缓存独立保存在 EXE 同级 CastoriceWish_UpdateTest_Data。</p>
  </div>;
}
