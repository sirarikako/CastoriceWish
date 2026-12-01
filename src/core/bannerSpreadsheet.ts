import type { HistoryBanner } from './types';
import { validateBanner } from './bannerLibrary';
import { parsePublicData } from './bannerPublic';
import { validatePublicDataset } from './banner-public-schema.mjs';

export type BannerFormat = 'xlsx' | 'csv';
const columns = [
  ['id', '卡池编号'], ['game', '游戏'], ['name', '卡池名称'], ['gachaType', '卡池类型'], ['gachaId', '真实卡池ID'],
  ['region', '区服'], ['timezone', '时区'], ['start', '开始时间'], ['end', '结束时间'], ['precision', '时间精度'],
  ['complete', '已核实完整'], ['identityComplete', 'ID及名单已核实'], ['enabled', '启用'], ['upIds', '五星UP物品ID'], ['upNames', '五星UP物品名称'],
  ['sourceUrl', '来源链接'], ['updatedAt', '更新时间'], ['notes', '备注'],
  ['openEnded', '长期开放'], ['unresolvedUp5', '待核实ID的五星名称'],
  ['publicData', '完整情报JSON'], ['revisionOf', '修订来源编号'],
  ['gameVersion', '游戏版本'],
] as const;
function tableRows(banners: HistoryBanner[]): string[][] {
  return [columns.map(([, label]) => label), ...banners.map(row => columns.map(([key]) => {
    if (key === 'upIds') return row.up5.map(item => item.id).join(' | ');
    if (key === 'upNames') return row.up5.map(item => item.name).join(' | ');
    if (key === 'unresolvedUp5') return row.unresolvedUp5?.join(' | ') ?? '';
    if (key === 'gameVersion') return row.gameVersion === null ? '版本未知' : row.gameVersion ?? '';
    if (key === 'publicData') return row.publicData ? JSON.stringify(row.publicData) : '';
    if (key === 'complete' || key === 'enabled' || key === 'identityComplete' || key === 'openEnded') return row[key] === undefined ? '' : row[key] ? '是' : '否';
    return String(row[key] ?? '');
  }))];
}
// UTF-8 BOM for Excel; quote every field and escape formula-like text as literal text.
const csvCell = (text: string) => `"${(/^[=+@\-\t\r']|^\d{16,}$|^0\d/.test(text) ? "'" + text : text).replaceAll('"', '""')}"`;
export async function exportBannerData(banners: HistoryBanner[], format: BannerFormat): Promise<Uint8Array> {
  if (!['xlsx', 'csv'].includes(format)) throw new Error('请选择 XLSX 或 CSV 导出；完整 JSON 请使用 public/v1 ZIP。');
  const rows = tableRows(banners);
  if (format === 'csv') return new TextEncoder().encode('\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n'));
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('卡池信息', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.addRows(rows);
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length, column: columns.length } };
  sheet.columns.forEach((column, index) => { column.width = [0, 2, 7, 8, 13, 14, 15, 16].includes(index) ? 28 : 18; column.numFmt = '@'; });
  sheet.getRow(1).eachCell(cell => { cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF28394A' } }; });
  sheet.getRow(1).height = 26;
  return new Uint8Array(await book.xlsx.writeBuffer());
}
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  text = text.replace(/^\uFEFF/, '');
  const separator = text.split(/\r?\n/, 1)[0].includes(';') && !text.split(/\r?\n/, 1)[0].includes(',') ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else if (quoted || !cell) quoted = !quoted; else throw new Error('CSV 引号格式错误。'); }
    else if (!quoted && (ch === separator || ch === '\n' || ch === '\r')) {
      row.push(cell); cell = '';
      if (ch !== separator) { rows.push(row); row = []; if (ch === '\r' && text[i + 1] === '\n') i++; }
    } else cell += ch;
  }
  if (quoted) throw new Error('CSV 中有未闭合的引号。');
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function parseRows(rows: string[][], csv = false): HistoryBanner[] {
  const header = rows.shift()?.map(value => value.trim()) ?? [];
  const indexes = columns.map(([key, label]) => header.findIndex(value => value === label || value === key));
  if (indexes.some((index, i) => index < 0 && !['openEnded', 'unresolvedUp5', 'gameVersion', 'publicData', 'revisionOf'].includes(columns[i][0]))) throw new Error('缺少卡池表头。请先导出 XLSX/CSV，保留表头后编辑并导入。');
  if (rows.length > 10000) throw new Error('卡池数量超过 10000。');
  const result = rows.flatMap((values, index) => {
    if (values.every(value => !value.trim())) return [];
    try {
      const raw = Object.fromEntries(columns.map(([key], i) => [key, csv ? (values[indexes[i]] ?? '').replace(/^'(?=[=+@\-\t\r']|\d{16,}$|0\d)/, '') : (values[indexes[i]] ?? '')]));
      const bool = (value: string) => { if (['是', 'true', '1'].includes(value.trim())) return true; if (['否', 'false', '0'].includes(value.trim())) return false; throw new Error('启用和完整状态须填写是 / 否。'); };
      const split = (value: string) => value.trim() ? value.split('|').map(item => item.trim()) : [];
      const ids = split(raw.upIds), names = split(raw.upNames);
      if (ids.length !== names.length) throw new Error('五星 UP 的 ID 和名称数量不一致，多个物品用 | 分隔。');
      const normalizeTime = (value: string) => value.trim().replace('T', ' ').replaceAll('/', '-').replace(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/, '$1:00');
      return [validateBanner({ ...raw, id: raw.id || `manual:${crypto.randomUUID()}`, source: 'manual', timezone: raw.timezone.trim() === '' ? null : Number(raw.timezone),
        start: normalizeTime(raw.start), end: normalizeTime(raw.end), complete: bool(raw.complete), enabled: bool(raw.enabled), identityComplete: raw.identityComplete ? bool(raw.identityComplete) : undefined,
        openEnded: raw.openEnded ? bool(raw.openEnded) : undefined, unresolvedUp5: raw.unresolvedUp5 ? split(raw.unresolvedUp5) : undefined,
        gameVersion: raw.gameVersion === '版本未知' ? null : raw.gameVersion || undefined,
        publicData: raw.publicData ? JSON.parse(raw.publicData) : undefined, revisionOf: raw.revisionOf || undefined,
        up5: ids.map((id, i) => ({ id, name: names[i] })) })];
    } catch (error) { throw new Error(`第 ${index + 2} 行：${error instanceof Error ? error.message : String(error)}`); }
  });
  if (!result.length) throw new Error('文件中没有卡池数据。');
  if (new Set(result.map(row => row.id)).size !== result.length) throw new Error('文件内卡池编号重复。');
  return result;
}
export async function importBannerData(bytes: ArrayBuffer, filename: string): Promise<HistoryBanner[]> {
  if (bytes.byteLength > 10 * 1024 * 1024) throw new Error('卡池文件超过 10 MiB。');
  if (/\.json$/i.test(filename)) {
    const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
    const data = validatePublicDataset(JSON.parse(text));
    if (!data.banners.length) throw new Error('文件中没有卡池数据。');
    return parsePublicData(data, data.game, data.banners.length, 'https://example.invalid/public/v1/manifest.json').map(row => ({ ...row, source: 'manual', sourceUrl: row.publicData!.sources.find(source => source.url)?.url ?? '', revisionOf: `v1:${row.publicData!.id}` }));
  }
  if (/\.csv$/i.test(filename)) { let text: string; try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('gb18030').decode(bytes); } return parseRows(parseCsv(text), true); }
  if (!/\.xlsx$/i.test(filename)) throw new Error('请选择 XLSX、CSV 或 public/v1 游戏 JSON 卡池文件。');
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes);
  const sheet = book.getWorksheet('卡池信息') ?? book.worksheets[0];
  if (!sheet || sheet.rowCount > 10001 || sheet.columnCount > 100) throw new Error('卡池工作表为空或尺寸过大。');
  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: true }, row => {
    rows.push(Array.from({ length: sheet.columnCount }, (_, i) => {
      const cell = row.getCell(i + 1);
      if (cell.type === ExcelJS.ValueType.Formula) throw new Error(`第 ${row.number} 行包含公式，请粘贴为值后再导入。`);
      if (cell.value instanceof Date) return cell.value.toISOString().slice(0, 19).replace('T', ' ');
      return cell.text;
    }));
  });
  return parseRows(rows);
}
