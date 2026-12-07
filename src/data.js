/* =====================================================================
   QRPData — 文件识别与表格解析（本项目实现，不碰 DOM）
   ---------------------------------------------------------------------
   把「字节 → 行数据」这一段从应用逻辑里独立出来，便于在 Node 里直接测试
   （test/data.test.mjs 直接加载 src/data.js 跑）。不依赖任何第三方库：
   xlsx 用浏览器自带的 DecompressionStream 解压，XML 与数字格式都由本模块自己处理。

   核心原则：码里的内容必须和用户在表格里看到的一模一样。
   · CSV 一律按文本读，不做任何类型推断（000123、1E5、20 位编号、日期原样保留）。
     用自己的 RFC 4180 解析器，只认 CSV / TSV，不会把 HTML / SYLK / DIF 当表格读。
   · xlsx 取单元格的显示文本（Excel 里看到的样子）：数字格式按 Excel 规则自己排版，
     与 SheetJS SSF 做过约 200 万组差分测试（test/numfmt.test.mjs，有意的差异逐条登记）；
     设了 000000 格式的 123 → "000123"，日期 → "2028-01-01" 而不是序列号 46753。
     例外：「常规」格式的整数用原值，否则 6901234567892 会被缩写成 6.90123E+12。
     数值另存一份原值，供筛选与合计使用；日期另存一份 YYYY-MM-DD（GS1 用，
     不受单元格日期格式影响，也不受时区影响）。
   · 先看文件头：只放行 xlsx / xlsm（zip 内须是 OOXML 结构）与纯文本 CSV；
     xls（OLE）、xlsb、ODS、Numbers 等明确拒绝并提示另存为 xlsx。
   · 防压缩炸弹：解压总量上限 MAXUNZIP，按块流式解压、按 <row> 流式读取，超限即停。
   · Key 超过 MAXTEXT 不再静默截断，而是标成错误行，不出码。
   ===================================================================== */
var QRPData = (function(){
  "use strict";

  var MAXROWS  = 200000;   // 最多读入多少条数据行
  var MAXTEXT  = 300;      // 单格文本最大字符数（Key 超过则该行标错，不出码）
  var MAXCOLS  = 256;      // 单表最多处理多少列
  var MAXCELLS = 3000000;  // 整个文件（所有 sheet 合计）最多展开多少个单元格
  var MAXENUM  = 300;      // 超过这么多不同取值就不当枚举列
  var HDRSCAN  = 30;       // 表头最多往下找几行

  // 所有以外部数据为键的字典一律使用无原型对象，杜绝 __proto__ / constructor 原型污染
  function dict(){ return Object.create(null); }

  function clip(s){ s = String(s==null?"":s); return s.length>MAXTEXT ? s.slice(0,MAXTEXT) : s; }

  // 严格数字：整串必须是数字才算。用 parseFloat 会把 "0303000001-00" 认成 303000001，
  // 于是把编号类的 Key 误判成数值列。千分位逗号允许。
  var NUMRE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  function toNum(v){
    if(typeof v === "number") return v;
    if(v==null) return NaN;
    var s = String(v).trim().replace(/,/g,"");
    if(s === "" || !NUMRE.test(s)) return NaN;
    return parseFloat(s);
  }

  /* ---------------------------------------------------------- 文件识别 */
  // 带这些条目的 zip 是 ODS / Numbers 等其它格式，直接拒绝
  var ZIP_DENY = ["meta-inf/manifest.xml", "objectdata.xml", "index/document.iwa", "index.zip"];

  // 返回 "zip" | "ole" | "text"；其它情况抛出可直接展示给用户的错误
  function sniff(u8){
    if(u8.length >= 4 && u8[0]===0x50 && u8[1]===0x4B && u8[2]===0x03 && u8[3]===0x04){
      var names = zipNames(u8);
      if(!names) throw new Error("压缩包已损坏，无法读取");
      var low = names.map(function(s){ return s.toLowerCase().replace(/^\//, ""); });
      var deny = low.some(function(s){ return ZIP_DENY.indexOf(s) >= 0; });
      var ooxml = low.indexOf("[content_types].xml") >= 0 &&
                  low.some(function(s){ return s.slice(0,3) === "xl/"; });
      if(deny || !ooxml) throw new Error("只支持 Excel 的 .xlsx 与 .csv（不支持 ODS、Numbers 等格式，可先在原软件里另存为 xlsx）");
      return "zip";
    }
    if(u8.length >= 8 && u8[0]===0xD0 && u8[1]===0xCF && u8[2]===0x11 && u8[3]===0xE0 &&
       u8[4]===0xA1 && u8[5]===0xB1 && u8[6]===0x1A && u8[7]===0xE1) return "ole";
    return "text";
  }

  // 有 BOM 按 BOM；没有时先按 UTF-8 严格解码，不是 UTF-8 再按本地编码——
  // 中文环境用 GBK（中文版 Excel 另存「CSV（逗号分隔）」的编码），否则用 Windows-1252。
  function decodeText(u8, lang){
    var enc;
    if(u8[0]===0xEF && u8[1]===0xBB && u8[2]===0xBF) enc = "utf-8";
    else if(u8[0]===0xFF && u8[1]===0xFE) enc = "utf-16le";
    else if(u8[0]===0xFE && u8[1]===0xFF) enc = "utf-16be";
    var text;
    if(enc){ text = new TextDecoder(enc).decode(u8); enc = ""; }   // 有 BOM 不必提示编码
    else{
      try{ text = new TextDecoder("utf-8", {fatal:true}).decode(u8); enc = "utf-8"; }
      catch(err){
        enc = /^zh/i.test(lang || "") ? "gbk" : "windows-1252";
        text = new TextDecoder(enc).decode(u8);
      }
    }
    if(text.indexOf("\u0000") >= 0) throw new Error("不是文本表格，也不是 Excel 文件");
    if(/^\s*</.test(text)) throw new Error("这是网页或 XML 文件，不是 CSV。请在 Excel 里另存为 xlsx 或 csv 再试");
    return { text: text, enc: enc };
  }

  /* --------------------------------------------------------- CSV 解析 */
  // RFC 4180：双引号包裹、"" 转义、字段内可换行。分隔符自动识别（, ; Tab |），
  // 也认 Excel 的首行 sep=; 指令。所有值一律是字符串，不做类型推断。
  // 返回 { rows: [[字符串]], hit: 是否因上限被截断 }
  function parseCSV(text, budget){
    if(budget == null) budget = MAXCELLS;
    var i = 0, n = text.length, delim = null, hit = false;
    var m = /^sep=(.)\r?\n/i.exec(text.slice(0, 8));
    if(m){ delim = m[1]; i = m[0].length; }
    if(!delim){
      // 看第一条记录（引号外）里哪种分隔符最多
      var cnt = { ",":0, ";":0, "\t":0, "|":0 }, q = false;
      for(var j = i; j < n && j < i + 65536; j++){
        var ch = text[j];
        if(ch === '"') q = !q;
        else if(!q && (ch === "\n" || ch === "\r")) break;
        else if(!q && cnt[ch] !== undefined) cnt[ch]++;
      }
      delim = ",";
      [";", "\t", "|"].forEach(function(d){ if(cnt[d] > cnt[delim]) delim = d; });
    }
    var rows = [], row = [], cells = 0, maxRows = MAXROWS + HDRSCAN + 1;
    function endField(s){
      if(row.length < MAXCOLS) row.push(clipLoose(s));
      else hit = true;
    }
    function endRow(){
      rows.push(row); cells += Math.max(1, row.length); row = [];
      if(rows.length >= maxRows || cells >= budget){ hit = hit || i < n; return false; }
      return true;
    }
    while(i < n){
      var s;
      if(text[i] === '"'){
        var buf = [], st = ++i;
        for(;;){
          var e = text.indexOf('"', i);
          if(e < 0){ buf.push(text.slice(st)); i = n; break; }
          if(text[e+1] === '"'){ buf.push(text.slice(st, e + 1)); i = st = e + 2; continue; }
          buf.push(text.slice(st, e)); i = e + 1; break;
        }
        s = buf.join("");
        // 收尾引号后到分隔符之间的杂字符原样接上（不规范但常见）
        var t0 = i;
        while(i < n && text[i] !== delim && text[i] !== "\n" && text[i] !== "\r") i++;
        if(i > t0) s += text.slice(t0, i);
      }else{
        var t1 = i;
        while(i < n && text[i] !== delim && text[i] !== "\n" && text[i] !== "\r") i++;
        s = text.slice(t1, i);
      }
      endField(s);
      if(i >= n) break;
      if(text[i] === delim){ i++; if(i >= n) endField(""); continue; }
      if(text[i] === "\r" && text[i+1] === "\n") i++;
      i++;
      if(!endRow()) return { rows: rows, hit: hit };
    }
    if(row.length) rows.push(row);
    return { rows: rows, hit: hit };
  }
  // 解析阶段只防极端长度（留出余量，好让 Key 超长能被识别出来）；正式截断在 buildTable
  function clipLoose(s){ return s.length > MAXTEXT + 1 ? s.slice(0, MAXTEXT + 1) : s; }

  /* ------------------------------------------------------ 数字格式（显示文本） */
  // xlsx 里存的是数值和格式代码，单元格「看起来的样子」要自己按格式代码算出来。
  // 规则按 Excel：四舍五入在 15 位有效数字的十进制表示上做（与 Excel 显示一致，
  // 不按二进制浮点：1.005 显示成 1.01）；日期按 1900 / 1904 日期系统换算，
  // 1900 系统保留 Excel 沿袭 Lotus 的 1900-02-29。英文月份 / 星期名称。

  // 内置格式（numFmtId → 格式代码）。27–36、50–58 是中日韩区域的日期格式，与 14 号同样按
  // yyyy-mm-dd 显示；5–8 / 63–66 与 41–44 是会计 / 货币格式
  var BUILTIN_FMT = {
    0:"General", 1:"0", 2:"0.00", 3:"#,##0", 4:"#,##0.00", 9:"0%", 10:"0.00%", 11:"0.00E+00",
    12:"# ?/?", 13:"# ??/??", 14:"m/d/yy", 15:"d-mmm-yy", 16:"d-mmm", 17:"mmm-yy",
    18:"h:mm AM/PM", 19:"h:mm:ss AM/PM", 20:"h:mm", 21:"h:mm:ss", 22:"m/d/yy h:mm",
    37:"#,##0 ;(#,##0)", 38:"#,##0 ;[Red](#,##0)", 39:"#,##0.00;(#,##0.00)", 40:"#,##0.00;[Red](#,##0.00)",
    41:'_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
    42:'_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
    43:'_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
    44:'_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
    45:"mm:ss", 46:"[h]:mm:ss", 47:"mmss.0", 48:"##0.0E+0", 49:"@",
    56:'"上午/下午 "hh"時"mm"分"ss"秒 "',
    63:'"$"#,##0_);\\("$"#,##0\\)', 64:'"$"#,##0_);[Red]\\("$"#,##0\\)',
    65:'"$"#,##0.00_);\\("$"#,##0.00\\)', 66:'"$"#,##0.00_);[Red]\\("$"#,##0.00\\)'
  };
  var FMT_ALIAS = { 5:37, 6:38, 7:39, 8:40, 23:0, 24:0, 25:0, 26:0, 27:14, 28:14, 29:14, 30:14, 31:14,
                    32:21, 33:21, 34:21, 35:21, 36:14,
                    50:14, 51:14, 52:14, 53:14, 54:14, 55:14, 57:14, 58:14, 59:1, 60:2, 61:3, 62:4,
                    67:9, 68:10, 69:12, 70:13, 71:14, 72:14, 73:15, 74:16, 75:17, 76:20, 77:21, 78:22,
                    79:45, 80:46, 81:47, 82:0 };
  function builtinFmt(id){
    if(BUILTIN_FMT[id] !== undefined) return BUILTIN_FMT[id];
    if(FMT_ALIAS[id] !== undefined) return BUILTIN_FMT[FMT_ALIAS[id]];
    return "General";
  }
  var DATE_SHORT = "yyyy-mm-dd";          // 14 号「短日期」随系统区域变化，这里统一成 yyyy-mm-dd

  var MON = ["January","February","March","April","May","June","July","August","September",
             "October","November","December"];
  var DAY = ["Saturday","Sunday","Monday","Tuesday","Wednesday","Thursday","Friday"];

  // 格式代码 → 词法单元：{k:种类, s:文本, n:连续个数}
  // 种类：lit 字面量 | 0 # ? 数字占位 | . | , | % | E（含符号）| / | @ | gen
  //       y m d h s e（日期，n 为个数）| ampm | el（[h] [m] [s] 经过时间）
  function lexFmt(f){
    var out = [], i = 0, n = f.length, cond = null, ch, j;
    function lit(s){ var t = out[out.length-1]; if(t && t.k === "lit") t.s += s; else out.push({ k:"lit", s:s }); }
    while(i < n){
      ch = f[i];
      if(ch === '"'){ j = f.indexOf('"', i + 1); if(j < 0) j = n; lit(f.slice(i + 1, j)); i = j + 1; continue; }
      if(ch === "\\"){ if(i + 1 < n) lit(f[i + 1]); i += 2; continue; }
      if(ch === "_"){ lit(" "); i += 2; continue; }
      if(ch === "*"){ i += 2; continue; }
      if(ch === "["){
        j = f.indexOf("]", i); if(j < 0) j = n;
        var b = f.slice(i + 1, j); i = j + 1;
        if(/^(h+|m+|s+)$/i.test(b)) out.push({ k:"el", s:b[0].toLowerCase(), n:b.length });
        else if(b[0] === "$"){ var cur = b.slice(1).split("-")[0]; if(cur) lit(cur); }
        else if(/^[<>=]/.test(b)) cond = b;
        continue;                                   // 颜色、[DBNum1] 等不影响文字
      }
      if(/^general/i.test(f.slice(i, i + 7))){ out.push({ k:"gen" }); i += 7; continue; }
      if(/^am\/pm/i.test(f.slice(i, i + 5))){ out.push({ k:"ampm", s: f[i] === "a" ? "ap" : "AP", n:2 }); i += 5; continue; }
      if(/^a\/p/i.test(f.slice(i, i + 3))){ out.push({ k:"ampm", s: f[i] === "a" ? "ap" : "AP", n:1 }); i += 3; continue; }
      if((ch === "E" || ch === "e") && (f[i+1] === "+" || f[i+1] === "-")){ out.push({ k:"E", s:f[i+1] }); i += 2; continue; }
      var lo = ch.toLowerCase();
      if("ymdhse".indexOf(lo) >= 0){
        j = i; while(j < n && f[j].toLowerCase() === lo) j++;
        out.push({ k: lo === "e" ? "y" : lo, n: lo === "e" ? 4 : j - i }); i = j; continue;
      }
      if("0#?.,%/@".indexOf(ch) >= 0){ out.push({ k:ch }); i++; continue; }
      lit(ch); i++;
    }
    out.cond = cond;
    return out;
  }

  // 按 ; 分节（引号、反斜杠、方括号里的 ; 不算）
  function splitFmt(z){
    var secs = [], cur = "", q = false, br = false;
    for(var i = 0; i < z.length; i++){
      var ch = z[i];
      if(!br && ch === '"') q = !q;
      else if(!q && ch === "\\"){ cur += ch + (z[i+1] || ""); i++; continue; }
      else if(!q && ch === "[") br = true;
      else if(!q && ch === "]") br = false;
      else if(!q && !br && ch === ";"){ secs.push(cur); cur = ""; continue; }
      cur += ch;
    }
    secs.push(cur);
    return secs;
  }

  var fmtCache = dict();
  function compileFmt(z){
    var c = fmtCache[z];
    if(c) return c;
    var secs = splitFmt(z).map(lexFmt);
    secs.forEach(function(t){
      t.date = t.some(function(x){ return "ymdhs".indexOf(x.k) >= 0 || x.k === "ampm" || x.k === "el"; });
    });
    c = { secs: secs };
    if(Object.keys(fmtCache).length > 2000) fmtCache = dict();
    return (fmtCache[z] = c);
  }

  // 格式代码是不是日期 / 时间格式（决定该单元格另存 YYYY-MM-DD、不算数值）
  function isDateFmt(z){
    if(z == null || z === "") return false;
    var c = compileFmt(String(z));
    return c.secs[0].date && !c.secs[0].some(function(x){ return x.k === "gen"; });
  }

  /* ---- 十进制数字（避开二进制浮点的舍入误差）---- */
  // |v| → { d:"有效数字（15 位）", p:小数点在第几位之后 }
  function decimal(a){
    var s = a.toExponential(14), m = /^(\d)\.(\d+)e([+-]\d+)$/.exec(s);
    return { d: m[1] + m[2], p: parseInt(m[3], 10) + 1 };
  }
  // 四舍五入到小数点后 k 位 → [整数部分（无前导零，0 为 ""）, 小数部分（k 位）]
  function roundTo(a, k){
    if(a === 0) return ["", new Array(k + 1).join("0")];
    var x = decimal(a), d = x.d, p = x.p, keep = p + k, digits;
    if(keep < 0) return ["", new Array(k + 1).join("0")];
    if(keep >= d.length) digits = d + new Array(keep - d.length + 1).join("0");
    else{
      digits = d.slice(0, keep);
      if(d.charCodeAt(keep) >= 53){                 // >= "5"：进位
        var arr = digits.split(""), i = arr.length - 1;
        while(i >= 0 && arr[i] === "9"){ arr[i] = "0"; i--; }
        if(i < 0){ arr.unshift("1"); p++; } else arr[i] = String.fromCharCode(arr[i].charCodeAt(0) + 1);
        digits = arr.join("");
      }
    }
    // digits 表示 0.digits × 10^p：小数点在第 p 位之后（p ≤ 0 时前面还有 -p 个 0）
    var full = p > 0 ? digits : new Array(1 - p).join("0") + digits, il = p > 0 ? p : 0;
    var ip = full.slice(0, il).replace(/^0+/, ""), fp = full.slice(il);
    while(fp.length < k) fp += "0";
    return [ip, fp.slice(0, k)];
  }

  // General：Excel 在单元格里最多显示 11 个字符（与 SheetJS 的 SSF 规则一致）
  function stripZeros(s){ return s.indexOf(".") < 0 ? s : s.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0*$/, ""); }
  function expNorm(s){
    var m = /^(-?[\d.]+)[eE]([+-])(\d+)$/.exec(s);
    if(!m) return s;
    return stripZeros(m[1]) + "E" + m[2] + (m[3].length < 2 ? "0" : "") + m[3];
  }
  function generalNum(v){
    if(!isFinite(v)) return isNaN(v) ? "#NUM!" : "#DIV/0!";
    if(v === 0) return "0";
    if((v | 0) === v) return String(v);
    var V = Math.floor(Math.log(Math.abs(v)) * Math.LOG10E), w = v < 0 ? 12 : 11, o;
    if(V >= -4 && V <= -1) o = v.toPrecision(10 + V);
    else if(Math.abs(V) <= 9){
      o = stripZeros(v.toFixed(12));
      if(o.length > w){ o = v.toPrecision(10); if(o.length > w) o = v.toExponential(5); }
    }
    else if(V === 10) o = v.toFixed(10).slice(0, 12);
    else{
      o = stripZeros(v.toFixed(11));
      if(o.length > w || o === "0" || o === "-0") o = v.toPrecision(6);
    }
    return stripZeros(expNorm(o.toUpperCase()));
  }

  /* ---- 数字节 ---- */
  function fmtNumber(t, a){                           // a ≥ 0；负号由调用方决定
    var i, x, pct = 0, intT = [], fracT = [], expT = null, expDigits = 0, part = "int", sawDigit = false, sawGen = false;
    var hasSlash = t.some(function(x){ return x.k === "/"; });
    if(hasSlash && t.some(function(x){ return "0#?".indexOf(x.k) >= 0; })) return fmtFraction(t, a);
    for(i = 0; i < t.length; i++){
      x = t[i];
      if(x.k === "%") pct++;
      if(x.k === "gen"){ sawGen = true; (part === "int" ? intT : fracT).push({ k:"lit", s: generalNum(a) }); continue; }
      if(part === "exp"){ if(x.k === "0" || x.k === "#" || x.k === "?") expDigits++; else (expT.after = expT.after || []).push(x); continue; }
      if(x.k === "." && part === "int"){ part = "frac"; intT.dot = true; continue; }
      if(x.k === "E"){ part = "exp"; expT = { sign: x.s }; continue; }
      if(x.k === "0" || x.k === "#" || x.k === "?") sawDigit = true;
      (part === "int" ? intT : fracT).push(x);
    }
    // 千分位：两个数字占位之间的逗号；数字占位之后、小数点或结尾之前的逗号每个 ÷1000
    var group = false, scale = 0, lastDigit = -1;
    for(i = 0; i < intT.length; i++) if("0#?".indexOf(intT[i].k) >= 0) lastDigit = i;
    var firstDigit = -1;
    for(i = 0; i < intT.length; i++) if("0#?".indexOf(intT[i].k) >= 0){ firstDigit = i; break; }
    for(i = 0; i < intT.length; i++){
      if(intT[i].k !== ",") continue;
      if(i > lastDigit && lastDigit >= 0 && !intT.dot) scale++;
      else if(i > lastDigit && lastDigit >= 0 && intT.dot) scale++;
      else if(i > firstDigit && i < lastDigit) group = true;
    }
    a = a * Math.pow(100, pct) / Math.pow(1000, scale);
    var k = fracT.filter(function(x){ return "0#?".indexOf(x.k) >= 0; }).length;
    var nInt = intT.filter(function(x){ return "0#?".indexOf(x.k) >= 0; }).length;

    var e = 0;
    if(expT){
      if(a !== 0){
        var p = decimal(a).p - 1;                    // 10 的几次方
        var hashes = intT.some(function(x){ return x.k === "#"; });
        if(nInt > 1 && hashes) e = p - (((p % nInt) + nInt) % nInt);
        else e = p - Math.max(nInt, 1) + 1;
        var r0 = roundTo(a / Math.pow(10, e), k);
        if(r0[0].length > Math.max(nInt, 1)){ e += (nInt > 1 && hashes) ? nInt : 1; }
      }
      a = a === 0 ? 0 : a / Math.pow(10, e);
    }
    var r = roundTo(a, k), ip = r[0], fp = r[1];
    if(!sawDigit){
      if(sawGen) return t.map(function(x){ return x.k === "lit" ? x.s : x.k === "gen" ? generalNum(a) : ""; }).join("");
      // 没有数字占位（如纯文字格式 "-"）：只输出字面量
      return t.filter(function(x){ return x.k === "lit"; }).map(function(x){ return x.s; }).join("");
    }

    // 整数部分：从右往左填，多出来的数字都给最左边的占位
    var outInt = [], digits = ip.split(""), pos;
    var phs = [];
    for(i = 0; i < intT.length; i++) if("0#?".indexOf(intT[i].k) >= 0) phs.push(i);
    var fill = new Array(intT.length);
    for(pos = phs.length - 1; pos >= 0; pos--){
      var ph = intT[phs[pos]].k, ch;
      if(digits.length) ch = digits.pop();
      else ch = ph === "0" ? "0" : (ph === "?" ? " " : "");
      if(pos === 0 && digits.length){ ch = digits.join("") + ch; digits = []; }
      fill[phs[pos]] = ch;
    }
    if(!phs.length && ip) outInt.push(ip);
    var intStr = "";
    for(i = 0; i < intT.length; i++){
      x = intT[i];
      if(fill[i] !== undefined) intStr += "\u0000" + fill[i];      // 先打标记，后面按需加千分位
      else if(x.k === "lit") intStr += x.s;
      else if(x.k === "%") intStr += "%";
      else if(x.k === "/" ) intStr += "/";
    }
    if(outInt.length) intStr = outInt.join("") + intStr;
    // 千分位：对连续的数字串分组
    var numRun = intStr.replace(/\u0000/g, "");
    if(group){
      intStr = intStr.replace(/(?:\u0000[ \d]*)+/, function(m){
        var ds = m.replace(/\u0000/g, ""), lead = ds.match(/^ */)[0], body = ds.slice(lead.length);
        return lead + body.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      });
    }
    intStr = intStr.replace(/\u0000/g, "");

    // 小数部分：从左往右；末尾的 0 对 # 省略、对 ? 换成空格
    var fracStr = "", fi = 0, fd = fp.split(""), trail = fd.length;
    while(trail > 0 && fd[trail - 1] === "0") trail--;
    for(i = 0; i < fracT.length; i++){
      x = fracT[i];
      if("0#?".indexOf(x.k) >= 0){
        var dch = fd[fi];
        if(fi >= trail) fracStr += x.k === "0" ? "0" : (x.k === "?" ? " " : "");
        else fracStr += dch;
        fi++;
      }
      else if(x.k === "lit") fracStr += x.s;
      else if(x.k === "%") fracStr += "%";
    }
    var s = intStr + (intT.dot ? "." : "") + fracStr;
    if(expT){
      var es = String(Math.abs(e)); while(es.length < expDigits) es = "0" + es;
      s += "E" + (e < 0 ? "-" : (expT.sign === "+" ? "+" : "")) + es;
      if(expT.after) s += expT.after.map(function(x){ return x.k === "lit" ? x.s : ""; }).join("");
    }
    return s;
  }

  // 分数：# ?/? 、# ??/??、?/16 …
  function fmtFraction(t, a){
    var si = -1, i;
    for(i = 0; i < t.length; i++) if(t[i].k === "/"){ si = i; break; }
    var left = t.slice(0, si), right = t.slice(si + 1);
    // 分子是 / 左边紧挨着的一串占位；更左边被字面量隔开的占位是整数部分
    var numEnd = left.length - 1, numStart = numEnd;
    while(numStart > 0 && "0#?".indexOf(left[numStart - 1].k) >= 0) numStart--;
    var numPh = left.slice(numStart), wholePh = left.slice(0, numStart);
    var hasWhole = wholePh.some(function(x){ return "0#?".indexOf(x.k) >= 0; });
    var denPh = right.filter(function(x){ return "0#?".indexOf(x.k) >= 0; });
    var fixed = right.filter(function(x){ return x.k === "lit"; }).map(function(x){ return x.s; }).join("").match(/^\d+/);
    var whole = hasWhole ? Math.floor(a) : 0, rest = a - whole, num, den;
    if(fixed){ den = parseInt(fixed[0], 10); num = Math.round(rest * den); }
    else{
      var maxD = Math.pow(10, denPh.length) - 1, best = [0, 1], bestErr = Infinity;
      for(var q = 1; q <= maxD; q++){
        var pq = Math.round(rest * q), err = Math.abs(rest - pq / q);
        if(err < bestErr - 1e-12){ best = [pq, q]; bestErr = err; }
      }
      num = best[0]; den = best[1];
    }
    if(hasWhole && num === den){ whole++; num = 0; }
    function pad(n, ph, right){
      var s = String(n), len = ph.length;
      while(s.length < len) s = right ? s + " " : " " + s;
      return s;
    }
    var w = hasWhole ? String(whole) : "";
    if(hasWhole && whole === 0 && num !== 0) w = "";
    var lit = function(arr){ return arr.filter(function(x){ return x.k === "lit"; }).map(function(x){ return x.s; }).join(""); };
    if(num === 0 && hasWhole) return (w || "0") + new Array(lit(wholePh).length + numPh.length + 1 + (fixed ? fixed[0].length : denPh.length) + 1).join(" ");
    var wl = lit(wholePh);
    return (hasWhole ? (w ? w + wl : new Array(wl.length + 1 + (w ? 0 : 0)).join(" ")) : "") +
           pad(num, numPh) + "/" + (fixed ? fixed[0] : pad(den, denPh, true));
  }

  /* ---- 日期节 ---- */
  function fmtDate(t, v, date1904){
    if(v < 0 || v > 2958465) return "";            // Excel 显示 ####，这里给空
    var sub = 0, i, x;
    for(i = 0; i < t.length; i++){
      if(t[i].k === "s" || (t[i].k === "el" && t[i].s === "s")){
        if(t[i+1] && t[i+1].k === "."){ var j = i + 2; while(t[j] && t[j].k === "0"){ sub++; j++; } }
      }
    }
    var days = Math.floor(v), mul = Math.pow(10, sub), units = Math.round((v - days) * 86400 * mul);
    if(units >= 86400 * mul){ days++; units -= 86400 * mul; }
    var secs = Math.floor(units / mul), frac = units - secs * mul;
    var H = Math.floor(secs / 3600), M = Math.floor(secs / 60) % 60, S = secs % 60;
    var dn = days + (date1904 ? 1462 : 0), y, mo, d;
    if(!date1904 && days === 60){ y = 1900; mo = 2; d = 29; }
    else if(!date1904 && days === 0){ y = 1900; mo = 1; d = 0; }
    else{
      var base = (!date1904 && days < 60) ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
      var dt = new Date(base + dn * 86400000);
      y = dt.getUTCFullYear(); mo = dt.getUTCMonth() + 1; d = dt.getUTCDate();
    }
    var wd = ((dn % 7) + 7) % 7, ampm = t.some(function(x){ return x.k === "ampm"; });
    var totalS = days * 86400 + secs;
    function p2(n){ return n < 10 ? "0" + n : String(n); }
    // m / mm 紧跟在 h 后面、或紧挨在 s 前面时是「分钟」
    function isMinute(idx){
      for(var a2 = idx - 1; a2 >= 0; a2--){ var k = t[a2].k; if(k === "h" || (k === "el" && t[a2].s === "h")) return true; if("ymds".indexOf(k) >= 0 || k === "el") break; }
      for(var b2 = idx + 1; b2 < t.length; b2++){ var k2 = t[b2].k; if(k2 === "s" || (k2 === "el" && t[b2].s === "s")) return true; if("ymdh".indexOf(k2) >= 0 || k2 === "el") break; }
      return false;
    }
    var out = "";
    for(i = 0; i < t.length; i++){
      x = t[i];
      switch(x.k){
        case "y": out += x.n <= 2 ? p2(y % 100) : String(y); break;
        case "m":
          if(x.n <= 2 && isMinute(i)) out += x.n === 1 ? M : p2(M);
          else out += x.n === 1 ? mo : x.n === 2 ? p2(mo) : x.n === 3 ? MON[mo-1].slice(0,3) : x.n === 5 ? MON[mo-1][0] : MON[mo-1];
          break;
        case "d": out += x.n === 1 ? d : x.n === 2 ? p2(d) : x.n === 3 ? DAY[wd].slice(0,3) : DAY[wd]; break;
        case "h": { var h = ampm ? (H % 12 || 12) : H; out += x.n === 1 ? h : p2(h); break; }
        case "s": out += x.n === 1 ? S : p2(S); break;
        case "el": {
          var ev = x.s === "h" ? Math.floor(totalS / 3600) : x.s === "m" ? Math.floor(totalS / 60) : totalS;
          var es = String(ev); while(es.length < x.n) es = "0" + es; out += es; break;
        }
        case "ampm": out += x.n === 1 ? (H < 12 ? x.s[0] === "a" ? "a" : "A" : x.s[0] === "a" ? "p" : "P")
                                      : (H < 12 ? (x.s === "ap" ? "am" : "AM") : (x.s === "ap" ? "pm" : "PM")); break;
        case ".":
          if(t[i+1] && t[i+1].k === "0" && sub){
            var fs = String(frac); while(fs.length < sub) fs = "0" + fs;
            out += "." + fs; while(t[i+1] && t[i+1].k === "0") i++;
          }else out += ".";
          break;
        case "lit": out += x.s; break;
        case "0": out += "0"; break;
        case "/": out += "/"; break;
        case ",": out += ","; break;
        case "%": out += "%"; break;
        case "@": case "gen": break;
      }
    }
    return out;
  }

  function condOK(cond, v){
    var m = /^([<>=]+)\s*(-?[\d.]+)/.exec(cond || "");
    if(!m) return false;
    var n = parseFloat(m[2]);
    switch(m[1]){
      case "=": return v === n; case ">": return v > n; case ">=": return v >= n;
      case "<": return v < n; case "<=": return v <= n; case "<>": return v !== n;
    }
    return false;
  }

  // 数值 + 格式代码 → 显示文本；格式不认识时返回 null（调用方退回原值）
  function formatNumber(z, v, date1904){
    if(typeof z === "number") z = builtinFmt(z);
    if(z === "m/d/yy") z = DATE_SHORT;
    if(z == null || /^\s*general\s*$/i.test(z)) return generalNum(v);
    if(!isFinite(v)) return isNaN(v) ? "#NUM!" : "#DIV/0!";
    var secs = compileFmt(z).secs, sec, neg = v < 0, a = Math.abs(v), sign = false;
    if(secs[0].cond || (secs[1] && secs[1].cond)){
      // 带条件的格式，如 [>=100]0;[<0]-0.0;0.00
      if(condOK(secs[0].cond, v)) sec = secs[0];
      else if(secs[1] && condOK(secs[1].cond, v)) sec = secs[1];
      else sec = secs[secs[0].cond && secs[1] && secs[1].cond ? 2 : 1] || secs[0];
      sign = neg && !sec.cond;
    }
    else if(neg && secs.length >= 2) sec = secs[1];          // 负数节自带括号 / 负号，取绝对值
    else if(v === 0 && secs.length >= 3) sec = secs[2];
    else { sec = secs[0]; sign = neg; }
    if(!sec) return "";
    if(sec.date) return fmtDate(sec, v, date1904);
    if(sec.length === 1 && sec[0].k === "@") return generalNum(v);
    if(sec.length === 1 && sec[0].k === "gen") return (sign ? "-" : "") + generalNum(a);
    var s = fmtNumber(sec, a);
    if(sign) s = "-" + s;
    return s;
  }

  /* ------------------------------------------------------- xlsx 单元格取值 */
  // Excel 日期序列号 → YYYY-MM-DD。直接按 UTC 算，与浏览器时区无关；
  // 1900 日期系统里序列号 60 是并不存在的 1900-02-29（Excel 沿袭 Lotus 的错误），之前的要少算一天
  function serialISO(v, date1904){
    var days = Math.floor(v) + (date1904 ? 1462 : 0);
    var base = (!date1904 && days < 61) ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
    var t = new Date(base + days * 86400000);
    return isNaN(t) ? "" : t.toISOString().slice(0, 10);
  }

  // 返回 { s: 显示文本, n: 数值原值（仅数字单元格）, d: YYYY-MM-DD（仅日期单元格）}
  // isDate(z) 判断数字格式是不是日期格式（readSheet 传入本模块的 isDateFmt）
  function cellText(c, isDate, date1904){
    if(!c || c.t === "z") return { s: "" };
    if(c.t === "n"){
      var v = c.v, z = c.z;
      if(typeof z === "string" && isDate && isDate(z)){
        // 日期：显示文本按单元格格式（内置短日期统一成 yyyy-mm-dd），不算数值
        return { s: c.w != null ? String(c.w) : serialISO(v, date1904), d: serialISO(v, date1904) };
      }
      var general = (z == null || z === "General" || z === 0);
      // 常规格式的整数：Excel 的显示会被列宽影响，按 General 规则会缩写成 1.23457E+11，
      // 而条码/编号要的是完整数字
      if(general && Number.isInteger(v) && Math.abs(v) < 1e21) return { s: String(v), n: v };
      return { s: c.w != null ? String(c.w) : String(v), n: v };
    }
    if(c.t === "d"){                                   // 只在 cellDates 打开时出现，这里不开，留作兜底
      var dd = c.v instanceof Date ? c.v : new Date(c.v);
      var iso = isNaN(dd) ? "" : dd.toISOString().slice(0, 10);
      return { s: c.w != null ? String(c.w) : (iso || String(c.v)), d: iso || undefined };
    }
    if(c.t === "b") return { s: c.w != null ? String(c.w) : (c.v ? "TRUE" : "FALSE") };
    if(c.t === "e") return { s: c.w != null ? String(c.w) : "#ERR" };
    return { s: c.v == null ? "" : String(c.v) };
  }

  // 声明的范围（<dimension>）跟真正有几个单元格无关：几 KB 的 xlsx 可以声明 A1:XFD1048576（170 亿格）。
  // 先把范围夹到预算之内再展开。预算由所有 sheet 共用，几 KB 塞几百个 sheet 也放大不了。
  // sh 为 readSheet 的结果；返回 { text:[[字符串]], num:[稀疏数值行|undefined], dat:[稀疏日期行|undefined], cells, hit }；
  // 无可展开范围返回 null
  var EMPTY = { s: "" };
  function sheetGrid(sh, budget){
    if(!sh || !sh.ref || budget <= 0) return null;
    var r = sh.ref;
    var nc = r.e.c - r.s.c + 1, nr = r.e.r - r.s.r + 1;
    if(!(nc > 0) || !(nr > 0)) return null;
    var hit = !!sh.hit;
    if(nc > MAXCOLS){ nc = MAXCOLS; hit = true; }
    if(nc > budget){ nc = budget; hit = true; }     // 剩余预算不够一整行：预算是硬上限
    var maxRows = Math.min(Math.floor(budget / nc), MAXROWS + HDRSCAN + 1);
    if(nr > maxRows){ nr = maxRows; hit = true; }
    var text = [], num = [], dat = [];
    for(var y = 0; y < nr; y++){
      var row = sh.rows.get(r.s.r + y), tr = new Array(nc), nrow, drow;
      for(var c = 0; c < nc; c++){
        var ct = (row && row[r.s.c + c]) || EMPTY;
        tr[c] = clipLoose(ct.s.trim());
        if(ct.n !== undefined){ (nrow || (nrow = []))[c] = ct.n; }
        if(ct.d){ (drow || (drow = []))[c] = ct.d; }
      }
      text.push(tr); num.push(nrow); dat.push(drow);
      nrow = drow = undefined;               // var 在循环里不会重新初始化，必须手动清空
    }
    return { text: text, num: num, dat: dat, cells: nc * nr, hit: hit };
  }

  /* -------------------------------------------------- xlsx 读取（不用第三方库） */
  // xlsx 是一个 zip，里面是几份 XML。这里只读需要的部分：
  //   _rels/.rels → 工作簿在哪；xl/workbook.xml 与它的 rels → 各 sheet 的顺序与文件；
  //   xl/sharedStrings.xml → 文本；xl/styles.xml → 每个单元格的数字格式；xl/worksheets/*.xml → 单元格。
  // 解压用浏览器自带的 DecompressionStream；XML 用下面这个只认标签与文本的小扫描器
  // （Worker 里没有 DOMParser），不解析 DTD / 实体声明，不会去加载任何外部资源。
  // 工作表边解压边按 <row> 处理，读够行数或预算就停下，不会先把几百 MB 的 XML 拼成一个字符串。
  var MAXUNZIP  = 400 * 1048576;   // 整个文件解压后的总字节上限（防压缩炸弹）
  var MAXPART   = 64 * 1048576;    // sharedStrings / styles / workbook 等单份 XML 的上限
  var MAXROWXML = 16 * 1048576;    // 单个 <row> 的 XML 上限

  // zip 中央目录 → [{ name, method, csize, usize, off, flags }]；不是合法 zip 返回 null
  function zipEntries(u8){
    var n = u8.length, i, eocd = -1;
    function u16(p){ return u8[p] | (u8[p+1] << 8); }
    function u32(p){ return (u8[p] | (u8[p+1] << 8) | (u8[p+2] << 16)) + u8[p+3] * 16777216; }
    for(i = n - 22; i >= 0 && i >= n - 22 - 65535; i--){
      if(u8[i]===0x50 && u8[i+1]===0x4B && u8[i+2]===0x05 && u8[i+3]===0x06){ eocd = i; break; }
    }
    if(eocd < 0) return null;
    var count = u16(eocd + 10), off = u32(eocd + 16);
    if(count === 0xFFFF || off === 0xFFFFFFFF){            // zip64
      var loc = eocd - 20;
      if(loc < 0 || u32(loc) !== 0x07064B50) return null;
      var z = u32(loc + 8);
      if(z + 56 > n || u32(z) !== 0x06064B50) return null;
      count = u32(z + 32); off = u32(z + 48);
    }
    var out = [], p = off;
    for(i = 0; i < count && i < 100000; i++){
      if(p + 46 > n || u32(p) !== 0x02014B50) return null;
      var ln = u16(p + 28), le = u16(p + 30), lc = u16(p + 32);
      if(p + 46 + ln > n) return null;
      var s = "";
      for(var k = 0; k < ln; k++) s += String.fromCharCode(u8[p + 46 + k]);
      out.push({ name: s, flags: u16(p + 8), method: u16(p + 10), csize: u32(p + 20), usize: u32(p + 24),
                 off: u32(p + 42) });
      p += 46 + ln + le + lc;
    }
    return out;
  }
  function zipNames(u8){
    var e = zipEntries(u8);
    return e ? e.map(function(x){ return x.name; }) : null;
  }

  // 解压一个条目，按块交给 onChunk（返回 false 表示够了，停止解压）。ctx.left 是剩余的解压预算
  function inflate(u8, e, ctx, onChunk){
    var p = e.off;
    if(p + 30 > u8.length || u8[p] !== 0x50 || u8[p+1] !== 0x4B || u8[p+2] !== 0x03 || u8[p+3] !== 0x04){
      return Promise.reject(new Error("压缩包已损坏，无法读取"));
    }
    if(e.flags & 1) return Promise.reject(new Error("文件有密码保护：请在 Excel 里取消密码后另存再试"));
    var start = p + 30 + (u8[p+26] | (u8[p+27] << 8)) + (u8[p+28] | (u8[p+29] << 8));
    var data = u8.subarray(start, start + e.csize);
    if(start + e.csize > u8.length) return Promise.reject(new Error("压缩包已损坏，无法读取"));
    function take(chunk){
      ctx.left -= chunk.length;
      if(ctx.left < 0) throw new Error("文件解压后超过 " + Math.round(ctx.cap / 1048576) +
                                       " MB，已停止读取（可能是压缩炸弹，或表格过大）");
      return onChunk(chunk);
    }
    if(e.method === 0){
      return new Promise(function(ok){
        for(var i = 0; i < data.length; i += 1048576){ if(take(data.subarray(i, i + 1048576)) === false) break; }
        ok();
      });
    }
    if(e.method !== 8) return Promise.reject(new Error("不支持的压缩方式，请在 Excel 里另存为 xlsx 再试"));
    // 需要 DecompressionStream 且支持 deflate-raw：Chrome / Edge 103、Firefox 113、Safari 16.4 起。
    // Chrome 80–102 有 DecompressionStream 但不认 deflate-raw，构造时抛 TypeError，同样按「版本过旧」提示
    var OLD = "浏览器版本过旧，无法读取 xlsx（请升级浏览器，或另存为 CSV）", ds;
    try{ ds = new DecompressionStream("deflate-raw"); }catch(err){ return Promise.reject(new Error(OLD)); }
    var rs = new ReadableStream({ start: function(c){ c.enqueue(data); c.close(); } }).pipeThrough(ds);
    var reader = rs.getReader();
    function pump(){
      return reader.read().then(function(r){
        if(r.done) return;
        var more;
        try{ more = take(r.value); }catch(err){ reader.cancel().catch(function(){}); throw err; }
        if(more === false){ reader.cancel().catch(function(){}); return; }
        return pump();
      }, function(){ throw new Error("压缩包已损坏，无法解压"); });
    }
    return pump();
  }

  function readPart(u8, e, ctx){
    if(e.usize > MAXPART) return Promise.reject(new Error("文件里的 " + e.name + " 过大，已停止读取"));
    var parts = [], size = 0;
    return inflate(u8, e, ctx, function(c){
      size += c.length;
      if(size > MAXPART) throw new Error("文件里的 " + e.name + " 过大，已停止读取");
      parts.push(c.slice());
    }).then(function(){
      var all = new Uint8Array(size), o = 0;
      parts.forEach(function(c){ all.set(c, o); o += c.length; });
      return new TextDecoder("utf-8").decode(all);
    });
  }

  /* ---- 最小 XML 扫描器 ---- */
  var ENT = { amp:"&", lt:"<", gt:">", quot:'"', apos:"'" };
  function unxml(s){
    if(s.indexOf("&") >= 0){
      s = s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, function(m, g){
        if(g[0] !== "#") return ENT[g];
        var cp = g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
      });
    }
    // Excel 把控制字符写成 _xHHHH_（下划线本身写成 _x005F_）
    if(s.indexOf("_x") >= 0) s = s.replace(/_x([0-9A-Fa-f]{4})_/g, function(m, h){ return String.fromCharCode(parseInt(h, 16)); });
    return s;
  }
  function localName(n){ var i = n.indexOf(":"); return i < 0 ? n : n.slice(i + 1); }
  // 属性：键为本地名（r:id → id），值已反转义
  function attrsOf(s){
    var a = dict(), re = /([^\s=\/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m;
    while((m = re.exec(s))) a[localName(m[1])] = unxml(m[2] !== undefined ? m[2] : m[3]);
    return a;
  }
  // 依次报告开始标签 / 结束标签 / 文本。属性值里允许出现 >（数字格式 [>=100] 就有）
  function sax(xml, h){
    var i = 0, n = xml.length;
    while(i < n){
      var lt = xml.indexOf("<", i);
      if(lt < 0){ if(h.text) h.text(xml.slice(i)); break; }
      if(lt > i && h.text) h.text(xml.slice(i, lt));
      if(xml.startsWith("<!--", lt)){ var ce = xml.indexOf("-->", lt + 4); i = ce < 0 ? n : ce + 3; continue; }
      if(xml.startsWith("<![CDATA[", lt)){
        var de = xml.indexOf("]]>", lt + 9); if(de < 0) de = n;
        if(h.cdata) h.cdata(xml.slice(lt + 9, de)); i = de + 3; continue;
      }
      if(xml[lt + 1] === "?" || xml[lt + 1] === "!"){ var pe = xml.indexOf(">", lt); i = pe < 0 ? n : pe + 1; continue; }
      var gt = xml.indexOf(">", lt);
      while(gt >= 0){                                   // 引号成对才算标签结束
        var seg = xml.slice(lt, gt), q = 0;
        for(var k = seg.indexOf('"'); k >= 0; k = seg.indexOf('"', k + 1)) q++;
        if(q % 2 === 0) break;
        gt = xml.indexOf(">", gt + 1);
      }
      if(gt < 0) break;
      var tag = xml.slice(lt + 1, gt);
      if(tag[0] === "/"){ if(h.close) h.close(localName(tag.slice(1).trim())); }
      else{
        var self = tag[tag.length - 1] === "/";
        if(self) tag = tag.slice(0, -1);
        var sp = tag.search(/\s/), name = localName(sp < 0 ? tag : tag.slice(0, sp));
        if(h.open) h.open(name, sp < 0 ? "" : tag.slice(sp));
        if(self && h.close) h.close(name);
      }
      i = gt + 1;
    }
  }

  // "B12" → { r:11, c:1 }；"$B$12" 也认
  function decodeCell(ref){
    var m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref || "");
    if(!m) return null;
    var c = 0, L = m[1].toUpperCase();
    for(var i = 0; i < L.length; i++) c = c * 26 + (L.charCodeAt(i) - 64);
    return { r: parseInt(m[2], 10) - 1, c: c - 1 };
  }
  function decodeRange(ref){
    var p = String(ref || "").split(":"), s = decodeCell(p[0]), e = p.length > 1 ? decodeCell(p[1]) : s;
    if(!s || !e) return null;
    return { s:{ r:Math.min(s.r, e.r), c:Math.min(s.c, e.c) }, e:{ r:Math.max(s.r, e.r), c:Math.max(s.c, e.c) } };
  }

  function resolvePath(base, target){
    var t = String(target || "").replace(/\\/g, "/"), parts;
    if(t[0] === "/") parts = t.slice(1).split("/");
    else parts = (base ? base + "/" : "").concat(t).split("/");
    var out = [];
    parts.forEach(function(p){ if(p === "..") out.pop(); else if(p !== "." && p !== "") out.push(p); });
    return out.join("/");
  }
  function relsOf(xml){
    var map = dict();
    sax(xml, { open: function(n, a){ if(n === "Relationship"){ a = attrsOf(a); if(a.Id) map[a.Id] = a; } } });
    return map;
  }

  // styles.xml → cellXfs 下标 → 格式代码
  function stylesOf(xml){
    var fmts = dict(), xf = [], where = "";
    sax(xml, {
      open: function(n, a){
        if(n === "cellXfs" || n === "cellStyleXfs" || n === "numFmts") where = n;
        else if(n === "numFmt"){ a = attrsOf(a); if(a.numFmtId != null) fmts[a.numFmtId] = a.formatCode; }
        else if(n === "xf" && where === "cellXfs"){ a = attrsOf(a); xf.push(parseInt(a.numFmtId || "0", 10) || 0); }
      },
      close: function(n){ if(n === where) where = ""; }
    });
    return xf.map(function(id){ return fmts[id] != null ? fmts[id] : builtinFmt(id); });
  }

  function sharedStringsOf(xml){
    var out = [], buf = null, rph = 0, inT = false;
    sax(xml, {
      open: function(n){
        if(n === "si"){ buf = []; rph = 0; }
        else if(n === "rPh" || n === "phoneticPr") rph++;
        else if(n === "t") inT = true;
      },
      close: function(n){
        if(n === "si"){ out.push(buf ? buf.join("") : ""); buf = null; }
        else if(n === "rPh" || n === "phoneticPr") rph--;
        else if(n === "t") inT = false;
      },
      text: function(s){ if(buf && inT && !rph) buf.push(unxml(s)); },
      cdata: function(s){ if(buf && inT && !rph) buf.push(s); }
    });
    return out;
  }

  // 工作表：流式解压，按 <row> 处理。返回 { ref, rows:Map(行号 → 稀疏数组[列号] = 取值), hit }
  //   取值即 cellText 的结果 { s, n, d }
  function readSheet(u8, e, ctx, budget, sst, fmts, date1904){
    var dec = new TextDecoder("utf-8"), buf = "", pos = 0, dim = null, rows = new Map();
    var stored = 0, hit = false, rowCap = -1, prevRow = -1, minC = Infinity, maxC = -1, minR = Infinity, maxR = -1;
    var reRow = /<(?:[A-Za-z_][\w.-]*:)?row[\s>\/]/g, reEnd = /<\/(?:[A-Za-z_][\w.-]*:)?row\s*>/g;
    var reStop = /<\/(?:[A-Za-z_][\w.-]*:)?sheetData\s*>|<(?:[A-Za-z_][\w.-]*:)?sheetData\s*\/>/g;
    var started = false, done = false;

    function cellOf(t, v, isText, s){
      var c;
      if(t === "s"){ var k = parseInt(v, 10); c = { t:"s", v: sst[k] != null ? sst[k] : "" }; }
      else if(t === "inlineStr") c = { t:"s", v: isText };
      else if(t === "str") c = { t:"s", v: v };
      else if(t === "b") c = { t:"b", v: v === "1" || v === "true" };
      else if(t === "e") c = { t:"e", v: v, w: v };
      else{
        var z = fmts[s] != null ? fmts[s] : "General", num;
        if(t === "d"){                                     // ISO 日期（Strict OOXML 偶见）→ 序列号
          var ms = Date.parse(v.length <= 10 ? v + "T00:00:00Z" : (/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v + "Z"));
          if(isNaN(ms)) return { t:"s", v: v };
          num = ms / 86400000 + 25569 - (date1904 ? 1462 : 0);
          if(!isDateFmt(z)) z = "yyyy-mm-dd";
        }
        else num = Number(v);
        if(v === "" || isNaN(num)) return v === "" ? null : { t:"s", v: v };
        c = { t:"n", v: num, z: z, w: formatNumber(z, num, date1904) };
      }
      return c;
    }

    function doRow(xml){
      var col = -1, ra = null, cell = null, vbuf = null, tbuf = null, inIs = 0, rph = 0, row = null, rIdx = -1;
      sax(xml, {
        open: function(n, a){
          if(n === "row"){
            ra = attrsOf(a);
            rIdx = ra.r ? parseInt(ra.r, 10) - 1 : prevRow + 1;
            if(!(rIdx >= 0)) rIdx = prevRow + 1;
            prevRow = rIdx;
          }
          else if(n === "c"){ cell = attrsOf(a); vbuf = null; tbuf = null; }
          else if(n === "v" && cell) vbuf = [];
          else if(n === "is" && cell){ inIs++; tbuf = []; }
          else if(n === "rPh") rph++;
          else if(n === "t" && inIs) tbuf.inT = true;
        },
        close: function(n){
          if(n === "c" && cell){
            var p = cell.r ? decodeCell(cell.r) : null;
            col = p ? p.c : col + 1;
            var t = cell.t || "n";
            // 没有 <v> 的单元格（只设了样式）当作空格，与 Excel 一致
            var c = (vbuf || t === "inlineStr")
              ? cellOf(t, vbuf ? unxml(vbuf.join("")) : "", tbuf ? tbuf.join("") : "", parseInt(cell.s || "0", 10) || 0)
              : null;
            if(c){
              if(rowCap >= 0 && rIdx > rowCap){ hit = true; }
              else if(stored >= budget){ hit = true; }
              else{
                if(!row){ row = rows.get(rIdx); if(!row){ row = []; rows.set(rIdx, row); } }
                row[col] = cellText(c, isDateFmt, date1904);
                stored++;
                if(col < minC) minC = col; if(col > maxC) maxC = col;
                if(rIdx < minR) minR = rIdx; if(rIdx > maxR) maxR = rIdx;
              }
            }
            cell = null;
          }
          else if(n === "is") inIs--;
          else if(n === "rPh") rph--;
          else if(n === "t" && tbuf) tbuf.inT = false;
        },
        text: function(s){
          if(vbuf) vbuf.push(s);
          else if(tbuf && tbuf.inT && !rph) tbuf.push(unxml(s));
        },
        cdata: function(s){ if(vbuf) vbuf.push(s); else if(tbuf && tbuf.inT && !rph) tbuf.push(s); }
      });
      // 能放进表格的最后一行：第一行（或 <dimension> 的起始行）往下 MAXROWS + 表头扫描行
      if(rowCap < 0 && rIdx >= 0){
        rowCap = Math.min(dim ? dim.s.r : rIdx, rIdx) + MAXROWS + HDRSCAN + 1;
      }
      if((rowCap >= 0 && rIdx > rowCap) || stored >= budget){ hit = true; return false; }
      return true;
    }

    function process(){
      if(!started){
        var sd = /<(?:[A-Za-z_][\w.-]*:)?sheetData[\s>\/]/.exec(buf);
        var head = sd ? buf.slice(0, sd.index) : buf;
        var dm = /<(?:[A-Za-z_][\w.-]*:)?dimension\b[^>]*?\bref\s*=\s*["']([^"']*)["']/.exec(head);
        if(dm) dim = decodeRange(dm[1]);
        if(!sd){ if(buf.length > MAXROWXML) throw new Error("工作表格式异常，无法读取"); return true; }
        started = true; pos = sd.index;
      }
      for(;;){
        reRow.lastIndex = pos; reStop.lastIndex = pos;
        var m = reRow.exec(buf), st = reStop.exec(buf);
        if(st && (!m || st.index < m.index)){ done = true; return false; }
        if(!m){ buf = buf.slice(Math.max(pos, buf.length - 64)); pos = 0; return true; }
        var gt = buf.indexOf(">", m.index);
        if(gt < 0){ buf = buf.slice(m.index); pos = 0; return true; }
        if(buf[gt - 1] === "/"){ pos = gt + 1; continue; }         // <row .../> 空行
        reEnd.lastIndex = gt;
        var en = reEnd.exec(buf);
        if(!en){
          if(buf.length - m.index > MAXROWXML) throw new Error("工作表里有一行过大，已停止读取");
          buf = buf.slice(m.index); pos = 0; return true;
        }
        var more = doRow(buf.slice(m.index, en.index + en[0].length));
        pos = en.index + en[0].length;
        if(!more) return false;
      }
    }

    return inflate(u8, e, ctx, function(chunk){
      buf += dec.decode(chunk, { stream: true });
      return process();
    }).then(function(){
      if(!done) { buf += dec.decode(); process(); }
      var ref = null;
      if(maxC >= 0) ref = { s:{ r:minR, c:minC }, e:{ r:maxR, c:maxC } };
      if(dim){
        ref = ref ? { s:{ r:Math.min(ref.s.r, dim.s.r), c:Math.min(ref.s.c, dim.s.c) },
                      e:{ r:Math.max(ref.e.r, dim.e.r), c:Math.max(ref.e.c, dim.e.c) } } : dim;
      }
      return { ref: ref, rows: rows, hit: hit };
    });
  }

  // 工作簿 → [{ name, entry }]，并读出共享字符串、样式与日期系统
  function readBook(u8, ctx){
    var entries = zipEntries(u8), byName = new Map();
    entries.forEach(function(e){ byName.set(e.name.replace(/^\//, "").toLowerCase(), e); });
    function get(path){ return byName.get(String(path).toLowerCase()) || null; }
    function text(path){ var e = get(path); return e ? readPart(u8, e, ctx) : Promise.resolve(null); }
    var wbPath = "xl/workbook.xml";
    return text("_rels/.rels").then(function(x){
      if(x){
        var r = relsOf(x);
        for(var id in r) if(/\/officeDocument$/.test(r[id].Type || "")) wbPath = resolvePath("", r[id].Target);
      }
      if(/\.bin$/i.test(wbPath)) throw new Error("不支持 xlsb（二进制工作簿）：请在 Excel 里另存为 .xlsx 再试");
      var dir = wbPath.indexOf("/") >= 0 ? wbPath.slice(0, wbPath.lastIndexOf("/")) : "";
      var relPath = (dir ? dir + "/" : "") + "_rels/" + wbPath.slice(wbPath.lastIndexOf("/") + 1) + ".rels";
      return Promise.all([text(wbPath), text(relPath)]).then(function(r){
        if(!r[0]) throw new Error("不是有效的 xlsx 文件（找不到工作簿）");
        var rels = r[1] ? relsOf(r[1]) : dict(), sheets = [], date1904 = false, sstPath = null, stylePath = null;
        sax(r[0], { open: function(n, a){
          if(n === "workbookPr"){ a = attrsOf(a); date1904 = a.date1904 === "1" || a.date1904 === "true"; }
          else if(n === "sheet"){
            a = attrsOf(a);
            var rel = rels[a.id];
            if(rel && /\/worksheet$/.test(rel.Type || "")) sheets.push({ name: a.name, path: resolvePath(dir, rel.Target) });
          }
        } });
        for(var id in rels){
          var ty = rels[id].Type || "";
          if(/\/sharedStrings$/.test(ty)) sstPath = resolvePath(dir, rels[id].Target);
          else if(/\/styles$/.test(ty)) stylePath = resolvePath(dir, rels[id].Target);
        }
        return Promise.all([sstPath ? text(sstPath) : null, stylePath ? text(stylePath) : null]).then(function(p){
          return { sheets: sheets.map(function(s){ return { name: s.name, entry: get(s.path) }; }),
                   sst: p[0] ? sharedStringsOf(p[0]) : [], fmts: p[1] ? stylesOf(p[1]) : [], date1904: date1904 };
        });
      });
    });
  }

  var XLS_MSG = "不支持 .xls（Excel 97-2003 格式）：请在 Excel 里「另存为」.xlsx 再试";

  // 字节 → Promise<{ grids:[{text,num,dat}], enc, truncated }>
  // limits.maxUnzip 只给测试用，只能调低解压上限（不必真造 400 MB 的炸弹），不能调高
  function readFile(u8, lang, limits){
    return Promise.resolve().then(function(){
      var kind = sniff(u8);
      if(kind === "text"){
        var dt = decodeText(u8, lang);
        var p = parseCSV(dt.text, MAXCELLS);
        return { grids: [{ text: p.rows, num: [], dat: [] }], enc: dt.enc, truncated: p.hit };
      }
      if(kind === "ole") throw new Error(XLS_MSG);
      var cap = Math.min(MAXUNZIP, (limits && limits.maxUnzip) || MAXUNZIP);
      var ctx = { left: cap, cap: cap }, budget = MAXCELLS, grids = [], truncated = false;
      return readBook(u8, ctx).then(function(bk){
        var i = 0;
        function next(){
          while(i < bk.sheets.length && !bk.sheets[i].entry) i++;
          if(i >= bk.sheets.length) return { grids: grids, enc: "", truncated: truncated };
          if(budget <= 0){ truncated = true; return { grids: grids, enc: "", truncated: truncated }; }
          var s = bk.sheets[i++];
          return readSheet(u8, s.entry, ctx, budget, bk.sst, bk.fmts, bk.date1904).then(function(sh){
            var g = sheetGrid(sh, budget);           // 空 sheet 返回 null，不占预算
            if(g){ if(g.hit) truncated = true; budget -= g.cells; grids.push(g); }
            return next();
          });
        }
        return next();
      });
    });
  }

  /* --------------------------------------------------- 表头识别与建表 */
  function norm(s){ return String(s==null?"":s).toLowerCase().replace(/[\s._\-()（）]/g,""); }

  // 表头别名（大小写/空格/点/下划线/括号 无关）
  //   item —— 码图内容列，必需；认不出时退回第 1 列
  //   desc —— 默认勾选的描述列（只是个默认勾选，用户随时可改）
  var ALIAS = {
    item : ["key","itemno","itemcode","itemnumber","itemid","code","id","no","number",
            "barcode","sn","serialno","partno","partnumber",
            "物料号","物料编号","物料代码","项目编号","品番","料号","编码","编号","代码",
            "条码","条形码","序列号","关键字","主键"],
    desc : ["itemdescription","description","itemname","name","title",
            "物料描述","描述","品名","物料名称","名称","标题","说明"]
  };

  // 先按别名找 Key 列；找不到就退回「前 30 行里第一行有 ≥2 个非空单元格的行」作表头、第 1 列作 Key
  function locateHeader(aoa){
    var limit = Math.min(aoa.length, HDRSCAN), i, c;
    for(i=0; i<limit; i++){
      var r = aoa[i] || [], cm = {};
      for(c=0;c<r.length;c++){
        var n = norm(r[c]); if(!n) continue;
        for(var key in ALIAS){
          if(cm[key]!==undefined) continue;
          if(ALIAS[key].indexOf(n) >= 0){ cm[key]=c; break; }
        }
      }
      if(cm.item!==undefined) return { headerRow:i, colMap:cm, fallback:false };
    }
    for(i=0; i<limit; i++){
      var row = aoa[i] || [];
      var filled = 0, firstIdx = -1;
      for(c=0;c<row.length;c++){
        if(String(row[c]==null?"":row[c]).trim()!==""){ filled++; if(firstIdx<0) firstIdx=c; }
      }
      if(filled >= 2 && i+1 < aoa.length){
        return { headerRow:i, colMap:{ item:firstIdx }, fallback:true };
      }
    }
    return null;
  }

  // 边解析边统计每列的「非空数 / 数字数 / 不同取值」，用于后面判断列类型
  function newStat(){ return { nonEmpty:0, numeric:0, dv:dict(), dvN:0, dvOver:false }; }
  function feedStat(st, s, n){
    if(s === "") return;
    st.nonEmpty++;
    if(!isNaN(n !== undefined ? n : toNum(s))) st.numeric++;
    if(!st.dvOver && st.dv[s] === undefined){
      if(st.dvN >= MAXENUM){ st.dvOver = true; st.dv = dict(); }
      else { st.dv[s] = 1; st.dvN++; }
    }
  }
  function finishStat(st){
    var vals = [];
    if(!st.dvOver) for(var k in st.dv) vals.push(k);
    vals.sort(function(a,b){
      var na = toNum(a), nb = toNum(b);
      if(!isNaN(na) && !isNaN(nb)) return na - nb;
      return a < b ? -1 : (a > b ? 1 : 0);
    });
    return {
      // 枚举列：至少 2 种取值、有限、且确实有重复（只有 1 种取值的列筛了也没意义）
      isEnum: !st.dvOver && st.dvN >= 2 && st.dvN < st.nonEmpty,
      // 数值列：非空值里八成以上能当数字
      isNum:  st.nonEmpty > 0 && st.numeric / st.nonEmpty >= 0.8,
      values: vals,
      nonEmpty: st.nonEmpty
    };
  }

  // grids → { cols, rows, keyCol, keyHeader, keyFallback, truncated, longKeys }
  //   rows: [{ item, v:{列名:文本}, n:{列名:数值}|undefined, dt:{列名:YYYY-MM-DD}|undefined,
  //            kn:Key 数值|undefined, kdt:Key 日期|undefined, err:错误|undefined }]
  function buildTable(grids){
    var cols = [], rows = [], seen = dict(), stats = dict(), keyStat = newStat();
    var truncated = false, keyFallback = false, longKeys = 0, keyHeader = null;

    for(var gi = 0; gi < grids.length; gi++){
      if(rows.length >= MAXROWS){ truncated = true; break; }
      var aoa = grids[gi].text, numg = grids[gi].num || [], datg = grids[gi].dat || [];
      var info = locateHeader(aoa); if(!info) continue;
      if(info.fallback) keyFallback = true;
      var cm = info.colMap, hdr = aoa[info.headerRow] || [];
      // Key 列的表头原文（GS1 按表头自动识别 GTIN 列时用），取第一个有表头的 sheet
      if(keyHeader === null) keyHeader = clip(String(hdr[cm.item] == null ? "" : hdr[cm.item]).trim());

      var idxList = [];                       // [[列号, 列名]]
      for(var c=0;c<hdr.length;c++){
        if(c === cm.item) continue;
        // 表头同样要截断：恶意文件可以放一个几 MB 的列名把界面撑爆
        var name = clip(String(hdr[c]).trim()) || ("列"+(c+1));
        idxList.push([c, name]);
        if(!seen[name]){
          seen[name] = 1;
          stats[name] = newStat();
          cols.push({ name:name, isDesc:(c===cm.desc) });
        }
      }

      for(var r=info.headerRow+1; r<aoa.length; r++){
        if(rows.length >= MAXROWS){ truncated = true; break; }
        var row = aoa[r]; if(!row) continue;
        var nrow = numg[r], drow = datg[r];
        var raw = String(row[cm.item] == null ? "" : row[cm.item]).trim();
        if(raw === "") continue;
        var rec = { item: raw };
        if(raw.length > MAXTEXT){
          // 绝不把截断后的内容编进码里：码看着正常、内容却错了，比扫不出来更危险
          rec.item = raw.slice(0, MAXTEXT);
          rec.err = "Key 超过 " + MAXTEXT + " 字符，未生成码";
          longKeys++;
        }else{
          if(nrow && nrow[cm.item] !== undefined) rec.kn = nrow[cm.item];
          if(drow && drow[cm.item]) rec.kdt = drow[cm.item];
        }
        feedStat(keyStat, rec.item, rec.kn);
        var v = dict(), nv, dv;
        for(var k=0;k<idxList.length;k++){
          var ci = idxList[k][0], nm = idxList[k][1];
          var s = clip(String(row[ci] == null ? "" : row[ci]).trim());
          var x = nrow ? nrow[ci] : undefined;
          v[nm] = s;
          if(x !== undefined && s !== ""){ (nv || (nv = dict()))[nm] = x; }
          if(drow && drow[ci] && s !== ""){ (dv || (dv = dict()))[nm] = drow[ci]; }
          if(stats[nm]) feedStat(stats[nm], s, x);
        }
        rec.v = v; if(nv) rec.n = nv; if(dv) rec.dt = dv;
        rows.push(rec); nv = dv = undefined;
      }
    }

    cols.forEach(function(o){
      var f = finishStat(stats[o.name] || newStat());
      o.isEnum = f.isEnum; o.isNum = f.isNum; o.values = f.values; o.nonEmpty = f.nonEmpty;
    });
    // 整列都是空的（导出表里常见的占位列）就别占地方了
    cols = cols.filter(function(o){ return o.nonEmpty > 0; });
    var kf = finishStat(keyStat);
    var keyCol = { name:"Key", isKey:true, isEnum:kf.isEnum, isNum:kf.isNum, values:kf.values };
    return { cols:cols, rows:rows, keyCol:keyCol, keyHeader:keyHeader || "", keyFallback:keyFallback,
             truncated:truncated, longKeys:longKeys };
  }

  // 取某行某字段的数值：xlsx 的数字单元格用原值（显示可能是 12% / ¥1,234），其余按文本解析
  function numOf(r, f){
    if(!f) return NaN;
    if(f.isKey) return r.kn !== undefined ? r.kn : toNum(r.item);
    if(r.n && r.n[f.name] !== undefined) return r.n[f.name];
    return toNum(r.v[f.name]);
  }

  /* ------------------------------------------------- Worker 与主线程之间 */
  // 字节 → 建好的表，一步完成（Worker 里跑这个；Worker 不可用时主线程直接调用）
  function parse(u8, lang){
    return readFile(u8, lang).then(function(book){
      var t = buildTable(book.grids);
      t.enc = book.enc;
      t.truncated = book.truncated || t.truncated;
      return t;
    });
  }

  // 结构化克隆（postMessage）会把无原型字典变回普通对象：表头叫 constructor / toString 的列
  // 在别的 sheet 里没有时，r.v["toString"] 会取到 Object.prototype 上的函数。
  // 收到 Worker 的结果后必须先过一遍这里，恢复成无原型字典
  function revive(t){
    function d(o){
      if(o == null) return o;
      var out = dict(), ks = Object.keys(o);
      for(var i = 0; i < ks.length; i++) out[ks[i]] = o[ks[i]];
      return out;
    }
    for(var i = 0; i < t.rows.length; i++){
      var r = t.rows[i];
      r.v = d(r.v);
      if(r.n) r.n = d(r.n);
      if(r.dt) r.dt = d(r.dt);
    }
    return t;
  }

  return {
    MAXROWS:MAXROWS, MAXTEXT:MAXTEXT, MAXCOLS:MAXCOLS, MAXCELLS:MAXCELLS, MAXENUM:MAXENUM,
    dict:dict, clip:clip, toNum:toNum, numOf:numOf,
    zipNames:zipNames, zipEntries:zipEntries, sniff:sniff, decodeText:decodeText, parseCSV:parseCSV,
    cellText:cellText, serialISO:serialISO, sheetGrid:sheetGrid, readFile:readFile,
    formatNumber:formatNumber, isDateFmt:isDateFmt, generalNum:generalNum, MAXUNZIP:MAXUNZIP,
    norm:norm, locateHeader:locateHeader, buildTable:buildTable, parse:parse, revive:revive
  };
})();

// 在 Worker 里求值时（没有 document，有 postMessage）挂上消息处理；页面与 Node 测试里不做任何事。
// 应用逻辑把本段脚本原文做成 Blob 交给 Worker，见应用逻辑里的「读取表格」。
if(typeof document === "undefined" && typeof self !== "undefined" && typeof self.postMessage === "function" &&
   typeof self.importScripts === "function"){
  self.onmessage = function(e){
    QRPData.parse(new Uint8Array(e.data.buf), e.data.lang).then(
      function(t){ self.postMessage({ ok:true, table: t }); },
      function(err){ self.postMessage({ ok:false, message: String(err && err.message || err) }); });
  };
  self.postMessage({ ready:true });
}
