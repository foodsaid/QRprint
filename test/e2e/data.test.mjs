/* 端到端：码里的内容 = 表格里看到的内容（真实的文件上传与 DOM 渲染） */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, ROOT, serve, openApp, load, labels, rerender, pick, xlsxBook, xlsxRows, serial } from './helpers.mjs';

let browser, srv, page;
before(async () => { browser = await launch(); srv = await serve(); });
after(async () => { await browser?.close(); await srv?.close(); });
test.beforeEach(async () => { page = await openApp(browser, srv.url); });
test.afterEach(async () => {
  assert.deepEqual(page.qrp.errors, [], '控制台不应有报错');
  await page.close();
});

test('CSV：000123、1E5、20 位编号、日期原样进码', async () => {
  const st = await load(page, 'a.csv', 'Key,Desc\n000123,a\n1E5,b\n12345678901234567890,c\n2028-01-01,d\n');
  assert.equal(st.kind, 'ok', st.text);
  const want = ['000123', '1E5', '12345678901234567890', '2028-01-01'];
  const ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), want);
  assert.deepEqual(ls.map((l) => l.t1), want);
});

test('xlsx：数字格式、常规长整数、日期按显示文本；合计与数值筛选用原值', async () => {
  const buf = xlsxBook({
    A1: 'Key', B1: 'Amount', C1: 'Rate',
    A2: { t: 'n', v: 123, z: '000000' },  B2: { t: 'n', v: 1234.5, z: '#,##0.00' }, C2: { t: 'n', v: 0.12, z: '0%' },
    A3: { t: 'n', v: 6901234567892 },     B3: { t: 'n', v: 10, z: '#,##0.00' },     C3: { t: 'n', v: 0.05, z: '0%' },
    A4: { t: 'n', v: serial(2028, 1, 1), z: 'yyyy-mm-dd' }, B4: { t: 'n', v: 1, z: '#,##0.00' }, C4: { t: 'n', v: 0.5, z: '0%' },
    A5: { t: 'n', v: 123, z: '000000' },  B5: { t: 'n', v: 1000, z: '#,##0.00' },  C5: { t: 'n', v: 0.12, z: '0%' },
  });
  const st = await load(page, 'b.xlsx', buf);
  assert.equal(st.kind, 'ok', st.text);
  // 没勾选其它字段时按 Key 去重，两行 000123 合成一枚
  let ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), ['000123', '6901234567892', '2028-01-01']);

  // 勾选 Amount、Rate 印在标签上：显示的是格式化后的文本（勾选的字段参与去重，于是两行 000123 分开）
  await page.locator('#fieldBox label', { hasText: 'Amount' }).locator('input').check();
  await page.locator('#fieldBox label', { hasText: 'Rate' }).locator('input').check();
  ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), ['000123', '6901234567892', '2028-01-01', '000123']);
  assert.equal(ls[0].t2, '1,234.50');
  assert.equal(ls[3].t2, '1,000.00');
  assert.deepEqual(ls[0].t3, ['12%']);

  // 合计：两行 000123 合并，Amount 按原值相加
  await page.selectOption('#sumField', 'Amount');
  ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), ['000123', '6901234567892', '2028-01-01']);
  assert.equal(ls[0].t2, '2234.5');

  // 数值筛选：Rate > 0.1（显示是 12%，比的是原值 0.12）
  await page.selectOption('#nField', 'Rate');
  await page.selectOption('#nOp', 'gt');
  await page.fill('#nValue', '0.1');
  await rerender(page);
  ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), ['000123', '2028-01-01']);
});

test('Key 超过 300 字符：状态栏提示，标签显示错误，不出码', async () => {
  const long = 'X'.repeat(301);
  const st = await load(page, 'c.csv', `Key,Desc\nOK1,a\n${long},b\n`);
  assert.equal(st.kind, 'warn');
  assert.match(st.text, /1 行 Key 超过 300 字符/);
  const ls = await labels(page);
  assert.equal(ls[0].alt, 'OK1');
  assert.equal(ls[1].alt, null, '超长 Key 不应出码');
  assert.match(ls[1].bad, /Key 超过 300 字符/);
});

test('GS1：中文日期格式可用；同一 GTIN 不同批号各印一枚；超长 Key 报错', async () => {
  const cn = 'yyyy"年"m"月"d"日"';
  const buf = xlsxBook({
    A1: 'Key', B1: '批号', C1: '有效期',
    A2: '09506000134352', B2: 'L1', C2: { t: 'n', v: serial(2027, 12, 31), z: cn },
    A3: '09506000134352', B3: 'L2', C3: { t: 'n', v: serial(2028, 6, 30), z: cn },
    A4: '9'.repeat(301),  B4: 'L3', C4: { t: 'n', v: serial(2028, 6, 30), z: cn },
  });
  await load(page, 'g.xlsx', buf);
  await pick(page, 'sym', 'gs1');
  assert.equal(await page.inputValue('#gs1_batch'), '批号', '批号列应自动选好');
  assert.equal(await page.inputValue('#gs1_expiry'), '有效期', '有效期列应自动选好');
  if (!(await page.inputValue('#gs1_gtin'))) {
    await page.selectOption('#gs1_gtin', { index: 1 });
  }
  await rerender(page);
  const ls = await labels(page);
  assert.equal(ls.length, 3, '同一 GTIN 的不同批号不能被去重合并');
  // GS1 模式下码里是所选列拼成的 GS1 数据，标签上印的人可读文字与之一一对应
  assert.ok(ls[0].alt !== null && ls[1].alt !== null, '前两行应出码');
  assert.ok(ls[0].t3.includes('(01)09506000134352(17)271231(10)L1'), JSON.stringify(ls[0].t3));
  assert.ok(ls[1].t3.includes('(01)09506000134352(17)280630(10)L2'), JSON.stringify(ls[1].t3));
  assert.equal(ls[2].alt, null);
  assert.match(ls[2].bad, /Key 超过 300 字符/);
});

test('xlsx：纯文本表头也能读（aoa）', async () => {
  const st = await load(page, 'd.xlsx', xlsxRows([['物料号', '品名'], ['A-1', '螺丝'], ['A-2', '螺母']]));
  assert.equal(st.kind, 'ok', st.text);
  const ls = await labels(page);
  assert.deepEqual(ls.map((l) => [l.alt, l.t2]), [['A-1', '螺丝'], ['A-2', '螺母']]);
});

test('LibreOffice 写出的 xlsx 照常读取；.xls 明确提示另存为 xlsx', async () => {
  const fx = (f) => readFileSync(join(ROOT, 'test', 'fixtures', f));
  let st = await load(page, 'libreoffice.xlsx', fx('libreoffice.xlsx'));
  assert.equal(st.kind, 'ok', st.text);
  assert.equal(st.text, '已读取 5 行');
  const ls = await labels(page);
  assert.deepEqual(ls.map((l) => l.alt), ['000123', '000124', '100000', 'B-1', 'B-2']);
  assert.deepEqual(ls.map((l) => l.t2), ['螺丝 M3', '螺母 & 垫片 <M3>', 'Ünïcödé — 中文', undefined, undefined].map((x) => x ?? null));
  st = await load(page, 'old.xls', fx('libreoffice.xls'));
  assert.equal(st.kind, 'err');
  assert.match(st.text, /不支持 \.xls.*另存为」\.xlsx/);
});
