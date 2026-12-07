/* =====================================================================
   数据解析模块（QRPData）的离线验证
   ---------------------------------------------------------------------
   直接读 ../src/data.js（构建进 index.html 的同一份源码）来跑；测试用的 xlsx 由 SheetJS 当场生成
   （需要先 npm ci）。
   另外核对 index.html 里确实是这份 src/data.js（冒烟，完整的产物一致性由 node build.mjs --check 保证）。

   运行：  node test/data.test.mjs
   除 Node 本身外没有任何依赖。全部通过时退出码为 0。

   这里守的是「码里的内容必须和表格里看到的一模一样」：
   CSV 的 000123 / 1E5 / 20 位编号 / 日期必须原样，xlsx 的格式化数字与日期按显示文本，
   Key 超长必须报错而不是截断后照样出码；外加文件类型白名单与各项上限。
   ===================================================================== */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
// 测试用的 xlsx 由 SheetJS 生成（npm ci 安装的开发依赖）：与页面里的解析器是两套独立实现，
// 用它造文件，才能验证解析器读出来的就是表格里的样子
import * as XLSX from '@e965/xlsx';
import { xlsxParts, xlsxBomb } from './zip.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(ROOT, p), 'utf8');
const DATA_SRC = src('src/data.js');
// 数据模块不许碰 DOM：这里求值时根本没有 document / window。解压用 Node 自带的 DecompressionStream
const D = new Function(DATA_SRC + '\nreturn QRPData;')();

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) pass++;
  else { fail++; console.log('  FAIL:', name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });
const throws = (name, fn, re) => {
  try { fn(); ok(name, false, 'did not throw'); }
  catch (e) { ok(name, re.test(e.message), e.message); }
};
const rejects = async (name, fn, re) => {
  try { await fn(); ok(name, false, 'did not reject'); }
  catch (e) { ok(name, re.test(e.message), e.message); }
};
const section = (s) => console.log('\n=== ' + s + ' ===');

section('index.html 冒烟');
ok('index.html 里的数据解析模块就是 src/data.js', src('index.html').includes('<script>\n' + DATA_SRC + '</script>'));

const enc = (s) => new TextEncoder().encode(s);
const csvTable = async (s, lang) => D.buildTable((await D.readFile(enc(s), lang)).grids);
const items = (t) => t.rows.map((r) => r.item);

function book(cells, bookType = 'xlsx') {
  const ws = {};
  let maxR = 0, maxC = 0;
  for (const [addr, cell] of Object.entries(cells)) {
    ws[addr] = cell;
    const p = XLSX.utils.decode_cell(addr);
    maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c);
  }
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
  return new Uint8Array(XLSX.write({ SheetNames: ['S'], Sheets: { S: ws } }, { type: 'array', bookType }));
}

/* ------------------------------------------------ P0：CSV 原样保留 */
section('CSV 一律按文本读');
{
  const t = (await csvTable('Key,Date,Qty\n000123,2028-01-01,5\n1E5,2028/1/2,6\n12345678901234567890,1-Mar,7\n0x1F,TRUE,1e3\n'));
  eq('Key 原样', items(t), ['000123', '1E5', '12345678901234567890', '0x1F']);
  eq('日期原样', t.rows.map((r) => r.v.Date), ['2028-01-01', '2028/1/2', '1-Mar', 'TRUE']);
  eq('数量原样', t.rows.map((r) => r.v.Qty), ['5', '6', '7', '1e3']);
  ok('数量列仍识别为数值', t.cols.find((c) => c.name === 'Qty').isNum);
  eq('数值运算按文本解析', t.rows.map((r) => D.numOf(r, { name: 'Qty' })), [5, 6, 7, 1000]);
  ok('CSV 无 Key 数值原值', t.rows.every((r) => r.kn === undefined));
}

section('CSV 解析细节（RFC 4180）');
{
  const p = (s) => D.parseCSV(s).rows;
  eq('引号与转义', p('a,"b,c","d""e"\n'), [['a', 'b,c', 'd"e']]);
  eq('引号内换行', p('a,"x\ny"\nb,c'), [['a', 'x\ny'], ['b', 'c']]);
  eq('CRLF', p('a,b\r\nc,d\r\n'), [['a', 'b'], ['c', 'd']]);
  eq('CR', p('a,b\rc,d'), [['a', 'b'], ['c', 'd']]);
  eq('分号分隔（欧洲版 Excel）', p('Key;Desc\nA,1;x\n'), [['Key', 'Desc'], ['A,1', 'x']]);
  eq('Tab 分隔', p('Key\tDesc\nA\tx'), [['Key', 'Desc'], ['A', 'x']]);
  eq('sep= 指令', p('sep=;\nKey;D,x\n'), [['Key', 'D,x']]);
  eq('末尾空字段', p('a,b,\n'), [['a', 'b', '']]);
  eq('空行保留为空行', p('a\n\nb\n'), [['a'], [''], ['b']]);
  eq('未闭合引号读到结尾', p('a,"bc'), [['a', 'bc']]);
  eq('引号后的杂字符接上', p('"ab"c,d'), [['abc', 'd']]);
  eq('字段中间的引号是普通字符', p('a"b,c'), [['a"b', 'c']]);
  const wide = D.parseCSV(Array.from({ length: 300 }, (_, i) => 'c' + i).join(',') + '\n');
  ok('超过 256 列截断并标记', wide.rows[0].length === 256 && wide.hit);
  const many = D.parseCSV('k\n' + 'x\n'.repeat(1000), 100);
  ok('单元格预算截断并标记', many.rows.length === 100 && many.hit, many.rows.length);
  const huge = D.parseCSV('Key\n' + 'Z'.repeat(100000) + '\n');
  ok('超长字段在解析阶段就被限长', huge.rows[1][0].length === 301, huge.rows[1][0].length);
}

section('文本编码');
{
  const gbk = new Uint8Array([0x4B, 0x65, 0x79, 0x0A, 0xD6, 0xD0, 0xCE, 0xC4, 0x0A]); // "Key\n中文\n"（GBK）
  const z = (await D.readFile(gbk, 'zh-CN'));
  eq('中文环境无 BOM 非 UTF-8 → GBK', [z.enc, z.grids[0].text[1][0]], ['gbk', '中文']);
  const w = (await D.readFile(gbk, 'en-US'));
  eq('其他环境 → Windows-1252', w.enc, 'windows-1252');
  eq('UTF-8 无 BOM', D.decodeText(enc('Key\n中文'), 'en').text, 'Key\n中文');
  eq('UTF-8 BOM 去掉 BOM', D.decodeText(new Uint8Array([0xEF, 0xBB, 0xBF, ...enc('Key')]), 'en').text, 'Key');
  const u16 = new Uint8Array([0xFF, 0xFE, 0x4B, 0, 0x65, 0, 0x79, 0, 0x09, 0, 0x2D, 0x4E, 0x0A, 0]);
  const t16 = D.buildTable((await D.readFile(u16, 'en')).grids);
  eq('UTF-16LE BOM（Excel「Unicode 文本」）', (await D.readFile(u16, 'en')).grids[0].text, [['Key', '中']]);
  ok('UTF-16 仅表头无数据行', t16.rows.length === 0);
  await rejects('含 NUL 的二进制拒绝', () => D.readFile(new Uint8Array([0x41, 0, 0x42]), 'en'), /不是文本表格/);
}

/* ------------------------------------------------ P1：文件类型白名单 */
section('文件类型白名单');
{
  const x = book({ A1: { t: 's', v: 'Key' }, A2: { t: 's', v: 'A' } });
  eq('xlsx 放行', D.sniff(x), 'zip');
  ok('xlsx 中央目录可读', D.zipNames(x).includes('[Content_Types].xml'));
  eq('xls（OLE）放行', D.sniff(book({ A1: { t: 's', v: 'Key' } }, 'biff8')), 'ole');
  throws('ODS 拒绝', () => D.sniff(book({ A1: { t: 's', v: 'Key' } }, 'ods')), /ODS/);
  await rejects('HTML 表格拒绝', () => D.readFile(enc('<table><tr><td>Key</td></tr></table>'), 'en'), /网页/);
  await rejects('带空白前缀的 XML 拒绝', () => D.readFile(enc('\n  <?xml version="1.0"?><Workbook/>'), 'en'), /XML/);
  throws('损坏的 zip 拒绝', () => D.sniff(new Uint8Array([0x50, 0x4B, 0x03, 0x04, 1, 2, 3])), /损坏/);
  // 伪装：xlsx 里再塞一个 Numbers 的标志文件 → SheetJS 会转去 Numbers 解析器，必须拒绝
  {
    const cfbZip = XLSX.CFB.utils.cfb_new();
    const sheet = XLSX.read(x, { type: 'array' });
    const parts = XLSX.CFB.read(x, { type: 'array' });
    for (const name of XLSX.CFB.utils ? parts.FullPaths : []) {
      const f = XLSX.CFB.find(parts, name);
      if (f && f.type === 2) XLSX.CFB.utils.cfb_add(cfbZip, name.replace(/^Root Entry\//, ''), f.content);
    }
    XLSX.CFB.utils.cfb_add(cfbZip, 'Index/Document.iwa', new Uint8Array([1, 2, 3]));
    const bad = new Uint8Array(XLSX.CFB.write(cfbZip, { fileType: 'zip', type: 'array' }));
    ok('（构造的伪装文件确实是 zip）', D.zipNames(bad) && D.zipNames(bad).length > 3 && sheet);
    throws('含 Index/Document.iwa 的 zip 拒绝', () => D.sniff(bad), /Numbers/);
  }
  {
    const z = XLSX.CFB.utils.cfb_new();
    XLSX.CFB.utils.cfb_add(z, 'hello.txt', enc('hi'));
    throws('普通 zip 拒绝', () => D.sniff(new Uint8Array(XLSX.CFB.write(z, { fileType: 'zip', type: 'array' }))), /只支持/);
  }
}

/* ------------------------------------------- P0：xlsx 取显示文本 */
section('xlsx 取显示文本');
for (const bt of ['xlsx', 'biff8']) {
  if (bt === 'biff8') {      // 不再支持 .xls：明确提示另存为 xlsx（#13）
    await rejects('xls 提示另存为 xlsx', () => D.readFile(book({ A1: { t: 's', v: 'Key' }, A2: { t: 's', v: 'A' } }, bt), 'en'), /另存为」?\.xlsx/);
    continue;
  }
  const u8 = book({
    A1: { t: 's', v: 'Key' }, B1: { t: 's', v: 'Date' }, C1: { t: 's', v: 'Qty' }, D1: { t: 's', v: 'Flag' },
    A2: { t: 'n', v: 123, z: '000000' }, B2: { t: 'n', v: 46753, z: 'yyyy-mm-dd' }, C2: { t: 'n', v: 1234.5, z: '#,##0.00' }, D2: { t: 'b', v: true },
    A3: { t: 'n', v: 6901234567892 }, B3: { t: 'n', v: 46753, z: 'm/d/yy' }, C3: { t: 'n', v: 0.12, z: '0%' }, D3: { t: 'b', v: false },
    A4: { t: 's', v: '  007  ' }, B4: { t: 's', v: 'n/a' }, C4: { t: 'n', v: 0.1 + 0.2 },
    A5: { t: 'n', v: 12345678901234567890 },
  }, bt);
  const t = D.buildTable((await D.readFile(u8, 'en')).grids);
  eq(bt + ' Key：000000 格式 / 常规大整数 / 文本去空格 / 20 位数', items(t),
     ['000123', '6901234567892', '007', '12345678901234567000']);
  // m/d/yy 是 Excel 内置的 14 号「短日期」，在 Excel 里按系统区域显示，这里统一成 yyyy-mm-dd
  eq(bt + ' 日期按显示文本，不是序列号', t.rows.map((r) => r.v.Date).slice(0, 2), ['2028-01-01', '2028-01-01']);
  eq(bt + ' 数量按显示文本', t.rows.map((r) => r.v.Qty), ['1,234.50', '12%', '0.3', '']);
  eq(bt + ' 数量另存原值', t.rows.map((r) => D.numOf(r, { name: 'Qty' })).slice(0, 3), [1234.5, 0.12, 0.30000000000000004]);
  eq(bt + ' 布尔', t.rows.map((r) => r.v.Flag).slice(0, 2), ['TRUE', 'FALSE']);
  ok(bt + ' 百分比列仍是数值列', t.cols.find((c) => c.name === 'Qty').isNum);
  ok(bt + ' 日期列不是数值列', !t.cols.find((c) => c.name === 'Date').isNum);
  eq(bt + ' Key 数值原值', D.numOf(t.rows[0], { isKey: true }), 123);
}
{
  eq('cellText 常规整数用原值', D.cellText({ t: 'n', v: 123456789012, z: 'General', w: '1.23457E+11' }), { s: '123456789012', n: 123456789012 });
  eq('cellText 常规小数用显示文本', D.cellText({ t: 'n', v: 0.30000000000000004, z: 'General', w: '0.3' }).s, '0.3');
  eq('cellText 自定义格式用显示文本', D.cellText({ t: 'n', v: 5, z: '"No."000', w: 'No.005' }).s, 'No.005');
  eq('cellText 极大数走显示文本', D.cellText({ t: 'n', v: 1e22, z: 'General', w: '1E+22' }).s, '1E+22');
  eq('cellText 错误值', D.cellText({ t: 'e', v: 42, w: '#N/A' }).s, '#N/A');
  eq('cellText 空', D.cellText(undefined).s, '');
}

section('日期单元格另存 YYYY-MM-DD（GS1 用，不受显示格式与时区影响）');
{
  // 46753 = 2028-01-01（1900 日期系统）
  const fmts = ['yyyy-mm-dd', 'm/d/yy', 'yyyy"年"m"月"d"日"', 'd-mmm-yy', 'dddd, mmmm d, yyyy', 'yyyy/m/d h:mm'];
  const cells = { A1: { t: 's', v: 'Key' } };
  fmts.forEach((z, i) => {
    cells[XLSX.utils.encode_cell({ r: 0, c: i + 1 })] = { t: 's', v: 'D' + i };
    cells[XLSX.utils.encode_cell({ r: 1, c: i + 1 })] = { t: 'n', v: 46753.75, z };
  });
  cells.A2 = { t: 's', v: 'K1' };
  for (const bt of ['xlsx']) {               // .xls 已不再支持，见上
    const t = D.buildTable((await D.readFile(book(cells, bt), 'en')).grids);
    const r = t.rows[0];
    eq(bt + ' 各种日期格式都另存同一个 ISO 日期', fmts.map((_, i) => r.dt && r.dt['D' + i]), fmts.map(() => '2028-01-01'));
    eq(bt + ' 显示文本仍按单元格格式', [r.v.D0, r.v.D2], ['2028-01-01', '2028年1月1日']);
    ok(bt + ' 日期不进数值原值', !r.n || Object.keys(r.n).length === 0, r.n);
    ok(bt + ' 日期列不是数值列', t.cols.every((c) => !c.isNum));
  }
  eq('序列号 → ISO：2028-01-01', D.serialISO(46753), '2028-01-01');
  eq('序列号 → ISO：1900-03-01（Excel 的 1900-02-29 之后）', D.serialISO(61), '1900-03-01');
  eq('序列号 → ISO：1900-02-28', D.serialISO(59), '1900-02-28');
  eq('序列号 → ISO：1900-01-01', D.serialISO(1), '1900-01-01');
  eq('1904 日期系统：0 → 1904-01-01', D.serialISO(0, true), '1904-01-01');
  eq('1904 日期系统：45291 → 2028-01-01', D.serialISO(45291, true), '2028-01-01');
  {
    const wb = { SheetNames: ['S'], Sheets: { S: { A1: { t: 's', v: 'Key' }, B1: { t: 's', v: 'Exp' },
      A2: { t: 's', v: 'K' }, B2: { t: 'n', v: 45291, z: 'yyyy-mm-dd' }, '!ref': 'A1:B2' } },
      Workbook: { WBProps: { date1904: true } } };
    const u8 = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
    const t = D.buildTable((await D.readFile(u8, 'en')).grids);
    eq('1904 日期系统的工作簿按 1904 换算', [t.rows[0].dt.Exp, t.rows[0].v.Exp], ['2028-01-01', '2028-01-01']);
  }
  {
    const t = D.buildTable((await D.readFile(book({ A1: { t: 's', v: 'Exp' }, B1: { t: 's', v: 'X' },
      A2: { t: 'n', v: 46753, z: 'd-mmm-yy' }, B2: { t: 's', v: 'y' } }), 'en')).grids);
    eq('Key 是日期时另存 kdt', [t.rows[0].item, t.rows[0].kdt], ['1-Jan-28', '2028-01-01']);
  }
  const c = (await csvTable('Key,Exp\nA,2028-01-01\n'));
  ok('CSV 不另存日期（原样文本即可）', c.rows[0].dt === undefined && c.rows[0].v.Exp === '2028-01-01');
}

section('逐行独立（数值 / 日期原值不串行）');
{
  const t = D.buildTable((await D.readFile(book({
    A1: { t: 's', v: 'Key' }, B1: { t: 's', v: 'Q' }, C1: { t: 's', v: 'E' },
    A2: { t: 's', v: 'a' }, B2: { t: 'n', v: 1 }, C2: { t: 'n', v: 46753, z: 'yyyy-mm-dd' },
    A3: { t: 's', v: 'b' },                       C3: { t: 's', v: 'n/a' },
    A4: { t: 's', v: 'c' }, B4: { t: 'n', v: 3 },
  }), 'en')).grids);
  eq('数值原值逐行', t.rows.map((r) => r.n ? r.n.Q : null), [1, null, 3]);
  eq('日期逐行', t.rows.map((r) => r.dt ? r.dt.E : null), ['2028-01-01', null, null]);
}

section('Key 表头原文');
{
  eq('别名识别时取表头原文', (await csvTable('标题\n商品条码,品名\n6901234567892,x\n')).keyHeader, '商品条码');
  eq('退回第 1 列时也有表头', (await csvTable('甲,乙\nA,1\n')).keyHeader, '甲');
}

/* ------------------------------------------------ P0：Key 超长报错 */
section('Key 超过 300 字符：标错，不截断出码');
{
  const a = 'A'.repeat(301), b = 'A'.repeat(300) + 'B';
  const t = (await csvTable('Key,Desc\n' + a + ',x\n' + b + ',y\n' + 'A'.repeat(300) + ',z\nOK,w\n'));
  eq('超长行数', t.longKeys, 2);
  ok('超长行带错误', t.rows[0].err && t.rows[1].err && !t.rows[2].err && !t.rows[3].err);
  ok('正好 300 字符不算超长', t.rows[2].item.length === 300 && !t.rows[2].err);
  ok('错误行的 item 只用于显示', t.rows[0].item.length === 300);
  const x = D.buildTable((await D.readFile(book({ A1: { t: 's', v: 'Key' }, A2: { t: 's', v: 'Q'.repeat(5000) } }), 'en')).grids);
  ok('xlsx 同样标错', x.longKeys === 1 && x.rows[0].err);
}

/* ------------------------------------------------------ 表头与安全 */
section('表头识别与原型污染');
{
  const t = (await csvTable('标题行\n\n物料号,品名,__proto__,constructor\nA1,螺丝,p,q\n'));
  eq('跳过标题行找到别名表头', items(t), ['A1']);
  ok('品名默认勾选', t.cols.find((c) => c.name === '品名').isDesc);
  ok('__proto__ 列名照常存取', t.rows[0].v['__proto__'] === 'p' && Object.getPrototypeOf(t.rows[0].v) === null);
  ok('Object.prototype 未被污染', ({}).p === undefined && Object.prototype.q === undefined);
  const f = (await csvTable('X,Y\nA,1\nB,2\n'));
  ok('认不出表头退回第 1 列', f.keyFallback && items(f).join() === 'A,B');
  const h = (await csvTable('Key,' + 'H'.repeat(1000) + '\nA,1\n'));
  ok('超长表头截断到 300', h.cols[0].name.length === 300);
}

section('展开预算（所有 sheet 共用）');
{
  // 先正常写一个 50 个 sheet 的小文件，再把每个 sheet 的 <dimension> 改成 A1:XFD1048576
  // （SheetJS 的写入器会真的去遍历声明范围，不能直接让它写）
  const sheets = {}, names = [];
  for (let i = 0; i < 50; i++) {
    names.push('S' + i);
    sheets['S' + i] = { A1: { t: 's', v: 'Key' }, A2: { t: 's', v: 'x' + i }, '!ref': 'A1:A2' };
  }
  const small = XLSX.write({ SheetNames: names, Sheets: sheets }, { type: 'array', bookType: 'xlsx' });
  const zip = XLSX.CFB.read(new Uint8Array(small), { type: 'array' });
  let patched = 0;
  for (const p of zip.FullPaths) {
    if (!/worksheets\/sheet\d+\.xml$/.test(p)) continue;
    const f = XLSX.CFB.find(zip, p);
    const xml = new TextDecoder().decode(f.content).replace(/<dimension ref="[^"]*"/, '<dimension ref="A1:XFD1048576"');
    f.content = enc(xml); patched++;
  }
  const u8 = new Uint8Array(XLSX.CFB.write(zip, { fileType: 'zip', type: 'array' }));
  const t0 = Date.now();
  const r = (await D.readFile(u8, 'en'));
  const cells = r.grids.reduce((s, g) => s + g.cells, 0);
  ok('（构造成功：50 个 sheet 都声明了满额范围）', patched === 50 && r.grids.length >= 1, patched);
  ok('声明 50 × 170 亿格也只展开预算内', cells <= D.MAXCELLS && r.truncated, cells);
  ok('并且很快结束', Date.now() - t0 < 20000, Date.now() - t0);
  const t = D.buildTable(r.grids);
  ok('预算内的数据照常读出', t.rows.length >= 1 && t.rows[0].item === 'x0', t.rows.slice(0, 2));
}

section('xlsx 读取器：SheetJS 写不出来的写法');
{
  const tbl = async (u8) => D.buildTable((await D.readFile(new Uint8Array(u8), 'en')).grids);
  // 共享字符串：富文本拼接、注音（rPh）不算、实体与 _xHHHH_ 转义、保留首尾空格
  const sst = '<si><t>Key</t></si><si><r><t>A</t></r><r><rPr><b/></rPr><t xml:space="preserve">-1 </t></r>' +
    '<rPh sb="0" eb="1"><t>ア</t></rPh></si><si><t>x&amp;y&lt;z&#x4E2D;&#25991;_x000D_end_x005F_x0041_</t></si>';
  let t = await tbl(xlsxParts({ sst, sheets: [
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Name</t></is></c></row>' +
    '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="s"><v>2</v></c></row>'] }));
  eq('富文本拼接、注音不算', items(t), ['A-1']);
  eq('实体与 _xHHHH_ 转义', t.rows[0].v.Name, 'x&y<z中文\rend_x0041_');

  // 带命名空间前缀的标签（OpenXML SDK 常见）、没有 r 属性的行与单元格、公式缓存值、错误值、布尔、ISO 日期
  t = await tbl(xlsxParts({ prefix: 'x', sheets: [
    '<x:row><x:c t="inlineStr"><x:is><x:t>Key</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>F</x:t></x:is></x:c>' +
    '<x:c t="inlineStr"><x:is><x:t>E</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>B</x:t></x:is></x:c>' +
    '<x:c t="inlineStr"><x:is><x:t>D</x:t></x:is></x:c></x:row>' +
    '<x:row><x:c><x:v>42</x:v></x:c><x:c t="str"><x:f>A2&amp;"x"</x:f><x:v>42x</x:v></x:c><x:c t="e"><x:v>#N/A</x:v></x:c>' +
    '<x:c t="b"><x:v>1</x:v></x:c><x:c t="d"><x:v>2028-01-01T00:00:00</x:v></x:c></x:row>'] }));
  eq('前缀标签与无 r 属性', [items(t), t.rows[0].v.F, t.rows[0].v.E, t.rows[0].v.B], [['42'], '42x', '#N/A', 'TRUE']);
  eq('t="d" 的 ISO 日期', [t.rows[0].v.D, t.rows[0].dt && t.rows[0].dt.D], ['2028-01-01', '2028-01-01']);

  // 自定义格式（含 [>=…] 条件里的 > 号）、styles 里的 cellStyleXfs 不能算进 cellXfs、不压缩的 zip 条目
  const styles = '<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;No.&quot;000"/>' +
    '<numFmt numFmtId="165" formatCode="[&gt;=1000]#,##0;0.0"/></numFmts>' +
    '<cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs>' +
    '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="31"/></cellXfs>';
  t = await tbl(xlsxParts({ styles, sheets: [
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="B1" t="inlineStr"><is><t>Q</t></is></c>' +
    '<c r="C1" t="inlineStr"><is><t>R</t></is></c></row>' +
    '<row r="2"><c r="A2" s="1"><v>5</v></c><c r="B2" s="2"><v>1234</v></c><c r="C2" s="3"><v>46753</v></c></row>' +
    '<row r="3"><c r="A3" s="0"><v>7</v></c><c r="B3" s="2"><v>12</v></c><c r="C3" s="0"><v>1</v></c></row>'] }, { store: true }));
  eq('自定义格式与条件格式', [items(t), t.rows.map((r) => r.v.Q)], [['No.005', '7'], ['1,234', '12.0']]);
  eq('中文区域的日期（31 号）按 yyyy-mm-dd', t.rows[0].v.R, '2028-01-01');
  eq('Key 的数值原值', D.numOf(t.rows[0], { isKey: true }), 5);

  // 1904 日期系统写在 workbookPr 上；工作簿不在默认路径
  t = await tbl(xlsxParts({ date1904: true, wbPath: 'xl/book.xml', styles: '<cellXfs><xf numFmtId="0"/><xf numFmtId="15"/></cellXfs>',
    sheets: ['<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c></row><row r="2"><c r="A2" s="1"><v>45291</v></c></row>'] }));
  eq('1904 系统 + 非默认路径', [items(t), t.rows[0].kdt], [['1-Jan-28'], '2028-01-01']);
}

section('xlsx 读取器：拒绝与上限');
{
  const read = (u8, lim) => D.readFile(new Uint8Array(u8), 'en', lim);
  const one = ['<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c></row>'];
  await rejects('加密标志', () => read(xlsxParts({ sheets: one }, { flags: 1 })), /密码保护/);
  await rejects('xlsb', () => read(xlsxParts({ sheets: one, wbPath: 'xl/workbook.bin' })), /xlsb/);
  {
    // 老浏览器：没有 DecompressionStream（Firefox 112、Safari 16.3 及更早），
    // 或者有但不认 deflate-raw（Chrome / Edge 80–102，构造时抛 TypeError）
    const DS = globalThis.DecompressionStream;
    try {
      globalThis.DecompressionStream = undefined;
      await rejects('浏览器没有 DecompressionStream', () => read(xlsxParts({ sheets: one })), /浏览器版本过旧/);
      globalThis.DecompressionStream = function (f) {
        if (f === 'deflate-raw') throw new TypeError('Unsupported compression format');
        return new DS(f);
      };
      await rejects('浏览器不支持 deflate-raw', () => read(xlsxParts({ sheets: one })), /浏览器版本过旧/);
    } finally { globalThis.DecompressionStream = DS; }
  }
  await rejects('解压后超过上限（压缩炸弹）', () => read(xlsxBomb(12), { maxUnzip: 8 * 1048576 }), /解压后超过 8 MB/);
  await rejects('上限只能调低', () => read(xlsxBomb(1), { maxUnzip: 1e15 }).then(() => { throw new Error('ok-not-raised'); }), /ok-not-raised/);
  const bad = new Uint8Array(xlsxParts({ sheets: one }));
  const at = Buffer.from(bad).indexOf(Buffer.from('xl/worksheets/sheet1.xml')) + 'xl/worksheets/sheet1.xml'.length;
  for (let i = at + 2; i < at + 12; i++) bad[i] ^= 0xFF;            // 破坏第一个工作表的压缩数据
  await rejects('压缩数据损坏', () => read(bad), /损坏/);
  const many = '<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c></row>' +
    Array.from({ length: 300 }, (_, i) => `<row r="${i + 2}"><c r="A${i + 2}"><v>${i}</v></c></row>`).join('');
  const r = await read(xlsxParts({ sheets: [many, many] }));
  ok('两个 sheet 都读到', r.grids.length === 2 && r.grids[1].text.length === 301 && !r.truncated);
}

section('真实软件导出的样本（test/fixtures/：xlsx 与同名的「按显示文本」CSV 对照）');
{
  // 每个 name.xlsx 配一个 name.csv：用同一个软件把这个 xlsx 另存为 CSV（Excel 的「CSV UTF-8」、
  // WPS / LibreOffice 的 CSV 都是按显示文本导出），第一个 sheet 读出来的文字必须与 CSV 逐格相同。
  // 例外：14 号「短日期」页面统一显示成 yyyy-mm-dd，CSV 里是本机区域格式，只核对年月日相同。
  const dir = join(ROOT, 'test', 'fixtures');
  const names = readdirSync(dir).filter((f) => /\.xlsx$/.test(f) && existsSync(join(dir, f.replace(/\.xlsx$/, '.csv'))));
  ok('（至少有一个样本）', names.length >= 1, names);
  for (const f of names) {
    const r = await D.readFile(new Uint8Array(readFileSync(join(dir, f))), 'en');
    const csv = D.parseCSV(D.decodeText(new Uint8Array(readFileSync(join(dir, f.replace(/\.xlsx$/, '.csv')))), 'en').text).rows;
    const g = r.grids[0];
    let diff = [];
    for (let i = 0; i < Math.max(csv.length, g.text.length); i++) {
      for (let j = 0; j < Math.max((csv[i] || []).length, (g.text[i] || []).length); j++) {
        const want = ((csv[i] || [])[j] || '').trim(), got = (g.text[i] || [])[j] || '';
        if (got === want) continue;
        const iso = g.dat[i] && g.dat[i][j];
        if (iso && got === iso) {
          const [y, m, d] = iso.split('-').map(Number), nums = (want.match(/\d+/g) || []).map(Number);
          if (nums.includes(d) && nums.includes(m) && (nums.includes(y) || nums.includes(y % 100))) continue;
        }
        diff.push(`${XLSX.utils.encode_cell({ r: i, c: j })} 得到 ${JSON.stringify(got)}，表格里是 ${JSON.stringify(want)}`);
      }
    }
    ok(f + ' 与 CSV（显示文本）逐格相同', diff.length === 0, diff.slice(0, 8));
  }
  for (const f of readdirSync(dir).filter((x) => /\.xls$/.test(x))) {
    await rejects(f + '：.xls 提示另存为 xlsx', () => D.readFile(new Uint8Array(readFileSync(join(dir, f))), 'en'), /另存为」\.xlsx/);
  }
}

section('Worker 传回的结果（结构化克隆后恢复无原型字典）');
{
  const t = (await D.parse(enc('Key,constructor,toString\nA,1,x\n'), 'en'));
  eq('parse 带上编码与截断标记', [t.enc, t.truncated], ['utf-8', false]);
  const c = structuredClone(t);
  ok('克隆后变成普通对象（这正是要修的问题）', Object.getPrototypeOf(c.rows[0].v) === Object.prototype);
  D.revive(c);
  ok('revive 后是无原型字典', Object.getPrototypeOf(c.rows[0].v) === null);
  eq('取值不变', [c.rows[0].v.constructor, c.rows[0].v.toString], ['1', 'x']);
  ok('不存在的列取到 undefined 而不是原型上的函数', c.rows[0].v.hasOwnProperty === undefined);
  const x = (await D.parse(new Uint8Array(book({ A1: { t: 's', v: 'Key' }, B1: { t: 's', v: 'Q' }, A2: { t: 's', v: 'K' },
                                          B2: { t: 'n', v: 5, z: '0.0' } })), 'en'));
  const y = D.revive(structuredClone(x));
  ok('数值与日期字典也恢复', Object.getPrototypeOf(y.rows[0].n) === null && y.rows[0].n.Q === 5 && y.rows[0].v.Q === '5.0');
}

console.log('\n---------------------------------------------');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
