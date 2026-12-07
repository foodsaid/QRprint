/* =====================================================================
   tools/check.mjs 自身的验证：拿篡改过的 index.html 副本，确认检查器一定会拒绝
   ---------------------------------------------------------------------
   check.mjs 是 CI 闸门（只放行登记过的脚本、不许内联事件属性、CSP 哈希必须一致），
   它对 HTML 的理解必须和浏览器一致，否则就能被绕过。这里专门构造浏览器会执行、
   而简单正则容易漏掉的写法。

   运行：  node test/check.test.mjs      （只要 Node，无依赖）
   ===================================================================== */
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = join(ROOT, 'tools', 'check.mjs');
const ORIG = readFileSync(join(ROOT, 'index.html'), 'utf8');
const DIR = mkdtempSync(join(tmpdir(), 'qrp-check-'));
// 篡改样本只放在这个临时目录里，退出时（含失败与异常）一律删掉
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));

const HEADERS = readFileSync(join(ROOT, '_headers'), 'utf8');
const NGINX = readFileSync(join(ROOT, 'deploy', 'headers.conf'), 'utf8');
mkdirSync(join(DIR, 'deploy'));

let pass = 0, fail = 0;
function run(html, headers = HEADERS, nginx = NGINX) {
  const p = join(DIR, 'index.html');
  writeFileSync(p, html);
  writeFileSync(join(DIR, '_headers'), headers);
  writeFileSync(join(DIR, 'deploy', 'headers.conf'), nginx);
  const r = spawnSync(process.execPath, [CHECK],
    { env: { ...process.env, QRP_CHECK_HTML: p, QRP_CHECK_DEPLOY: DIR }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}
function expect(name, html, re, headers, nginx) {
  const r = run(html, headers, nginx);
  const good = re ? (r.code === 1 && re.test(r.out)) : r.code === 0;
  if (good) pass++;
  else { fail++; console.log('  FAIL:', name, '\n' + r.out.split('\n').slice(-6).join('\n')); }
}
// 插到文档真正的 </body> 前（SheetJS 源码里也有字面量 "</body>"，不能用 replace 找第一个）
const beforeBody = (s) => {
  const at = ORIG.lastIndexOf('</body>');
  return ORIG.slice(0, at) + s + '\n' + ORIG.slice(at);
};

console.log('=== 原文件必须通过 ===');
expect('未改动的 index.html', ORIG, null);

console.log('=== 必须拒绝的篡改 ===');
expect('多一段脚本', beforeBody('<script>alert(1)</script>'), /未登记/);
expect('结束标签带空格 </script >', beforeBody('<script>alert(1)</script >'), /未登记/);
expect('结束标签大写带斜杠 </SCRIPT/>', beforeBody('<SCRIPT>alert(1)</SCRIPT/>'), /未登记/);
expect('外链脚本', beforeBody('<script src="https://x.example/a.js"></script>'), /带属性/);
expect('内联事件属性', beforeBody('<img src="data:," onerror="alert(1)">'), /内联事件属性/);
expect('用 --!> 提前结束注释，藏一个事件属性',
       beforeBody('<!-- x --!><img src="data:," onerror="alert(1)"> -->'), /内联事件属性/);
expect('javascript: 链接', beforeBody('<a href="javascript:alert(1)">x</a>'), /javascript:/);
expect('改了一个字节的应用逻辑（CSP 哈希对不上）',
       ORIG.replace('function radio(name){', () => 'function radio(name ){'), /script-src 与脚本实际哈希不一致/);
expect('改了第三方库', ORIG.replace('/*! xlsx.js (C) 2013-present SheetJS', () => '/*! xlsx.js (C) 2013-present SheetJs'), /SheetJS xlsx 0\.20\.3 的内容变了/);
expect('恢复 unsafe-inline', ORIG.replace("script-src 'sha256-", () => "script-src 'unsafe-inline' 'sha256-"), /unsafe-inline/);
expect('去掉 Trusted Types', ORIG.replace("; require-trusted-types-for 'script'", () => ''), /require-trusted-types-for/);
expect('项目代码写 innerHTML',
       ORIG.replace('function radio(name){', () => 'function radio(name){ document.body.innerHTML = ""; '), /innerHTML/);
expect('字符串里的 /* 不能让后面的 innerHTML 逃过检查',
       ORIG.replace('function radio(name){', () => 'function radio(name){ var s = "/*"; document.body.innerHTML = ""; '), /innerHTML/);
expect('正则里的 // 不能让同一行的 innerHTML 逃过检查',
       ORIG.replace('function radio(name){', () => 'function radio(name){ var r = /a\\//; document.body.innerHTML = ""; '), /innerHTML/);
expect('标记注释与脚本之间夹了东西',
       ORIG.replace('<!-- ===== 应用逻辑 ===== -->\n<script>', () => '<!-- ===== 应用逻辑 ===== -->\n<p>x</p>\n<script>'), /紧挨着/);
expect('CRLF 换行', ORIG.replace(/\n/g, '\r\n'), /CR 换行符/);
expect('worker-src 放宽', ORIG.replace("worker-src blob:", () => "worker-src blob: *"), /worker-src/);
expect('去掉 trusted-types 白名单', ORIG.replace("; trusted-types qrp-worker", () => ''), /trusted-types/);
expect('trusted-types 加 allow-duplicates',
       ORIG.replace("trusted-types qrp-worker", () => "trusted-types qrp-worker 'allow-duplicates'"), /trusted-types/);
expect('代码里多建一条未登记的 Trusted Types 策略',
       ORIG.replace('function radio(name){', () => 'function radio(name){ trustedTypes.createPolicy("x", {}); '), /白名单/);
expect('代码里多创建一处 Worker',
       ORIG.replace('function radio(name){', () => 'function radio(name){ new Worker("a.js"); '), /一处 Worker/);
expect('数据解析模块里用 importScripts',
       ORIG.replace('function dict(){', () => 'function dict(){ importScripts("x"); '), /importScripts/);
expect('_headers 的 CSP 放宽（加 unsafe-inline）', ORIG, /_headers.*不一致/,
       HEADERS.replace("script-src 'sha256-", () => "script-src 'unsafe-inline' 'sha256-"));
expect('_headers 去掉 frame-ancestors', ORIG, /_headers.*不一致/,
       HEADERS.replace("; frame-ancestors 'none'", () => ''));
expect('_headers 删掉 nosniff', ORIG, /_headers.*缺少响应头/,
       HEADERS.replace(/^.*X-Content-Type-Options.*\n/m, () => ''));
expect('nginx 的 CSP 与 <meta> 不一致', ORIG, /headers\.conf.*不一致/, HEADERS,
       NGINX.replace("default-src 'none'", () => "default-src *"));
expect('nginx 删掉 X-Frame-Options', ORIG, /headers\.conf.*缺少响应头/, HEADERS,
       NGINX.replace(/^.*X-Frame-Options.*\n/m, () => ''));
expect('改了脚本，_headers 的哈希没跟着改',
       ORIG.replace('function radio(name){', () => 'function radio(name ){'), /_headers.*不一致|script-src 与脚本实际哈希不一致/);

console.log('=== --fix 能把过期的响应头 CSP 改对 ===');
{
  const stale = (t) => t.replace(/'sha256-[^']+'/, () => "'sha256-AAAA'");
  run(ORIG, stale(HEADERS), stale(NGINX));
  const r = spawnSync(process.execPath, [CHECK, '--fix'],
    { env: { ...process.env, QRP_CHECK_HTML: join(DIR, 'index.html'), QRP_CHECK_DEPLOY: DIR }, encoding: 'utf8' });
  const h = readFileSync(join(DIR, '_headers'), 'utf8'), n = readFileSync(join(DIR, 'deploy', 'headers.conf'), 'utf8');
  if (r.status === 0 && h === HEADERS && n === NGINX) pass++;
  else { fail++; console.log('  FAIL: --fix 之后响应头配置与预期不同\n' + r.stdout + r.stderr); }
}

console.log('\n---------------------------------------------');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
