/* 端到端：大表筛选性能与「打印全部」分批流程 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launch, serve, openApp, load, pick, status } from './helpers.mjs';

let browser, srv, page;
before(async () => { browser = await launch(); srv = await serve(); });
after(async () => { await browser?.close(); await srv?.close(); });
test.beforeEach(async () => {
  page = await openApp(browser, srv.url);
  // 打印窗口换成桩：记下送打时画了多少枚，不真的弹打印对话框
  await page.evaluate(() => {
    window.__printed = [];
    window.print = () => { window.__printed.push(document.querySelectorAll('#stage .cell img').length); };
  });
});
test.afterEach(async () => {
  assert.deepEqual(page.qrp.errors, [], '控制台不应有报错');
  await page.close();
});

const csv = (n) => 'Key,Desc\n' + Array.from({ length: n }, (_, i) => `K${String(i + 1).padStart(6, '0')},d${i % 7}`).join('\n') + '\n';
const imgs = () => page.$$eval('#stage .cell img', (a) => a.length);

// 生成期间每 10ms 记一次心跳，返回最长的停顿（毫秒）：界面冻住时心跳会断
async function startHeartbeat() {
  await page.evaluate(() => {
    window.__gap = 0; let last = performance.now();
    window.__hb = setInterval(() => { const t = performance.now(); window.__gap = Math.max(window.__gap, t - last); last = t; }, 10);
  });
}
const stopHeartbeat = () => page.evaluate(() => { clearInterval(window.__hb); return window.__gap; });

test('完全相等筛选：5000 个编号 × 3 万行 < 1 秒', async () => {
  await load(page, 'big.csv', csv(30000));
  // 50 个在表里，4950 个不在
  const toks = Array.from({ length: 5000 }, (_, i) => i < 50 ? `K${String(i * 600 + 1).padStart(6, '0')}` : `Z${i}`);
  await pick(page, 'kwmode', 'exact');
  await page.evaluate((v) => { document.getElementById('kw').value = v; }, toks.join('\n'));
  const ms = await page.evaluate(() => { const t = performance.now(); document.getElementById('applyBtn').click(); return performance.now() - t; });
  console.log(`    完全相等筛选（含重画 50 枚）：${ms.toFixed(0)} ms`);
  assert.ok(ms < 1000, `用时 ${ms} ms`);
  assert.equal(await imgs(), 50);
  assert.match(await page.textContent('#miss'), /未找到 4950 个/);
});

test('打印全部：3000 枚分批生成、界面不冻结，afterprint 后恢复为 2000 枚预览', async () => {
  await load(page, 'p.csv', csv(3000));
  assert.equal(await imgs(), 2000, '预览只画 2000 枚');
  const before = await status(page);
  await startHeartbeat();
  await page.click('#printBtn');
  await page.waitForFunction(() => window.__printed.length === 1, null, { timeout: 120000 });
  const gap = await stopHeartbeat();
  console.log(`    生成 3000 枚期间主线程最长停顿：${gap.toFixed(0)} ms`);
  assert.match(page.qrp.dialogs[0], /超过预览上限 2000 枚/);
  assert.deepEqual(await page.evaluate(() => window.__printed), [3000], '送打时应已画好全部 3000 枚');
  assert.ok(gap < 500, `分批生成时界面不应冻结（最长停顿 ${gap} ms）`);
  assert.equal(await page.isDisabled('#printBtn'), false);

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  assert.equal(await imgs(), 2000, '打印后恢复为预览');
  assert.deepEqual(await status(page), before);
});

test('超过 5000 枚：自动设置条数范围 1~5000，状态栏提示下一批', async () => {
  await load(page, 'q.csv', csv(6000));
  await page.click('#printBtn');
  await page.waitForFunction(() => window.__printed.length === 1, null, { timeout: 180000 });
  assert.match(page.qrp.dialogs[0], /一次最多打印 5000 枚/);
  assert.equal(await page.inputValue('#from'), '1');
  assert.equal(await page.inputValue('#to'), '5000');
  assert.deepEqual(await page.evaluate(() => window.__printed), [5000]);
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  const st = await status(page);
  assert.match(st.text, /已送打第 1–5000 枚.*5001 ~ 10000/);
});

test('不确认就不打印', async () => {
  await load(page, 'r.csv', csv(6000));
  page.qrp.answer = false;
  await page.click('#printBtn');
  assert.deepEqual(await page.evaluate(() => window.__printed), []);
  assert.equal(await page.inputValue('#to'), '');
});
