/* =====================================================================
   核对 vendor/ 里的第三方库与 package.json 登记的 npm 版本逐字节一致
   ---------------------------------------------------------------------
   构建不依赖 npm（vendor/ 里的文件直接提交），package.json 里的版本只是登记：
   Dependabot 据此提醒升级。升级流程：
     1. 合并 Dependabot 的 PR 前，把 node_modules 里新版本的文件拷到 vendor/（见下表）；
     2. node build.mjs，再把 tools/check.mjs 里该库的 pin 改成新哈希；
     3. 跑全部测试。
   需要先 npm ci。运行：  node tools/vendor.mjs
   ===================================================================== */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = [
  { file: 'vendor/xlsx.full.min.js', pkg: '@e965/xlsx', path: 'dist/xlsx.full.min.js' },
  { file: 'vendor/qrcode.js', pkg: 'qrcode-generator', path: 'dist/qrcode.js' },
];

const want = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).devDependencies;
let bad = 0;
for (const v of VENDOR) {
  const dir = join(ROOT, 'node_modules', ...v.pkg.split('/'));
  let got, a, b;
  try {
    got = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    a = readFileSync(join(ROOT, v.file)); b = readFileSync(join(dir, v.path));
  } catch (e) { console.log(`✗ ${v.pkg}：读不到（先运行 npm ci）${e.message}`); bad++; continue; }
  if (got !== want[v.pkg]) { console.log(`✗ ${v.pkg}：装的是 ${got}，package.json 登记的是 ${want[v.pkg]}`); bad++; }
  else if (!a.equals(b)) {
    console.log(`✗ ${v.file} 与 npm ${v.pkg}@${got} 的 ${v.path} 不一致：升级时请把新文件拷到 vendor/，` +
                '运行 node build.mjs 并更新 tools/check.mjs 里的 pin');
    bad++;
  } else console.log(`✓ ${v.file} = ${v.pkg}@${got}/${v.path}`);
}
process.exit(bad ? 1 : 0);
