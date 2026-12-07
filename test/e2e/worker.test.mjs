/* 端到端：文件解析在 Web Worker 里进行（界面不冻结、可取消、超时终止、不支持时退回主线程） */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { launch, serve, openApp, load, labels, status, xlsxBomb, XLSX, ROOT } from './helpers.mjs';

let browser, srv;
before(async () => { browser = await launch(); srv = await serve(); });
after(async () => { await browser?.close(); await srv?.close(); });

// 记录页面创建与结束的 Worker
function trackWorkers(page) {
  const t = { created: 0, closed: 0 };
  page.on('worker', (w) => { t.created++; w.on('close', () => { t.closed++; }); });
  return t;
}
// Worker 正忙时 terminate 之后要等它真正退出（close 事件），最多等 15 秒
async function closedWithin(w, n = 1, ms = 15000) {
  const t0 = Date.now();
  while (w.closed < n && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  return w.closed >= n ? Date.now() - t0 : -1;
}
async function startUpload(page, name, buf) {
  await page.setInputFiles('#file', { name, mimeType: 'application/octet-stream', buffer: buf });
}

test('解析在 Worker 里完成，完成后 Worker 结束', async () => {
  const page = await openApp(browser, srv.url);
  const w = trackWorkers(page);
  const st = await load(page, 'a.csv', 'Key\nA1\nA2\n');
  assert.equal(st.kind, 'ok', st.text);
  assert.equal(w.created, 1, '应创建一个解析 Worker');
  assert.ok(await closedWithin(w) >= 0, '解析完应终止 Worker');
  assert.deepEqual((await labels(page)).map((l) => l.alt), ['A1', 'A2']);
  assert.deepEqual(page.qrp.errors, []);
  await page.close();
});

test('解析期间界面可操作，显示「正在解析…」并可取消', async () => {
  const page = await openApp(browser, srv.url);
  await load(page, 'first.csv', 'Key\nOLD1\n');
  const w = trackWorkers(page);
  await startUpload(page, 'bomb.xlsx', xlsxBomb(100));
  await page.waitForSelector('#cancelParse:not(.hide)');
  assert.equal((await status(page)).text, '正在解析…');
  // 主线程没被占住：页面脚本能立刻响应，界面控件照常可用
  const t0 = Date.now();
  await page.evaluate(() => 1);
  await page.click('#themeBtn');
  assert.ok(Date.now() - t0 < 1000, '解析期间界面应能响应');
  await page.click('#cancelParse');
  const st = await status(page);
  assert.match(st.text, /已取消解析，仍显示之前载入的表格/);
  assert.equal(await page.isVisible('#cancelParse'), false);
  const ms = await closedWithin(w);
  console.log(`    取消后 Worker 退出用时 ${ms} ms`);
  assert.equal(w.created, 1); assert.ok(ms >= 0, '取消后 Worker 应被终止（内存随之释放）');
  assert.deepEqual((await labels(page)).map((l) => l.alt), ['OLD1'], '之前的表格保持不变');
  assert.deepEqual(page.qrp.errors, []);
  await page.close();
});

test('超时：30 秒后终止 Worker，提示文件过于复杂', async () => {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();                  // 假时钟：不用真等 30 秒
  await page.goto(srv.url);
  await page.waitForSelector('#stage .empty');
  const w = trackWorkers(page);
  await startUpload(page, 'bomb.xlsx', xlsxBomb(100));
  await page.waitForSelector('#cancelParse:not(.hide)');
  await page.clock.fastForward(29000);
  assert.equal((await status(page)).text, '正在解析…', '没到 30 秒不应终止');
  await page.clock.fastForward(2000);
  const st = await status(page);
  assert.equal(st.kind, 'err');
  assert.match(st.text, /解析超过 30 秒，已停止/);
  assert.ok(await closedWithin(w) >= 0, '超时后 Worker 应被终止');
  assert.deepEqual(errors, []);
  await page.close();
});

test('浏览器不支持 Worker 时退回主线程解析', async () => {
  const page = await browser.newPage();
  await page.addInitScript(() => { window.Worker = undefined; });
  const w = trackWorkers(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(srv.url);
  await page.waitForSelector('#stage .empty');
  const st = await load(page, 'a.csv', 'Key\n000123\n');
  assert.equal(st.kind, 'ok', st.text);
  assert.equal(w.created, 0);
  assert.deepEqual((await labels(page)).map((l) => l.alt), ['000123']);
  assert.deepEqual(errors, []);
  await page.close();
});

test('file:// 打开时也能解析（Worker 或主线程）', async () => {
  const page = await openApp(browser, pathToFileURL(join(ROOT, 'index.html')).href);
  const w = trackWorkers(page);
  const st = await load(page, 'a.csv', 'Key\n1E5\n');
  assert.equal(st.kind, 'ok', st.text);
  console.log(`    file:// 下${w.created ? '用 Worker' : '退回主线程'}解析`);
  assert.deepEqual((await labels(page)).map((l) => l.alt), ['1E5']);
  assert.deepEqual(page.qrp.errors, []);
  await page.close();
});

test('Worker 传回的结果恢复成无原型字典：toString / constructor 列不会取到原型上的函数', async () => {
  const s1 = XLSX.utils.aoa_to_sheet([['Key', 'constructor'], ['A', 'c1']]);
  const s2 = XLSX.utils.aoa_to_sheet([['Key', 'toString', '__proto__'], ['B', 't2', 'p2']]);
  const buf = XLSX.write({ SheetNames: ['S1', 'S2'], Sheets: { S1: s1, S2: s2 } }, { type: 'buffer', bookType: 'xlsx' });
  const page = await openApp(browser, srv.url);
  await load(page, 'proto.xlsx', buf);
  for (const name of ['constructor', 'toString', '__proto__']) {
    await page.locator('#fieldBox label', { hasText: name }).locator('input').check();
  }
  const ls = await labels(page);
  const text = JSON.stringify(ls);
  assert.ok(!/function|\[native code\]|\[object Object\]/.test(text), text);
  assert.deepEqual(ls.map((l) => l.alt), ['A', 'B']);
  assert.equal(ls[0].t2, 'c1');
  assert.deepEqual(ls[1].t3, ['t2  p2']);
  assert.equal(await page.evaluate(() => ({}).polluted), undefined);
  assert.deepEqual(page.qrp.errors, []);
  await page.close();
});
