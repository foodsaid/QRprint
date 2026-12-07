/* =====================================================================
   生成 LibreOffice 样本（一次性运行，产物提交进仓库；CI 不需要 LibreOffice）
   ---------------------------------------------------------------------
   1. 用 SheetJS 写一个带各种数字格式的源文件（只是素材）；
   2. 让 LibreOffice 打开它、另存为 xlsx → libreoffice.xlsx（真正由 LibreOffice 写出的文件）；
   3. 再让 LibreOffice 把这个 xlsx 导出成 CSV（按显示文本）→ libreoffice.csv，作为对照答案；
   4. 另存一份 .xls → libreoffice.xls，用来验证「.xls 请另存为 xlsx」的提示。

   运行：  node test/fixtures/make-libreoffice.mjs      （需要 soffice 与 npm ci）
   ===================================================================== */
import { writeFileSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as XLSX from '@e965/xlsx';

const HERE = dirname(fileURLToPath(import.meta.url));
const T = mkdtempSync(join(tmpdir(), 'qrp-lo-'));
const serial = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;

const rows = [
  ['物料号', '品名', '数量', '金额', '比例', '到期日', '生产日期', '时间', '条码', '备注', '标记'],
  [{ t: 'n', v: 123, z: '000000' }, '螺丝 M3', { t: 'n', v: 1250, z: '#,##0' }, { t: 'n', v: 1234.5, z: '#,##0.00' },
   { t: 'n', v: 0.125, z: '0.0%' }, { t: 'n', v: serial(2028, 1, 1), z: 'yyyy-mm-dd' },
   { t: 'n', v: serial(2027, 6, 30), z: 'yyyy"年"m"月"d"日"' }, { t: 'n', v: 0.75, z: 'hh:mm' },
   { t: 'n', v: 6901234567892 }, '  前后有空格  ', { t: 'b', v: true }],
  [{ t: 's', v: '000124' }, '螺母 & 垫片 <M3>', { t: 'n', v: -12, z: '#,##0;[Red]-#,##0' }, { t: 'n', v: -0.5, z: '#,##0.00' },
   { t: 'n', v: 1, z: '0%' }, { t: 'n', v: serial(2030, 12, 31), z: 'd-mmm-yy' },
   { t: 'n', v: serial(2027, 1, 2), z: 'mmmm d, yyyy' }, { t: 'n', v: 0.5 + 1 / 86400, z: 'h:mm:ss AM/PM' },
   { t: 's', v: '09506000134352' }, '', { t: 'b', v: false }],
  [{ t: 'n', v: 1e5 }, 'Ünïcödé — 中文', { t: 'n', v: 0.1 + 0.2 }, { t: 'n', v: 1234567.891, z: '"¥"#,##0.00' },
   { t: 'n', v: 0.000123, z: '0.00E+00' }, { t: 'n', v: serial(2028, 2, 29), z: 'dd/mm/yyyy' },
   { t: 'n', v: serial(2028, 3, 1), z: 'yyyy/m/d' }, { t: 'n', v: 1.25, z: '[h]:mm' },
   { t: 'n', v: 12345678901 }, '"引号"', { t: 'n', v: 42, z: '"No."000' }],
];
const ws = {};
rows.forEach((r, i) => r.forEach((c, j) => {
  ws[XLSX.utils.encode_cell({ r: i, c: j })] = typeof c === 'object' ? c : { t: 's', v: c };
}));
ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: rows[0].length - 1 } });
const ws2 = XLSX.utils.aoa_to_sheet([['Key', 'Qty'], ['B-1', 3], ['B-2', 4]]);
writeFileSync(join(T, 'src.xlsx'), XLSX.write({ SheetNames: ['物料', '第二页'], Sheets: { 物料: ws, 第二页: ws2 } },
  { type: 'buffer', bookType: 'xlsx' }));

const so = (args) => execFileSync('soffice', ['--headless', '--norestore', `-env:UserInstallation=file://${T}/profile`, ...args],
  { stdio: 'inherit', env: { ...process.env, LANG: 'en_US.UTF-8' } });
so(['--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', join(T, 'lo'), join(T, 'src.xlsx')]);
copyFileSync(join(T, 'lo', 'src.xlsx'), join(HERE, 'libreoffice.xlsx'));
// CSV：逗号分隔、双引号、UTF-8（76）、第 1 行开始、按显示文本（第 9 项 true）、只导出第一个 sheet
so(['--convert-to', 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,true,false,false', '--outdir', join(T, 'csv'),
    join(HERE, 'libreoffice.xlsx')]);
copyFileSync(join(T, 'csv', 'libreoffice.csv'), join(HERE, 'libreoffice.csv'));
so(['--convert-to', 'xls:MS Excel 97', '--outdir', join(T, 'xls'), join(T, 'src.xlsx')]);
copyFileSync(join(T, 'xls', 'src.xls'), join(HERE, 'libreoffice.xls'));
rmSync(T, { recursive: true, force: true });
console.log('已生成 test/fixtures/libreoffice.{xlsx,csv,xls}');
