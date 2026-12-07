/* =====================================================================
   构建：把 src/ 与 vendor/ 拼成可交付的单文件 index.html（只要 Node，零依赖）
   ---------------------------------------------------------------------
     node build.mjs           拼装并写出 index.html，然后运行 tools/check.mjs --fix
                              （更新 README 指纹表与 _headers / deploy 里的 CSP 并做全部检查）
     node build.mjs --check   只拼装、不写文件：与仓库里的 index.html 逐字节比较（CI 跑这个）

   src/page.html 是页面骨架（样式与 HTML），每段脚本的位置写一条
     <!-- @include 路径 -->
   · 独占一行：整行换成该文件的内容（文件以换行结尾），即 <script>\n内容</script>；
   · 与 <script> 写在同一行：换成去掉末尾一个换行的内容（防嵌入那一小段就是这样）。
   CSP 里的 {{script-hashes}} 换成各段脚本的 SHA-256（按 <script> 与 </script> 之间的
   全部文本计算，与浏览器算 CSP 哈希的口径一致）。

   拼装一律用切片，不用 String.replace 的替换串：qrcode.js 里有 `$'`，
   放进替换串会被当成替换模式展开，静默破坏那段脚本（见 README 的坑）。
   ===================================================================== */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, sep } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, 'index.html');
const CHECK = process.argv.includes('--check');

function read(rel) {
  const p = normalize(join(ROOT, rel));
  if (!p.startsWith(join(ROOT, 'src') + sep) && !p.startsWith(join(ROOT, 'vendor') + sep)) {
    throw new Error(`@include 只能引用 src/ 或 vendor/ 下的文件：${rel}`);
  }
  const s = readFileSync(p, 'utf8');
  if (/\r/.test(s)) throw new Error(`${rel} 含 CR 换行符：请保持 LF（见 .gitattributes），否则哈希会变`);
  if (!s.endsWith('\n')) throw new Error(`${rel} 必须以换行结尾`);
  if (/<\/script/i.test(s)) throw new Error(`${rel} 里出现了 </script：会提前结束脚本`);
  return s;
}

function build() {
  const page = readFileSync(join(ROOT, 'src', 'page.html'), 'utf8');
  if (/\r/.test(page)) throw new Error('src/page.html 含 CR 换行符');
  const re = /<!-- @include ([\w./-]+) -->/g;
  let out = '', pos = 0, m;
  const bodies = [];
  while ((m = re.exec(page))) {
    const content = read(m[1]);
    const wholeLine = page[m.index - 1] === '\n' && page[m.index + m[0].length] === '\n';
    if (wholeLine) {
      out += page.slice(pos, m.index) + content;
      pos = m.index + m[0].length + 1;            // 连同这一行的换行一起换掉
    } else {
      out += page.slice(pos, m.index) + content.slice(0, -1);
      pos = m.index + m[0].length;
    }
  }
  out += page.slice(pos);

  // 各段脚本的哈希：按拼好的页面里 <script> 与 </script> 之间的全部文本算。
  // 按浏览器的规则找（不分大小写；脚本内容到下一个 </script 为止），
  // 写法不是一字不差的 <script> / </script> 就报错，不悄悄漏算
  const open = /<script\b[^>]*>/gi, close = /<\/script\b[^>]*>/gi;
  while ((m = open.exec(out))) {
    if (m[0] !== '<script>') throw new Error(`页面里的脚本标签只能写成 <script>：${m[0]}`);
    close.lastIndex = open.lastIndex;
    const c = close.exec(out);
    if (!c || c[0] !== '</script>') throw new Error(`脚本没有以 </script> 结束：${c ? c[0] : '（到文件末尾）'}`);
    bodies.push(out.slice(open.lastIndex, c.index));
    open.lastIndex = close.lastIndex;
  }
  const hashes = bodies.map((b) => `'sha256-${createHash('sha256').update(b, 'utf8').digest('base64')}'`);
  const at = out.indexOf('{{script-hashes}}');
  if (at < 0 || out.indexOf('{{script-hashes}}', at + 1) >= 0) {
    throw new Error('src/page.html 的 CSP 里必须恰好有一处 {{script-hashes}}');
  }
  return out.slice(0, at) + hashes.join(' ') + out.slice(at + '{{script-hashes}}'.length);
}

const html = build();
if (CHECK) {
  const cur = readFileSync(OUT, 'utf8');
  if (cur !== html) {
    console.log('✗ index.html 与 src/ 构建出来的不一致：改了 src/ 或 vendor/ 之后请运行 node build.mjs 并提交 index.html');
    process.exit(1);
  }
  console.log('✓ index.html 就是 src/ 与 vendor/ 构建出来的产物');
} else {
  writeFileSync(OUT, html);
  console.log(`已写出 index.html（${Buffer.byteLength(html).toLocaleString('en-US')} 字节）`);
  const r = spawnSync(process.execPath, [join(ROOT, 'tools', 'check.mjs'), '--fix'], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
