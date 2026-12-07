/* =====================================================================
   数字格式（显示文本）对照测试：页面自己的 formatNumber ↔ SheetJS 的 SSF
   ---------------------------------------------------------------------
   页面不再内联 SheetJS（#13），xlsx 单元格「看起来的样子」由数据解析模块自己按格式代码算。
   这里拿 SheetJS 的 SSF（npm ci 安装的开发依赖）做独立对照：常用格式 × 固定取值 + 4 万个
   随机数，结果必须逐字相同。

   少数情形两者有意不同——页面按 Excel 的规则，SSF 在这些地方与 Excel 不一致：
   · 四舍五入在 15 位有效数字的十进制表示上做（Excel 显示 9.995 → 10.00，SSF 按二进制给 9.99）；
   · 负数的 .5 远离零舍入（-0.5 → -1）；舍入成 0 的负数显示 -0（Excel 的「负零」）；
   · 工程记数法（##0.0E+0）尾数进位时 SSF 的结果是错的（9.96 → 1.0E-2），Excel 是 10.0E+0；
   · 下表逐条写明期望值，断言的是 Excel 的显示。

   运行：  node test/numfmt.test.mjs      （需要先 npm ci）
   ===================================================================== */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as XLSX from '@e965/xlsx';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const D = new Function(readFileSync(join(ROOT, 'src', 'data.js'), 'utf8') + '\nreturn QRPData;')();
const ssf = (z, v) => XLSX.SSF.format(z === 'm/d/yy' ? 'yyyy-mm-dd' : z, v);   // 14 号短日期统一成 yyyy-mm-dd

let pass = 0, fail = 0;
const bad = (msg) => { fail++; if (fail <= 40) console.log('  FAIL:', msg); };

// Excel 的显示（与 SSF 不同、按 Excel 断言）
const EXCEL = [
  ['0.00', 9.995, '10.00'], ['#,##0.00;[Red](#,##0.00)', -9.995, '(10.00)'], ['0', -0.5, '-1'], ['0', -1234.5, '-1235'],
  ['0', -0.0004, '-0'], ['0.00', -0.0004, '-0.00'], ['0%', -0.000004, '-0%'], ['#', -0.5, '-1'],
  ['00.00', 1, '01.00'], ['000-0000', -123, '-000-0123'], ['#.##', -0.5, '-.5'], ['##0.0E+0', 99999.999, '100.0E+3'],
  ['0.00E-00', 1, '1.00E00'], ['General"件"', 12, '12件'], ['# ?/?', 0.3, ' 2/7'], ['# ??/??', 3.14159265358979, '3 14/99'],
  ['?/16', 0.5, '8/16'], ['yyyy-mm-dd', -1, ''],
  // 工程记数法里尾数四舍五入进位（SSF 在这里给出 1.0E-2 之类明显错误的结果）
  ['##0.0E+0', 9.96, '10.0E+0'], ['##0.0E+0', 0.00996, '10.0E-3'], ['##0.0E+0', -9977.4, '-10.0E+3'],
];
for (const [z, v, want] of EXCEL) {
  const got = D.formatNumber(z, v, false);
  if (got === want) pass++; else bad(`Excel 规则 ${z} ${v}：得到 ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`);
}

// 与 SSF 逐字相同的部分
const FORMATS = ['General', '0', '0.00', '#,##0', '#,##0.00', '0%', '0.00%', '0.00E+00', '##0.0E+0', '000000', '"No."000',
  '#,##0 ;(#,##0)', '#,##0.00;[Red](#,##0.00)', '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)', '"$"#,##0.00_);\\("$"#,##0.00\\)', '[$¥-804]#,##0.00',
  '#,##0.00 "元"', '0.0', '0.000', '#,##0.000', '0,', '#,##0,"K"', '0.0%', '0.00;-0.00;"-"', '[Blue]#,##0;[Red]-#,##0',
  'm/d/yy', 'yyyy-mm-dd', 'd-mmm-yy', 'd-mmm', 'mmm-yy', 'h:mm AM/PM', 'h:mm:ss AM/PM', 'h:mm', 'h:mm:ss', 'm/d/yy h:mm',
  'mm:ss', '[h]:mm:ss', 'mmss.0', 'yyyy"年"m"月"d"日"', 'yyyy/m/d', 'yyyy/m/d h:mm', 'dddd, mmmm d, yyyy',
  'yyyy-mm-dd hh:mm:ss', 'dd/mm/yyyy', 'yyyymmdd', 'mmmmm', 'ddd', 'hh:mm:ss.00', '"上午/下午 "hh"時"mm"分"ss"秒 "',
  '[$-409]mmmm d, yyyy', 'yy/mm/dd', '[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', '0.00_);[Red]\\(0.00\\)', '#,##0;\\-#,##0'];

// SSF 与 Excel 可能不同的取值：舍入恰好落在 5 上、舍入后的负零
function excelOnly(z, v, got) {
  const s = Math.abs(v).toPrecision(15).replace(/0+$/, '').replace(/\.$/, '');
  return /5$/.test(s) || /^-0[.0%]*$|^-0\.0+E/.test(got) || (v < 0 && /^[#0]$/.test(z)) ||
         (z === '##0.0E+0' && /^-?10{1,2}\.0E/.test(got));
}

let seed = 20261207;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const values = [0, 1, -1, 123, -123, 1234.5, 0.12, 0.001234, 12345678, 1234567.891, 0.1 + 0.2, 46753, 46753.75,
  1e-7, 123456789012, 6901234567892, 0.999, 3.14159265358979, 1 / 3, 2 / 3, 45291.123456, 1000000, 12.345, 59, 60, 61];
for (let i = 0; i < 40000; i++) {
  const mag = Math.pow(10, Math.floor(rnd() * 14) - 6);
  let v = Math.round(rnd() * mag * 1e6) / 1e6 * (rnd() < 0.2 ? -1 : 1);
  if (rnd() < 0.3) v = Math.floor(rnd() * 80000) + Math.round(rnd() * 86400) / 86400;
  values.push(v);
}
let compared = 0, skipped = 0;
for (const v of values) {
  for (const z of FORMATS) {
    const isDate = D.isDateFmt(z);
    if (isDate && v < 0) continue;
    const got = D.formatNumber(z, v, false), want = ssf(z, v);
    if (got === want) { pass++; compared++; continue; }
    if (excelOnly(z, v, got)) { skipped++; continue; }
    bad(`${z}  ${v}：得到 ${JSON.stringify(got)}，SSF ${JSON.stringify(want)}`);
  }
}
// 日期格式的判断
for (const z of [...FORMATS, '[Red]0.00', '0.00E+00', '@', 'General', '[h]:mm', '"d"0', '\\d0', 'yyyy"年"']) {
  if (D.isDateFmt(z) === XLSX.SSF.is_date(z)) pass++; else bad(`isDateFmt(${z})：得到 ${D.isDateFmt(z)}，SSF ${XLSX.SSF.is_date(z)}`);
}
// 1904 日期系统
if (D.formatNumber('yyyy-mm-dd', 45291, true) === '2028-01-01') pass++; else bad('1904 日期系统');

console.log(`\n对照 ${compared} 组与 SSF 逐字相同，${skipped} 组属于上面说明的舍入差异（按 Excel 规则，不比较）`);
console.log('---------------------------------------------');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
