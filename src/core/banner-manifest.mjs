import validators from './banner-v1-validators.mjs';

export function validateManifest(value) {
  if (value?.schemaVersion !== 1) throw new Error('卡池数据 schemaVersion 不受支持；当前仅支持 1，已保留本地卡池。');
  if (!validators.manifest(value)) throw new Error('卡池 manifest.json 不符合 v1 Schema，已保留本地卡池。');
  return structuredClone(value);
}
