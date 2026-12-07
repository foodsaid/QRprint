/* 端到端：安全策略在真实浏览器里确实生效 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { launch, serve, openApp, load, cfHeaders, INDEX, ROOT, XLSX } from './helpers.mjs';

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

// 插到文档真正的 </body> 前（SheetJS 源码里也有字面量 "</body>"）
const beforeBody = (s) => { const at = INDEX.lastIndexOf('</body>'); return INDEX.slice(0, at) + s + '\n' + INDEX.slice(at); };

test('只靠 CSP 哈希放行：页面正常启动，控制台无报错（http 与 file://）', async () => {
  const srv = await serve();
  try {
    for (const url of [srv.url, pathToFileURL(join(ROOT, 'index.html')).href]) {
      const page = await openApp(browser, url);
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('top')), true, url);
      assert.equal(await page.isVisible('#app'), true);
      assert.deepEqual(page.qrp.errors, [], url);
      await page.close();
    }
  } finally { await srv.close(); }
});

test('在 </body> 前插入的脚本被拦截，并报告 CSP 违规', async () => {
  const srv = await serve({ html: beforeBody('<script>window.__pwned = 1;</script>') });
  try {
    const page = await openApp(browser, srv.url);
    assert.equal(await page.evaluate(() => window.__pwned), undefined, '注入的脚本不应执行');
    assert.ok(page.qrp.errors.some((e) => /Content Security Policy/.test(e)), page.qrp.errors.join('\n'));
    // 页面自己的脚本照常运行
    assert.equal(await page.isVisible('#stage .empty'), true);
    await page.close();
  } finally { await srv.close(); }
});

test('被 iframe 嵌入时界面隐藏，只显示提示与直接打开的链接（含禁用脚本的沙箱）', async () => {
  const srv = await serve({ routes: {
    '/host.html': { body: '<!doctype html><iframe id="a" src="/" width="800" height="400"></iframe>' +
                          '<iframe id="b" sandbox src="/" width="800" height="400"></iframe>' },
  } });
  try {
    const page = await browser.newPage();
    await page.goto(srv.origin + '/host.html');
    await page.waitForLoadState('load');
    const [a, b] = await Promise.all(['#a', '#b'].map(async (s) => (await page.$(s)).contentFrame()));
    for (const [f, name] of [[a, '普通 iframe'], [b, '沙箱 iframe']]) {
      await f.waitForSelector('.framed');
      assert.equal(await f.isVisible('#app'), false, name + '：界面应隐藏');
      assert.equal(await f.isVisible('.framed'), true, name + '：应显示提示');
    }
    assert.equal(await a.getAttribute('#framedLink', 'href'), srv.url, '普通 iframe 里的链接指向页面本身');
    await page.close();
  } finally { await srv.close(); }
});

test('带 _headers 响应头部署时：浏览器直接拒绝嵌入，顶层页面照常运行', async () => {
  const headers = cfHeaders();
  assert.match(headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  const srv = await serve({ headers, routes: {
    '/host.html': { body: '<!doctype html><iframe id="a" src="/" width="800" height="400"></iframe>' },
  } });
  try {
    const top = await openApp(browser, srv.url);
    assert.deepEqual(top.qrp.errors, [], '响应头 CSP 与 <meta> 叠加后页面应正常');
    await top.close();

    const page = await browser.newPage();
    const errs = [];
    page.on('console', (m) => errs.push(m.text()));
    await page.goto(srv.origin + '/host.html');
    await page.waitForTimeout(500);
    const f = await (await page.$('#a')).contentFrame();
    const loaded = f && await f.$('#app').catch(() => null);
    assert.equal(loaded, null, '被嵌入的页面不应加载');
    assert.ok(errs.some((e) => /frame-ancestors|Refused to (display|frame)/i.test(e)), errs.join('\n'));
    await page.close();
  } finally { await srv.close(); }
});

test('HTML 表格、ODS 文件被拒绝', async () => {
  const srv = await serve();
  try {
    const page = await openApp(browser, srv.url);
    let st = await load(page, 'fake.xls', '<html><body><table><tr><td>Key</td></tr><tr><td>A</td></tr></table></body></html>');
    assert.equal(st.kind, 'err'); assert.match(st.text, /网页或 XML/);

    const ws = XLSX.utils.aoa_to_sheet([['Key'], ['A1'], ['A2']]);
    const ods = XLSX.write({ SheetNames: ['S'], Sheets: { S: ws } }, { type: 'buffer', bookType: 'ods' });
    st = await load(page, 'x.xlsx', ods);
    assert.equal(st.kind, 'err'); assert.match(st.text, /不支持 ODS/);
    assert.equal(await page.isVisible('#stage .empty'), true, '被拒绝后不应出现任何标签');
    assert.deepEqual(page.qrp.errors, []);
    await page.close();
  } finally { await srv.close(); }
});

test('表格里的 HTML / 脚本只按纯文本显示', async () => {
  const srv = await serve();
  try {
    const page = await openApp(browser, srv.url);
    const evil = '<img src=x onerror="window.__pwned=1">';
    await load(page, 'e.csv', `Key,Desc\n"${evil.replace(/"/g, '""')}",<script>window.__pwned=2</script>\n`);
    const t = await page.$eval('#stage .cell .t1', (e) => e.textContent);
    assert.equal(t, evil);
    assert.equal(await page.$('#stage .cell .t1 img'), null);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    await page.close();
  } finally { await srv.close(); }
});
