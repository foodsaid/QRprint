/* =====================================================================
   index.html 一致性检查（只要 Node，无依赖）
   ---------------------------------------------------------------------
   本页的 CSP 用各段内联脚本的 SHA-256 放行脚本（不再用 'unsafe-inline'），
   所以任何一段脚本改了一个字节，CSP 里的哈希就必须跟着改，否则整页脚本都会被浏览器拦下。
   README 里也列了各段的字节数与哈希，供用户核对拿到的文件有没有被改过。

     node tools/check.mjs          只检查，不一致时退出码 1（CI 跑这个）
     node tools/check.mjs --fix    改完脚本后跑一次，自动更新 CSP、README 与部署配置里的响应头

   另外几项硬性检查（--fix 也不会替你放过）：
   · 两个第三方库（SheetJS、qrcode.js）的哈希钉死在下面，升级时必须有意识地改这里；
   · 页面里每一段 <script> 都必须是下表登记过的，不允许外链脚本；
   · 不允许内联事件属性（onclick= 之类）与 javascript: 链接——CSP 会拦下它们；
   · 本项目自己的代码里不允许出现 innerHTML / outerHTML / insertAdjacentHTML / document.write。
   ===================================================================== */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// QRP_CHECK_HTML 只给 test/check.test.mjs 用：拿篡改过的副本验证检查器会拒绝
const HTML_PATH = process.env.QRP_CHECK_HTML || join(ROOT, 'index.html');
const README_PATH = join(ROOT, 'README.md');
// 能设响应头的部署（见 README「部署」）：响应头里的 CSP 必须与 <meta> 逐字相同，只多 frame-ancestors
// QRP_CHECK_DEPLOY 同样只给 test/check.test.mjs 用：指向放着篡改过的 _headers / deploy 副本的目录
const DEPLOY_ROOT = process.env.QRP_CHECK_DEPLOY || ROOT;
const HEADER_FILES = [
  { path: join(DEPLOY_ROOT, '_headers'), name: '_headers（Cloudflare Pages）',
    re: /^(\s+Content-Security-Policy:[ \t]*)([^\n]*)$/m,
    others: [/^\s+X-Content-Type-Options:\s*nosniff$/m, /^\s+Referrer-Policy:\s*no-referrer$/m,
             /^\s+Cross-Origin-Opener-Policy:\s*same-origin$/m, /^\s+X-Frame-Options:\s*DENY$/m,
             /^\s+Permissions-Policy:\s*\S/m] },
  { path: join(DEPLOY_ROOT, 'deploy', 'headers.conf'), name: 'deploy/headers.conf（nginx）',
    re: /^(add_header Content-Security-Policy ")([^"\n]*)(" always;)$/m,
    others: [/^add_header X-Content-Type-Options "nosniff" always;$/m,
             /^add_header Referrer-Policy "no-referrer" always;$/m,
             /^add_header Cross-Origin-Opener-Policy "same-origin" always;$/m,
             /^add_header X-Frame-Options "DENY" always;$/m,
             /^add_header Permissions-Policy "[^"]+" always;$/m] },
];
const FIX = process.argv.includes('--fix');

// 每段脚本由紧挨在它前面的注释识别；label 即 README 表格第一列
const SEGMENTS = [
  { label: '防嵌入检测（本项目）', marker: '<!-- 防点击劫持', own: true },
  // 哈希对 <script> 与 </script> 之间的全部文本计算（含首尾换行，与浏览器算 CSP 哈希的口径一致）。
  // 去掉首尾换行后分别是 2HJ+3EsM…NQg= 与 uAoMx2wD…cbg=，即旧版 README 记录的值，内容未变
  { label: 'SheetJS xlsx 0.20.3', marker: '<!-- ===== 内联依赖 1/2',
    pin: 'qFyK9jreW+PVLclSCl29kHp+jEduqLp5FUaVPgN263Y=' },
  { label: 'qrcode.js (Kazuhiko Arase)', marker: '<!-- ===== 内联依赖 2/2',
    pin: 'SccPE+y3tT+8QS58yj+woyV0V0yIAHOZfP0oYAOL1lA=' },
  { label: '码制模块（本项目）', marker: '<!-- ===== 码制模块', own: true },
  { label: '数据解析模块（本项目）', marker: '<!-- ===== 数据解析模块', own: true },
  { label: '应用逻辑（本项目）', marker: '<!-- ===== 应用逻辑', own: true },
];

const errors = [];
const fail = (msg) => errors.push(msg);

// 浏览器在解析前会把 CRLF / CR 统一成 LF，哈希按统一后的文本算
let html = readFileSync(HTML_PATH, 'utf8');
if (/\r/.test(html)) fail('index.html 含 CR 换行符：请保持 LF（见 .gitattributes），否则哈希与浏览器不一致');
const text = html.replace(/\r\n?/g, '\n');

/* ------------------------------------------------------ 找出所有脚本 */
// 结束标签按浏览器的规则认：</script 后面跟空白、/ 或 > 都算结束（</script >、</SCRIPT/> 也是），
// 否则检查器眼里的脚本边界会和浏览器不一致。注释里的 <script 也一并当作脚本（只会更严）。
const scripts = [];
{
  const open = /<script\b([^>]*)>/gi;
  const close = /<\/script[\t\n\f\r />]/gi;
  let m;
  while ((m = open.exec(text))) {
    const bodyStart = m.index + m[0].length;
    close.lastIndex = bodyStart;
    const c = close.exec(text);
    if (!c) { fail('有一段 <script> 没有结束标签'); break; }
    const gt = text.indexOf('>', c.index);
    const end = gt < 0 ? text.length : gt + 1;
    scripts.push({ attrs: m[1], body: text.slice(bodyStart, c.index), start: m.index, end });
    open.lastIndex = end;
  }
}
for (const s of scripts) {
  if (s.attrs.trim() !== '') fail(`<script${s.attrs}> 带属性：本页只允许无属性的内联脚本（不许外链）`);
}

// 去掉 JS 注释，但认得字符串、模板字符串和正则字面量：字符串里的 "/*"、"//" 不能被当成注释开头，
// 否则一段字符串就能让后面几百行代码从检查里「消失」
function stripComments(src) {
  let out = '', i = 0, prev = '';            // prev：上一个有意义的字符，用来判断 / 是除号还是正则开头
  const n = src.length;
  const regexOK = () => prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) ||
    /\b(return|typeof|case|in|of|void|delete|throw|new|else|do)$/.test(out.trimEnd());
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; out += ' '; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; j++; }
      out += src.slice(i, j + 1); i = j + 1; prev = c; continue;
    }
    if (c === '/' && regexOK()) {
      let j = i + 1, cls = false;
      while (j < n && src[j] !== '\n' && (cls || src[j] !== '/')) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') cls = true;
        else if (src[j] === ']') cls = false;
        j++;
      }
      out += src.slice(i, j + 1); i = j + 1; prev = '/'; continue;
    }
    out += c; if (!/\s/.test(c)) prev = c; i++;
  }
  return out;
}

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('base64');
const found = [];
for (const seg of SEGMENTS) {
  const at = text.indexOf(seg.marker);
  if (at < 0) { fail(`找不到标记注释：${seg.marker}`); continue; }
  const s = scripts.find((x) => x.start > at);
  if (!s) { fail(`标记 ${seg.marker} 后面没有 <script>`); continue; }
  // 标记注释必须紧挨着它的 <script>（中间只能有空白），防止标记认错段。
  // 浏览器在 --!> 处也会结束注释，所以注释正文里不许出现 --!> 或嵌套的 <!--
  const end = text.indexOf('-->', at);
  const body = end < 0 ? '' : text.slice(at + 4, end);
  if (end < 0 || end > s.start || /--!>|<!--/.test(body) || text.slice(end + 3, s.start).trim() !== '') {
    fail(`标记 ${seg.marker} 必须是一条完整的注释，且紧挨着它的 <script>`);
  }
  const hash = sha(s.body);
  found.push({ ...seg, script: s, hash, bytes: Buffer.byteLength(s.body, 'utf8') });
  if (seg.pin && hash !== seg.pin) {
    fail(`${seg.label} 的内容变了（${hash}，钉住的是 ${seg.pin}）。` +
         '第三方库不应被改动；确实要升级时请同时更新 tools/check.mjs 里的 pin 与 README 的说明');
  }
}
for (const s of scripts) {
  if (!found.some((f) => f.script === s)) {
    const line = text.slice(0, s.start).split('\n').length;
    fail(`第 ${line} 行有一段未登记的 <script>：请在 tools/check.mjs 的 SEGMENTS 里登记`);
  }
}

/* ------------------------------------------- 脚本以外不许有可执行入口 */
{
  let outside = text;
  for (const s of [...scripts].reverse()) outside = outside.slice(0, s.start) + outside.slice(s.end);
  // 注释不剔除，连注释里的标签一起查：浏览器对注释结束的判断（--!> 等）与简单正则不同，
  // 剔除注释反而可能把真实生效的标签当成注释漏掉。代价只是注释里不能写带 on*= 的示例标签
  const tags = outside.match(/<[a-z][^>]*>/gi) || [];
  for (const t of tags) {
    if (/\son[a-z]+\s*=/i.test(t)) fail(`内联事件属性会被 CSP 拦下：${t.slice(0, 80)}`);
    if (/javascript:/i.test(t)) fail(`javascript: 链接会被 CSP 拦下：${t.slice(0, 80)}`);
  }
}

/* ------------------------------------------------- 解析 Worker 的来源 */
// Worker 只能在应用逻辑里创建一处，脚本是 SheetJS 与数据解析模块的原文（运行时从页面读出，
// 与 CSP 哈希放行的是同一份），不许在代码里另写 Worker 脚本或从别处加载
{
  const own = found.filter((x) => x.own);
  const code = (f) => stripComments(f.script.body);
  const sites = own.flatMap((f) => [...code(f).matchAll(/new\s+(Shared)?Worker\s*\(/g)].map(() => f.label));
  if (sites.length > 1 || sites.some((l) => l !== '应用逻辑（本项目）')) {
    fail(`只允许在应用逻辑里创建一处 Worker，现在：${sites.join('、')}`);
  }
  for (const f of own) {
    if (/importScripts\s*\(|new\s+SharedWorker|serviceWorker\s*\.\s*register/.test(code(f))) {
      fail(`${f.label} 里出现了 importScripts / SharedWorker / Service Worker：解析 Worker 只能用页面里已登记的脚本`);
    }
  }
}

/* ------------------------------------------ 本项目代码不写 HTML 沉降点 */
for (const f of found.filter((x) => x.own)) {
  const code = stripComments(f.script.body);
  const bad = code.match(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write(ln)?)\b/);
  if (bad) fail(`${f.label} 里出现了 ${bad[1]}：本项目约定零 HTML 写入（CSP 也开了 Trusted Types）`);
}

/* ------------------------------------------------------------- CSP */
let metaCsp = null;
const policy = "script-src " + found.map((f) => `'sha256-${f.hash}'`).join(' ');
{
  const m = text.match(/<meta http-equiv="Content-Security-Policy"\s+content="([^"]*)">/);
  if (!m) fail('找不到 CSP <meta>');
  else {
    const directives = m[1].split(';').map((d) => d.trim()).filter(Boolean);
    metaCsp = m[1];
    const cur = directives.find((d) => d.startsWith('script-src '));
    if (/unsafe-inline|unsafe-eval|strict-dynamic|\*/.test(cur || '')) {
      if (!FIX) fail(`CSP 的 script-src 不应含 'unsafe-inline' / 'unsafe-eval' / 通配：${cur}`);
    }
    if (cur !== policy) {
      if (FIX) {
        const next = directives.map((d) => (d.startsWith('script-src ') ? policy : d)).join('; ');
        html = html.replace(m[0], () => m[0].replace(m[1], () => next));
        metaCsp = next;
        console.log('已更新 CSP script-src');
      } else {
        fail('CSP 的 script-src 与脚本实际哈希不一致（改过脚本后请运行 node tools/check.mjs --fix）\n' +
             `  现在：${cur}\n  应为：${policy}`);
      }
    }
    for (const need of ["default-src 'none'", "connect-src 'none'", "object-src 'none'",
                        "base-uri 'none'", "form-action 'none'", "require-trusted-types-for 'script'",
                        "worker-src blob:"]) {
      if (!directives.includes(need)) fail(`CSP 缺少 ${need}`);
    }
    // Worker 只许用 blob:（解析 Worker 由页面里已登记的脚本原文拼成），不许放宽
    for (const d of directives.filter((x) => /^worker-src\b/.test(x) && x !== 'worker-src blob:')) {
      fail(`CSP 的 worker-src 只能是 blob:：${d}`);
    }
    // Trusted Types 策略名白名单必须与代码里 createPolicy 的名字完全一致，不许 allow-duplicates / 通配
    const tt = directives.find((d) => /^trusted-types\b/.test(d));
    const names = new Set();
    for (const f of found.filter((x) => x.own)) {
      for (const m of f.script.body.matchAll(/createPolicy\(\s*["']([^"']+)["']/g)) names.add(m[1]);
    }
    const listed = tt ? tt.split(/\s+/).slice(1) : [];
    if (!tt) fail('CSP 缺少 trusted-types 策略名白名单');
    else if (listed.some((n) => /^'|\*/.test(n))) fail(`trusted-types 只能列策略名：${tt}`);
    else if ([...names].sort().join(' ') !== [...listed].sort().join(' ')) {
      fail(`trusted-types 白名单（${listed.join(' ') || '空'}）与代码里创建的策略（${[...names].join(' ') || '无'}）不一致`);
    }
  }
}

/* ------------------------------------------- 部署配置里的响应头 CSP */
if (metaCsp !== null) {
  if (/frame-ancestors/.test(metaCsp)) fail('<meta> 的 CSP 里不要写 frame-ancestors（不生效），它只放在响应头里');
  const want = metaCsp + "; frame-ancestors 'none'";
  for (const h of HEADER_FILES) {
    let conf;
    try { conf = readFileSync(h.path, 'utf8'); } catch { fail(`找不到 ${h.name}`); continue; }
    const m = conf.match(h.re);
    if (!m) { fail(`${h.name} 里找不到 Content-Security-Policy`); continue; }
    for (const re of h.others) if (!re.test(conf)) fail(`${h.name} 缺少响应头：${re.source}`);
    if (m[2] !== want) {
      if (FIX) {
        // 用切片替换 CSP 那一段（不用替换串，也不依赖捕获组个数）
        const at = m.index + m[1].length;
        writeFileSync(h.path, conf.slice(0, at) + want + conf.slice(at + m[2].length));
        console.log(`已更新 ${h.name} 的 CSP`);
      } else {
        fail(`${h.name} 的 CSP 与 index.html 的 <meta> 不一致（应为 <meta> 的内容加 "; frame-ancestors 'none'"，` +
             '请运行 node tools/check.mjs --fix）');
      }
    }
  }
}

/* -------------------------------------------------- README 指纹表 */
const fmtBytes = (n) => n.toLocaleString('en-US');
const table = [
  '| 段落 | 字节数 | SHA-256 (base64) |',
  '|---|---|---|',
  ...found.map((f) => `| ${f.label} | ${fmtBytes(f.bytes)} | \`${f.hash}\` |`),
].join('\n');
{
  let readme = readFileSync(README_PATH, 'utf8');
  const re = /\| 段落 \| 字节数 \| SHA-256 \(base64\) \|\n\|---\|---\|---\|\n(?:\|[^\n]*\|\n?)*/;
  const m = readme.match(re);
  if (!m) fail('README 里找不到「内联依赖指纹」表格');
  else if (m[0].trimEnd() !== table) {
    if (FIX) {
      readme = readme.replace(re, () => table + '\n');
      if (!errors.length) { writeFileSync(README_PATH, readme); console.log('已更新 README 指纹表'); }
    } else {
      fail('README 的指纹表与 index.html 不一致（请运行 node tools/check.mjs --fix）');
    }
  }
}

if (FIX && !errors.length) writeFileSync(HTML_PATH, html);

for (const f of found) console.log(`  ${f.label.padEnd(16)} ${String(f.bytes).padStart(8)} B  sha256-${f.hash}`);
if (errors.length) {
  console.log('\n' + errors.map((e) => '✗ ' + e).join('\n'));
  process.exit(1);
}
console.log('\n✓ CSP 哈希、README 指纹、响应头配置、脚本登记、零 HTML 写入：全部一致');
