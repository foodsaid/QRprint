/* =====================================================================
   QRPData — 文件识别与表格解析（本项目实现，不碰 DOM）
   ---------------------------------------------------------------------
   把「字节 → 行数据」这一段从应用逻辑里独立出来，便于在 Node 里直接测试
   （test/data.test.mjs 从本页抠出这一段与 SheetJS 一起跑）。

   核心原则：码里的内容必须和用户在表格里看到的一模一样。
   · CSV 一律按文本读，不做任何类型推断（000123、1E5、20 位编号、日期原样保留）。
     CSV 不经过 SheetJS：SheetJS 会按内容自动识别 HTML / SYLK / DIF 等格式，
     这里用自己的 RFC 4180 解析器，只认 CSV / TSV。
   · xlsx / xls 取单元格的显示文本（Excel 里看到的样子）：
     设了 000000 格式的 123 → "000123"，日期 → "2028-01-01" 而不是序列号 46753。
     例外：「常规」格式的整数用原值，否则 6901234567892 会被缩写成 6.90123E+12。
     数值另存一份原值，供筛选与合计使用；日期另存一份 YYYY-MM-DD（GS1 用，
     不受单元格日期格式影响，也不受时区影响）。
   · 进 SheetJS 之前先看文件头：只放行 xlsx/xlsm/xlsb（zip）与 xls（OLE），
     ODS、Numbers 等其它格式的解析器一律不碰。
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
  // 读 zip 中央目录里的文件名（只读目录，不解压）。不是合法 zip 返回 null
  function zipNames(u8){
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
    var names = [], p = off;
    for(i = 0; i < count && i < 100000; i++){
      if(p + 46 > n || u32(p) !== 0x02014B50) return null;
      var ln = u16(p + 28), le = u16(p + 30), lc = u16(p + 32);
      if(p + 46 + ln > n) return null;
      var s = "";
      for(var k = 0; k < ln; k++) s += String.fromCharCode(u8[p + 46 + k]);
      names.push(s);
      p += 46 + ln + le + lc;
    }
    return names;
  }

  // 这些条目会让 SheetJS 转去 ODS / Numbers 等解析器（与其 parse_zip 的判断一致）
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
      if(deny || !ooxml) throw new Error("只支持 Excel 的 .xlsx / .xls 与 .csv（不支持 ODS、Numbers 等格式，可先在原软件里另存为 xlsx）");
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

  /* ------------------------------------------------ xlsx / xls 单元格取值 */
  // Excel 日期序列号 → YYYY-MM-DD。直接按 UTC 算，与浏览器时区无关；
  // 1900 日期系统里序列号 60 是并不存在的 1900-02-29（Excel 沿袭 Lotus 的错误），之前的要少算一天
  function serialISO(v, date1904){
    var days = Math.floor(v) + (date1904 ? 1462 : 0);
    var base = (!date1904 && days < 61) ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30);
    var t = new Date(base + days * 86400000);
    return isNaN(t) ? "" : t.toISOString().slice(0, 10);
  }

  // 返回 { s: 显示文本, n: 数值原值（仅数字单元格）, d: YYYY-MM-DD（仅日期单元格）}
  // isDate(z) 判断数字格式是不是日期格式（由调用方传入 SheetJS 的 SSF.is_date）
  function cellText(c, isDate, date1904){
    if(!c || c.t === "z") return { s: "" };
    if(c.t === "n"){
      var v = c.v, z = c.z;
      if(typeof z === "string" && isDate && isDate(z)){
        // 日期：显示文本按单元格格式（内置短日期统一成 yyyy-mm-dd），不算数值
        return { s: c.w != null ? String(c.w) : serialISO(v, date1904), d: serialISO(v, date1904) };
      }
      var general = (z == null || z === "General" || z === 0);
      // 常规格式的整数：Excel 的显示会被列宽影响，SheetJS 会缩写成 1.23457E+11，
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

  // !ref 声明的矩形跟真正有几个单元格无关：几 KB 的 xlsx 可以声明 A1:XFD1048576（170 亿格）。
  // 先把范围夹到预算之内再展开。预算由所有 sheet 共用，几 KB 塞几百个 sheet 也放大不了。
  // 返回 { text:[[字符串]], num:[稀疏数值行|undefined], dat:[稀疏日期行|undefined], cells, hit }；
  // 无可展开范围返回 null
  function sheetGrid(ws, budget, XLSX, date1904){
    if(!ws || !ws["!ref"] || budget <= 0) return null;
    var r;
    try{ r = XLSX.utils.decode_range(ws["!ref"]); }catch(e){ return null; }
    var nc = r.e.c - r.s.c + 1, nr = r.e.r - r.s.r + 1;
    if(!(nc > 0) || !(nr > 0)) return null;
    var hit = false;
    if(nc > MAXCOLS){ nc = MAXCOLS; hit = true; }
    if(nc > budget){ nc = budget; hit = true; }     // 剩余预算不够一整行：预算是硬上限
    var maxRows = Math.min(Math.floor(budget / nc), MAXROWS + HDRSCAN + 1);
    if(nr > maxRows){ nr = maxRows; hit = true; }
    var dense = ws["!data"], colName = [], text = [], num = [], dat = [];
    var isDate = XLSX.SSF && XLSX.SSF.is_date;
    for(var c = 0; c < nc; c++) colName.push(XLSX.utils.encode_col(r.s.c + c));
    for(var y = 0; y < nr; y++){
      var R = r.s.r + y, tr = new Array(nc), nrow, drow;
      for(c = 0; c < nc; c++){
        var cell = dense ? (dense[R] && dense[R][r.s.c + c]) : ws[colName[c] + (R + 1)];
        var ct = cellText(cell, isDate, date1904);
        tr[c] = clipLoose(ct.s.trim());
        if(ct.n !== undefined){ (nrow || (nrow = []))[c] = ct.n; }
        if(ct.d){ (drow || (drow = []))[c] = ct.d; }
      }
      text.push(tr); num.push(nrow); dat.push(drow);
      nrow = drow = undefined;               // var 在循环里不会重新初始化，必须手动清空
    }
    return { text: text, num: num, dat: dat, cells: nc * nr, hit: hit };
  }

  // XLSX.read 的选项：不解析公式/HTML/样式/宏；保留数字格式；日期按 yyyy-mm-dd 显示
  var READOPTS = { type:"array", cellFormula:false, cellHTML:false, cellStyles:false, bookVBA:false,
                   cellNF:true, cellDates:false, dateNF:"yyyy-mm-dd" };

  // 字节 → { grids:[{text,num}], enc, truncated }
  function readFile(u8, XLSX, lang){
    var kind = sniff(u8), grids = [], truncated = false, budget = MAXCELLS;
    if(kind === "text"){
      var dt = decodeText(u8, lang);
      var p = parseCSV(dt.text, budget);
      return { grids: [{ text: p.rows, num: [], dat: [] }], enc: dt.enc, truncated: p.hit };
    }
    var opts = {}; for(var k in READOPTS) opts[k] = READOPTS[k];
    var wb = XLSX.read(u8, opts);
    var date1904 = !!(wb.Workbook && wb.Workbook.WBProps && wb.Workbook.WBProps.date1904);
    for(var i = 0; i < wb.SheetNames.length; i++){
      var ws = wb.Sheets[wb.SheetNames[i]];
      if(!ws || !ws["!ref"]) continue;                // 空 sheet，不占预算
      if(budget <= 0){ truncated = true; break; }
      var g = sheetGrid(ws, budget, XLSX, date1904);
      if(!g) continue;
      if(g.hit) truncated = true;
      budget -= g.cells;
      grids.push(g);
    }
    return { grids: grids, enc: "", truncated: truncated };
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
  function parse(u8, XLSX, lang){
    var book = readFile(u8, XLSX, lang);
    var t = buildTable(book.grids);
    t.enc = book.enc;
    t.truncated = book.truncated || t.truncated;
    return t;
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
    zipNames:zipNames, sniff:sniff, decodeText:decodeText, parseCSV:parseCSV,
    cellText:cellText, serialISO:serialISO, sheetGrid:sheetGrid, readFile:readFile,
    norm:norm, locateHeader:locateHeader, buildTable:buildTable, parse:parse, revive:revive
  };
})();

// 在 Worker 里求值时（没有 document，有 postMessage）挂上消息处理；页面与 Node 测试里不做任何事。
// 应用逻辑把 SheetJS 与本段脚本拼成 Blob 交给 Worker，见应用逻辑里的「读取表格」。
if(typeof document === "undefined" && typeof self !== "undefined" && typeof self.postMessage === "function" &&
   typeof self.importScripts === "function"){
  self.onmessage = function(e){
    var res;
    try{ res = { ok:true, table: QRPData.parse(new Uint8Array(e.data.buf), self.XLSX, e.data.lang) }; }
    catch(err){ res = { ok:false, message: String(err && err.message || err) }; }
    self.postMessage(res);
  };
  self.postMessage({ ready:true });
}
