/* =====================================================================
   浏览器端到端测试的公共部分
   ---------------------------------------------------------------------
   · 浏览器：playwright-core 驱动本机已装的 Chrome / Chromium，不另外下载。
     CHROME_PATH 可指定可执行文件；不指定时依次尝试 google-chrome、chromium、
     PLAYWRIGHT_BROWSERS_PATH 里 Playwright 自带的 Chromium。
   · 页面：用一个本地 HTTP 服务提供 index.html（不加任何响应头，与 GitHub Pages 相同），
     需要时可以换成篡改过的副本，或者带上 _headers 里的响应头（Cloudflare Pages 的情形）。
   · 测试数据用 SheetJS 当场生成，仓库里不存二进制样本。
   ===================================================================== */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright-core';
import * as XLSX from '@e965/xlsx';

export { XLSX };
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const INDEX = readFileSync(join(ROOT, 'index.html'), 'utf8');

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
                   '/usr/bin/chromium-browser']) if (existsSync(p)) return p;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (base && existsSync(base)) {
    const d = readdirSync(base).filter((n) => /^chromium-\d+$/.test(n)).sort().pop();
    if (d) for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      if (existsSync(join(base, d, sub))) return join(base, d, sub);
    }
  }
  return undefined;   // 交给 playwright-core 自己找（找不到会报错并说明）
}

export function launch() {
  return chromium.launch({ executablePath: chromePath(), args: ['--no-sandbox'] });
}

/* ------------------------------------------------------------ HTTP 服务 */
// _headers（Cloudflare Pages 格式）里 /* 下的响应头
export function cfHeaders() {
  const out = {};
  for (const line of readFileSync(join(ROOT, '_headers'), 'utf8').split('\n')) {
    const m = line.match(/^\s+([A-Za-z-]+):\s*(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// routes: { '/路径': { body, headers } }；'/' 与 '/index.html' 默认是 index.html
export async function serve({ html = INDEX, headers = {}, routes = {} } = {}) {
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const r = routes[path] || ((path === '/' || path === '/index.html') ? { body: html, headers } : null);
    if (!r) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(r.headers || {}) });
    res.end(r.body);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const { port } = srv.address();
  return { origin: `http://127.0.0.1:${port}`, url: `http://127.0.0.1:${port}/`,
           close: () => new Promise((ok) => srv.close(ok)) };
}

/* ------------------------------------------------------------ 打开页面 */
// 记录控制台报错、页面异常、CSP 违规；confirm 默认点「确定」，可以用 page.qrp.dialogs 改
export async function openApp(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const log = { errors: [], dialogs: [], answer: true };
  page.on('console', (m) => { if (m.type() === 'error') log.errors.push(m.text()); });
  page.on('pageerror', (e) => log.errors.push('pageerror: ' + e.message));
  page.on('dialog', (d) => { log.dialogs.push(d.message()); (log.answer ? d.accept() : d.dismiss()); });
  page.qrp = log;
  await page.goto(url);
  await page.waitForSelector('#stage .empty');
  return page;
}

// 上传文件并等待解析结束，返回状态栏 { text, kind }
export async function load(page, name, data) {
  await page.evaluate(() => { document.getElementById('statusText').textContent = ''; });
  await page.setInputFiles('#file', { name, mimeType: 'application/octet-stream', buffer: Buffer.from(data) });
  await page.waitForFunction(() => {
    const t = document.getElementById('statusText').textContent;
    return t !== '' && t !== '正在解析…';
  });
  return status(page);
}

export function status(page) {
  return page.evaluate(() => ({
    text: document.getElementById('statusText').textContent,
    kind: (document.getElementById('status').className.match(/is-(\w+)/) || [])[1] || '',
  }));
}

// 预览里的每一枚标签：码图的 alt（= 编进码里的内容）、错误提示、各行文字
export function labels(page) {
  return page.$$eval('#stage .cell', (cells) => cells.filter((c) => c.querySelector('.txt')).map((c) => ({
    alt: c.querySelector('img') ? c.querySelector('img').alt : null,
    bad: c.querySelector('.bad') ? c.querySelector('.bad').textContent : null,
    t1: c.querySelector('.t1') ? c.querySelector('.t1').textContent : null,
    t2: c.querySelector('.t2') ? c.querySelector('.t2').textContent : null,
    t3: [...c.querySelectorAll('.t3')].map((e) => e.textContent),
  })));
}

// 改控件后等防抖的重新渲染：直接点「重新生成预览」，同步完成
export async function rerender(page) {
  await page.click('#applyBtn');
}

/* ----------------------------------------------------------- 测试数据 */
// cells: { A1: {t,v,z}, ... }，生成单个 sheet 的 xlsx
export function xlsxBook(cells, bookType = 'xlsx') {
  const ws = {};
  let maxR = 0, maxC = 0;
  for (const [addr, cell] of Object.entries(cells)) {
    ws[addr] = typeof cell === 'object' ? cell : { t: typeof cell === 'number' ? 'n' : 's', v: cell };
    const p = XLSX.utils.decode_cell(addr);
    maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c);
  }
  ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
  return XLSX.write({ SheetNames: ['S'], Sheets: { S: ws } }, { type: 'buffer', bookType });
}

// 表头 + 若干行 → xlsx（全部是文本或数字，不带格式）
export function xlsxRows(aoa) {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  return XLSX.write({ SheetNames: ['S'], Sheets: { S: ws } }, { type: 'buffer', bookType: 'xlsx' });
}

// Excel 日期序列号（1900 日期系统）
export const serial = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;

// 分段单选（radio 被样式盖住，点它外面的 label）
export async function pick(page, name, value) {
  await page.click(`label:has(> input[name="${name}"][value="${value}"])`);
}

/* ---------------------------------------------------------- 压缩炸弹 */
// 最小的 xlsx（zip，deflate 压缩），sheet1.xml 里塞 mb 兆的内容：压缩后只有几百 KB，
// 解压与解析却要几秒、几百 MB 内存。用来验证超时终止与取消
import { deflateRawSync, crc32 } from 'node:zlib';
export function zipFiles(files) {
  const local = [], central = [];
  let off = 0;
  for (const [name, data] of Object.entries(files)) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const comp = deflateRawSync(raw, { level: 9 });
    const nm = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(nm.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(raw), 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nm.length, 28); c.writeUInt32LE(off, 42);
    local.push(h, nm, comp); central.push(c, nm);
    off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(central.length / 2, 8); e.writeUInt16LE(central.length / 2, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, e]);
}

export function xlsxBomb(mb) {
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const row = '<row><c t="inlineStr"><is><t>AAAAAAAAAA</t></is></c></row>';
  const body = Buffer.alloc(mb * 1048576, row);
  return zipFiles({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': Buffer.concat([Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${ns}"><sheetData>`),
      body, Buffer.from('</sheetData></worksheet>')]),
  });
}
