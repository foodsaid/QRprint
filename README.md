# QRprint

把 Excel 里的一列编号，批量打成带二维码的标签。免安装、免注册，打开网页就能用，表格不会上传到任何地方。

## 👉 [点这里直接用](https://foodsaid.github.io/QRprint/)

> 正式地址设在能加安全响应头的平台后会写在这里；GitHub Pages 地址一直保留作备用。公司内网自己部署见下面的「[部署](#部署)」。

打不开、或者公司电脑不让上网？点 **Code → Download ZIP**，双击 `index.html` 即可，功能一模一样。就这一个文件，拷 U 盘、发微信都行。手机浏览器也能用。

## 怎么用

1. 拖一个 Excel 进去（`.xlsx` / `.xls` / `.csv`）
2. 勾选标签上要印的列（编号必印）
3. 点右上角「打印」

右边一直有实时预览，所见即所得。

**打印窗口里记得改 3 个地方**：边距选「无」、关掉「页眉页脚」、勾上「背景图形」（不勾的话裁切虚线印不出来）。用标签打印机再把纸张尺寸选成你的规格、缩放选 100%。

## 表格要长什么样

只要**有一列是编号**就行：

| Item No. | Item Description | Warehouse | In Stock |
|---|---|---|---|
| A-1001 | 白色无纺布 | WH01 | 250 |
| A-1002 | 铝合金支架 | WH02 | 80 |

编号那列叫 `Key`、`物料号`、`料号`、`编号`、`Code`、`条码`…… 几十种写法都认得，认不出就用第一列并提示你。表头不在第一行也没关系，多个 sheet 会一起读。

其余功能都在左边那四步里：按仓库/库存等任意列筛选、粘一串编号只打这些、重复行自动合并（可选把数量加起来）、A4 一页多枚带裁切线、换成 DataMatrix 或一维条形码给老扫描枪用。

## GS1 标签（零售 / 追溯用的 2D 码）

第 3 步「码制」选 **GS1**，再选好 GTIN（必填）、批号、有效期等各在哪一列——表头叫「商品条码」「批号」「有效期」这类名字会自动选好。可以打两种：

- **Digital Link 二维码**：零售收银台和手机都能扫，面向 GS1 Sunrise 2027
- **GS1 DataMatrix**：医药、生鲜追溯常用

GTIN 校验位、批号字符、日期都会检查，有问题的行直接在标签上写明原因。日期写成 Excel 日期（单元格设成哪种日期格式都行）、`2027-12-31` 或 `271231` 都行。同一 GTIN 的不同批号 / 有效期各印各的，不会被去重合并。

## 数据安全

表格只在你自己的浏览器里处理。页面用 CSP 从浏览器层面禁掉了一切网络请求——整个文件里搜不到 `fetch`、`XMLHttpRequest`，也没有 CDN、字体、统计、埋点。**下载下来断网打开，一样能用**，这是最踏实的验证方式。

别人发来的表格也可能是坏的，所以内容一律当纯文本处理，超大表格会先截断以免卡住浏览器。这些都已经做好了，正常用不用管。

<details>
<summary>技术细节（要过 IT / 安全审核时用得上）</summary>

<br>

**码里的内容 = 表格里看到的内容**：

- CSV 一律按文本读，不做任何类型推断：`000123`、`1E5`、20 位编号、`2028-01-01` 都原样进码，不会变成 `123`、`100000`、`12345678901234567000`、`46753`。
- xlsx / xls 取单元格的显示文本：设了 `000000` 格式的 123 是 `000123`，日期是 `2028-01-01` 而不是序列号；「常规」格式的长整数（如 EAN-13）保留完整数字，不会缩写成 `6.90123E+12`。筛选和合计用的是数字原值，所以显示成 `12%`、`1,234.50` 的列照样能比大小、能相加。
- Key 超过 300 字符的行不出码，标签上直接显示错误，状态栏会提示有几行——绝不把截断后的内容编进码里。

**CSV 编码**：带 BOM 的文件按 BOM（含 Excel「Unicode 文本」的 UTF-16）；没有 BOM 时先按 UTF-8 严格解码，不是 UTF-8 再按本地编码读——中文环境用 GBK（中文版 Excel 另存「CSV（逗号分隔）」的编码，状态栏会提示），其他语言环境用 Windows-1252。分隔符自动识别逗号、分号、Tab，也认 Excel 的 `sep=;` 首行。

**只认三种文件**：解析前先看文件头，只放行 xlsx（zip 内须是 Excel 的 OOXML 结构）、xls（OLE）和纯文本 CSV。ODS、Numbers、HTML 表格、SYLK 等 SheetJS 能自动识别的其它格式一律拒绝，不让它们进入解析器。CSV 用本项目自己的解析器，不经过 SheetJS。

**各项上限**：文件 60 MB、20 万行、单表 256 列、全部 sheet 合计 300 万单元格、预览渲染 2000 枚（超出时页数仍按全部统计，点打印会问你是否渲染全部）、一次最多打印 5000 枚（再多会提示你用「条数范围」分批打，并自动填好第一批的范围）。

**已做的防护**，每条都用构造的攻击样例实测过，不是只读代码下的结论：

- CSP 的 `script-src` **只放行页面里 6 段脚本各自的 SHA-256**，没有 `'unsafe-inline'`。就算页面被插进一段别的脚本，浏览器也会拒绝执行（实测拦截并报 CSP 违规）。改过任何一段脚本都要运行 `node build.mjs` 重新生成页面与哈希，CI 会核对。
- 全项目**零 `innerHTML` 写入**，表格内容只走 DOM 文本节点；CSP 额外开启 `require-trusted-types-for 'script'`，从平台层面堵死这类写入。含 `<img onerror>` / `<script>` / `<svg onload>` 的表格实测全部按纯文本打印。`tools/check.mjs` 会在 CI 里检查本项目代码中没有 `innerHTML` 等写入。
- 以表格内容为键的字典一律 `Object.create(null)`（解析结果从 Worker 传回时会变成普通对象，收到后先恢复成无原型字典）。表头与取值均为 `__proto__` / `constructor` 的表格实测 `Object.prototype` 零变化。
- **文件在 Web Worker 里解析**：界面不冻结，解析时可以点「取消解析」；超过 30 秒自动终止 Worker，内存随之释放。Worker 的脚本就是页面里已经被 CSP 哈希放行的 SheetJS 与数据解析模块原文，拼成 `blob:` 地址交给 Worker；CSP 只为此多放行 `worker-src blob:`，Trusted Types 也只多一条名为 `qrp-worker` 的策略，且它只接受页面刚生成的那一个地址。浏览器不支持（或 `file://` 下不允许）时自动退回主线程解析。`tools/check.mjs` 检查 Worker 只在一处创建、策略名与 CSP 白名单一致。
- SheetJS 用 0.20.3，已含 [CVE-2023-30533](https://cdn.sheetjs.com/advisories/CVE-2023-30533)（原型污染）与 [CVE-2024-22363](https://cdn.sheetjs.com/advisories/CVE-2024-22363)（ReDoS）修复。
- 超大表格展开前先夹到限额内——否则一个只有 2 个真实单元格的几 KB 文件可以声明 2560 万格（要 12.3 秒 / 463 MB），xlsx 最大能声明 170 亿格。这个预算由所有 sheet 共用，几 KB 的文件塞几百个 sheet 也放大不了。
- 防点击劫持：页面被嵌进别人的 iframe 时不显示界面，只提示「请直接打开」（含禁用脚本的沙箱 iframe）。
- 表头与非 Key 单元格截断到 300 字符；Key 超长按上面说的整行报错。

**两点如实说明**，日常使用没有实际影响：

- 在 GitHub Pages 上，防嵌入靠的是页面里的脚本判断，不是 `frame-ancestors` 响应头——它写在 `<meta>` 里不生效，而 Pages 不允许自定义响应头。要在协议层堵死，用下面「部署」里的 Cloudflare Pages 或内网 nginx：响应头带 `frame-ancestors 'none'`，浏览器直接拒绝嵌入，页面脚本判断仍保留作兜底。
- 压缩炸弹：一个几百 KB 的 xlsx 可以解压出几百 MB。解析在 Worker 里进行，界面不受影响，可随时取消，30 秒后自动终止并释放内存；但在终止之前，那个 Worker 仍会占用相应的内存。属自伤范畴（你自己选择打开的文件）。

**脚本指纹**（对 `<script>` 与 `</script>` 之间的全部内容按 UTF-8 计算，含首尾换行——与页面 `<meta>` 里 CSP 的哈希是同一个值，可以直接对照）：

| 段落 | 字节数 | SHA-256 (base64) |
|---|---|---|
| 防嵌入检测（本项目） | 71 | `sJIP2TkhTC3gxUuda+zAL21RgLbMEOPHpIGB+YUSpFA=` |
| SheetJS xlsx 0.20.3 | 951,973 | `qFyK9jreW+PVLclSCl29kHp+jEduqLp5FUaVPgN263Y=` |
| qrcode.js (Kazuhiko Arase) | 56,695 | `SccPE+y3tT+8QS58yj+woyV0V0yIAHOZfP0oYAOL1lA=` |
| 码制模块（本项目） | 20,467 | `R7aXJzydx82D7DWII2JuNbaLOzyFUENRnoGobbuSbeo=` |
| 数据解析模块（本项目） | 23,623 | `zpRz78P3KmLsONAButf1FkbeuTKWWSpX/aTmsa2WlEs=` |
| 应用逻辑（本项目） | 54,891 | `PQqw0qcA5PUbNQFYTaV4KXOHHZxW6RlMvBOBvIgUiUk=` |

> SheetJS 这份取自 npm 的 `@e965/xlsx` 镜像而非官方 <https://cdn.sheetjs.com>；版本号高于两个 CVE 的修复版本，也已用恶意文件实测未复现原型污染。若有供应链合规要求，建议自行从官方源替换同版本文件。两个第三方库的哈希钉在 `tools/check.mjs` 里，被改动一个字节 CI 都会失败。（旧版 README 记录的是去掉首尾换行后的值 `2HJ+3EsM…` / `uAoMx2wD…`，内容相同。）

**核对拿到的文件**：别人转来的 `index.html` 可能被改过（比如删掉了 CSP）。从 [Releases](https://github.com/foodsaid/QRprint/releases) 下载的版本附有 `SHA256SUMS` 和 GitHub 来源证明，可以这样核对：

```bash
sha256sum -c SHA256SUMS
```

```bash
gh attestation verify index.html -R foodsaid/QRprint
```

</details>

## 部署

直接用 GitHub Pages 或者双击文件就够了。想再加一层浏览器响应头（`frame-ancestors`、`nosniff`、`Cross-Origin-Opener-Policy` 等，GitHub Pages 设不了），有两种现成配置。两处响应头里的 CSP 和页面 `<meta>` 里的那条逐字相同，只多一条 `frame-ancestors 'none'`，`node tools/check.mjs` 会核对。

**Cloudflare Pages**：连上本仓库，构建命令留空、输出目录填 `/`。仓库根目录的 `_headers` 会自动生效。

**公司内网（docker + nginx）**：镜像里只有 `index.html` 一个文件，其它路径一律 404。

```bash
docker compose -f deploy/compose.yaml up -d --build
```

浏览器打开 `http://<服务器>:8080/`。已经在用 Cloudflare Tunnel 的话，在 Zero Trust 面板里把隧道的公共主机名指向 `http://qrprint:8080`，再带上隧道令牌启动：

```bash
TUNNEL_TOKEN=<隧道令牌> docker compose -f deploy/compose.yaml --profile tunnel up -d --build
```

部署好以后核对响应头：

```bash
curl -sI http://<服务器>:8080/ | grep -iE 'content-security|x-frame|nosniff|referrer|cross-origin|permissions'
```

公网地址也可以在 <https://securityheaders.com> 上检测。

<details>
<summary>想改代码</summary>

<br>

交付物始终是一个 `index.html`，但**不要直接改它**：源码分文件放在 `src/` 与 `vendor/`，由零依赖的构建脚本拼成单文件。

| 文件 | 内容 |
|---|---|
| `src/page.html` | 页面骨架：样式、HTML，以及每段脚本的位置（`<!-- @include … -->`）。标签排版的样式也在这里，改了会直接影响出纸 |
| `src/guard.js` | 防嵌入检测 |
| `src/codes.js` | 本项目实现的 Code 128 / DataMatrix / GS1 |
| `src/data.js` | 数据解析模块：文件识别、CSV / Excel 取值、表头别名 `ALIAS`、解析上限 `MAX*` |
| `src/app.js` | 应用逻辑：排版 `a4Metrics()` / `layoutA4()` / `layoutLabels()`、界面上限 `MAX*` |
| `vendor/` | [SheetJS](https://sheetjs.com)（Apache-2.0）与 [qrcode.js](http://www.d-project.com/)（MIT），与 `package.json` 登记的 npm 版本逐字节相同 |

**改完任何文件，运行这个**，再把 `index.html` 一起提交（否则 CSP 哈希对不上，整页脚本都会被浏览器拦下，CI 也会失败）：

```bash
node build.mjs
```

它按顺序拼装、算好 CSP 哈希写进页面，然后运行 `node tools/check.mjs --fix`，更新上面的指纹表和部署配置（`_headers`、`deploy/headers.conf`）里的 CSP 响应头，并检查没有未登记的脚本、内联事件属性和 `innerHTML` 写入。检查器本身也有测试（`node test/check.test.mjs`）：用 `</script >`、`--!>` 提前结束注释等浏览器认、简单正则容易漏的写法篡改页面，确认它一定会拒绝。CI 会重新构建一遍，与提交的 `index.html` 逐字节比较（`node build.mjs --check`），所以发布出去的文件一定就是这些源码拼出来的。

构建本身不需要 npm。两个第三方库的版本登记在 `package.json` 里，只是为了让 Dependabot 提醒升级；升级时把 `npm ci` 装好的新文件拷进 `vendor/`、重新构建、改 `tools/check.mjs` 里钉住的哈希，`node tools/vendor.mjs` 会核对 `vendor/` 与登记的版本逐字节一致。

测试只要 Node，无依赖：

```bash
node test/codes.test.mjs
```

```bash
node test/gs1.test.mjs
```

```bash
node test/data.test.mjs
```

都直接读 `src/` 与 `vendor/` 里的源码来跑，不需要先构建（另外核对 `index.html` 里确实是这份代码）。`codes` 609 项，覆盖 Code 128 的图案表不变量与编解码往返、DataMatrix 的 RS 校验子归零（52×52 按交错块分别校验） / 全尺寸放置双射性 / 位图往返、以及输出 SVG 无外部引用。`gs1.test.mjs` 跑的是姊妹项目 [qrbarcode](https://github.com/foodsaid/qrbarcode) 的同一份 GS1 测试向量（`test/gs1_vectors.json`，CI 会核对与上游逐字节相同），保证两边生成的 Digital Link 和元素串完全一致；GS1 DataMatrix 以 FNC1 开头、变长字段之间用 FNC1 分隔，交叉解码要求 zxing-cpp 识别为 `]d2`。`data` 覆盖 CSV / xlsx / xls 的取值是否与表格显示一致、日期单元格（含 1904 日期系统）、Key 超长报错、文件类型白名单、编码识别、展开预算与原型污染。CI 还会用无头 Chrome 打开页面，确认脚本在 CSP 下真的跑起来了。

**浏览器端到端测试**（`test/e2e/`）补上 Node 测不到的部分：真实的文件上传与 DOM 渲染（码图 alt 与标签文字逐个核对）、CSP 拦截注入脚本、iframe 嵌入（含 `_headers` 响应头生效时浏览器直接拒绝）、HTML / ODS 被拒、3 万行筛选性能、「打印全部」分批生成不冻结界面与超过 5000 枚的分批提示。依赖 `playwright-core`（只是驱动，不下载浏览器，用本机的 Chrome；`CHROME_PATH` 可指定路径），测试数据用 SheetJS 当场生成：

```bash
npm ci
```

```bash
npm run test:e2e
```

**真实解码器交叉验证**：CI 里把页面实际生成的二维码、Code 128、DataMatrix 导出成模块矩阵，交给与本项目毫无共同代码的 [zxing-cpp](https://github.com/zxing-cpp/zxing-cpp) 解码，逐个核对内容、码制和纠错等级（`test/crosscheck/`）。本地运行：

```bash
node test/crosscheck/export.mjs > symbols.json
pip install --require-hashes -r test/crosscheck/requirements.txt
python test/crosscheck/decode.py symbols.json
```

它发现过两个自测发现不了的问题，都已修复：二维码里的中文会变成乱码（现在统一按 UTF-8 编码），以及超过 174 个字符的 DataMatrix 扫不出来（52×52 起纠错码按 ISO/IEC 16022 分两块交错排列）。以后再发现、一时修不了的问题会记在 `test/crosscheck/known_failures.json`，CI 会如实显示。

投产前仍建议先用你的扫描枪试打一张。

> ⚠️ 拼装单文件时的坑（`build.mjs` 已经避开）：别把依赖源码放进 `String.replace()` 的替换串——qrcode.js 里有 `case '$' :`，会被当成 `$'` 替换模式展开，静默破坏那段脚本。构建一律用切片拼接。

</details>

---

需要在报表、ERP 或程序里按需生成码图（含 GS1 Digital Link、签名防伪码）？用姊妹项目 **[qrbarcode](https://github.com/foodsaid/qrbarcode)**（服务端 API）。批量打印标签、数据不出本机，用 QRprint。

MIT 许可。内联依赖沿用各自许可。QR Code 是 DENSO WAVE 的注册商标；Data Matrix 与 Code 128 是公开标准。
