/* =====================================================================
   QRprint — 应用逻辑（单文件内联）
   ---------------------------------------------------------------------
   全程在浏览器内运行：表格解析（SheetJS）、二维码（qrcode.js）、
   Code 128 与 DataMatrix（QRPCodes）都是内联依赖，
   页面用 CSP 禁止了一切网络请求，数据不上传、不落盘。

   术语：Key = 码图内容，也是标签上必定显示的第一行；其余列均为可选字段。

   排版计算（layoutA4 / layoutLabels）与上方样式表中的
   .a4page / .grid / .cell 规则一一对应，改动会直接影响出纸尺寸。
   ===================================================================== */
(function(){
  "use strict";

  var $ = function(id){ return document.getElementById(id); };

  // 被嵌进 iframe 时界面已由 CSS 隐藏，这里连事件都不绑，只给出直接打开的链接
  if(window.top !== window.self){
    var fl = $("framedLink");
    if(/^(https?|file):$/.test(location.protocol)) fl.href = location.href;
    return;
  }

  // 行数 / 列数 / 单元格 / 单格字符数等解析上限在 QRPData 里
  var MAXPREVIEW = 2000;          // 预览渲染上限（打印时可选择渲染全部）
  var MAXPRINT   = 5000;          // 一次最多打印多少枚，再多就分批（浏览器打印预览扛不住）
  var MAXFILE    = 60*1024*1024;  // 单个文件大小上限 60MB
  var MAXCACHE   = 8000;          // 码图缓存上限，防止内存无限增长
  var MAXFIELDS  = 6;             // 标签上最多显示几个可选字段（再多就挤不下了）
  var CHIPVIS    = 8;             // 字段胶囊默认露出几个，其余折叠
  var MINBAR     = 0.19;          // Code128 最窄条宽警戒线（mm），低于此扫描仪容易读不到
  var QR_EC = "M", QR_TYPE = 0;
  // 二维码一律按 UTF-8 编码：qrcode.js 默认只取每个字符的低 8 位，中文会变成乱码；
  // 纯 ASCII 内容两种编码字节完全相同。Latin-1 单字节也不可取：qrcode.js 不写 ECI，
  // 扫码器得靠猜字符集，°、±、µ、× 等常被猜成日文，UTF-8 则能被可靠识别
  qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];

  var PW = 194, PH = 281;         // A4 去掉 8mm 页边距后的可用区域（mm）

  // 所有以外部数据为键的字典一律使用无原型对象，杜绝 __proto__ / constructor 原型污染
  var dict = QRPData.dict, toNum = QRPData.toNum, numOf = QRPData.numOf, norm = QRPData.norm;

  // 表头别名在 QRPData.ALIAS。仓库、库存都不再特殊对待：
  //   仓库 → 已被通用的「枚举筛选」覆盖；
  //   库存 → 改成用户自己在「合计字段」里选，不再按表头名字硬猜要不要求和。
  var cols = [];        // [{name, isDesc, isEnum, isNum, values[]}] 除 Key 外的全部列
  var keyCol = null;    // Key 列自身的统计
  var keyHeader = "";   // Key 列的表头原文（GS1 自动识别 GTIN 列时用）
  var rawRows = [];     // QRPData.buildTable 的 rows；聚合后的组还会多一个 sum
  var printJob = 0;     // 「打印全部」分批渲染的代号，任何一次重新渲染都会让它作废
  var chipsExpanded = false;

  function fmtQty(n){ return Math.abs(n)>=1e9 ? String(n) : String(Math.round(n*1000)/1000); }
  function radio(name){
    var el = document.querySelector('input[name="'+name+'"]:checked');
    return el ? el.value : "";
  }

  /* ------------------------------------------------------------ 读取表格 */
  // 文件识别、编码判断、CSV / Excel 取值都在 QRPData（见上一段脚本的说明）。
  // 解析放在 Web Worker 里跑：界面不冻结，可以随时取消；超过 PARSE_TIMEOUT 直接终止 Worker，
  // 内存随之释放。Worker 的脚本就是页面里已有的 SheetJS 与数据解析模块两段原文，拼成 Blob
  // 交给 Worker——不引入任何新代码，CSP 只多放行 worker-src blob: 与下面这一条 Trusted Types 策略。
  // 浏览器不支持（或在 file:// 下不允许）blob Worker 时，退回主线程解析，功能不变。
  var PARSE_TIMEOUT = 30000;
  var SELF_SCRIPT = document.currentScript;
  var workerSrc = null;     // 拼好的 Worker 脚本（首次解析时生成）
  var workerOK = true;      // Worker 起不来就不再尝试，以后都在主线程解析
  var parsing = null;       // 正在进行的解析：{ id, worker, timer }
  var parseSeq = 0;

  function scriptText(needle){
    var ss = document.scripts;
    for(var i = 0; i < ss.length; i++){
      if(ss[i] !== SELF_SCRIPT && ss[i].text.indexOf(needle) >= 0) return ss[i].text;
    }
    return null;
  }
  // 只放行本页自己刚生成的那一个 blob: 地址，其它任何字符串都拒绝
  var allowedWorkerURL = null;
  var ttPolicy = null;
  if(window.trustedTypes && window.trustedTypes.createPolicy){
    try{
      ttPolicy = window.trustedTypes.createPolicy("qrp-worker", {
        createScriptURL: function(u){
          if(u !== allowedWorkerURL) throw new TypeError("只允许本页生成的解析 Worker");
          return u;
        }
      });
    }catch(e){ ttPolicy = null; }
  }
  function startWorker(){
    if(!workerOK || typeof Worker !== "function" || !window.Blob || !window.URL) return null;
    if(workerSrc === null){
      var xlsx = scriptText("xlsx.js (C) 2013-present SheetJS");
      var data = scriptText("var QRPData = (function(){");
      workerSrc = (xlsx && data) ? xlsx + "\n;\n" + data : "";
    }
    if(!workerSrc) return null;
    var url = URL.createObjectURL(new Blob([workerSrc], { type: "text/javascript" }));
    allowedWorkerURL = url;
    try{ return { worker: new Worker(ttPolicy ? ttPolicy.createScriptURL(url) : url), url: url }; }
    catch(e){ URL.revokeObjectURL(url); workerOK = false; return null; }
    finally{ allowedWorkerURL = null; }
  }

  function stopParsing(){
    if(!parsing) return;
    clearTimeout(parsing.timer);
    if(parsing.worker) parsing.worker.terminate();
    if(parsing.url) URL.revokeObjectURL(parsing.url);
    parsing = null;
    $("cancelParse").classList.add("hide");
  }

  // 字节 → 表；done(err, table)。Worker 不可用时同步在主线程解析
  function parseBytes(buf, done){
    stopParsing();
    var id = ++parseSeq, lang = navigator.language;
    function mainThread(){
      var t;
      try{ t = QRPData.parse(new Uint8Array(buf), XLSX, lang); }catch(err){ done(err); return; }
      done(null, t);
    }
    var w = startWorker();
    if(!w){ mainThread(); return; }
    var ready = false;
    parsing = { id: id, worker: w.worker, url: w.url, timer: setTimeout(function(){
      if(!parsing || parsing.id !== id) return;
      stopParsing();
      done(new Error("文件过于复杂，解析超过 " + PARSE_TIMEOUT / 1000 + " 秒，已停止（内存已释放）。" +
                     "可以在 Excel 里删掉多余的 sheet / 空行列后另存再试"));
    }, PARSE_TIMEOUT) };
    $("cancelParse").classList.remove("hide");
    w.worker.onmessage = function(e){
      if(!parsing || parsing.id !== id) return;
      var m = e.data;
      if(m && m.ready){
        ready = true;
        URL.revokeObjectURL(w.url); parsing.url = null;
        w.worker.postMessage({ buf: buf, lang: lang }, [buf]);   // 转移，不复制
        return;
      }
      stopParsing();
      if(m && m.ok) done(null, QRPData.revive(m.table));
      else done(new Error(m && m.message || "无法解析该文件"));
    };
    w.worker.onerror = function(e){
      if(e && e.preventDefault) e.preventDefault();
      if(!parsing || parsing.id !== id) return;
      stopParsing();
      // 还没就绪就出错：是环境不允许 Worker（如 file:// 的限制），以后都退回主线程；
      // 就绪之后出错（如内存不足）说明是文件本身的问题，不能再拿到主线程上重跑
      if(!ready){ workerOK = false; mainThread(); }
      else done(new Error("解析时出错（文件可能过大或已损坏）"));
    };
  }

  $("cancelParse").addEventListener("click", function(){
    if(!parsing) return;
    stopParsing();
    setStatus(rawRows.length ? "已取消解析，仍显示之前载入的表格" : "已取消解析", "warn");
  });

  $("file").addEventListener("change", function(e){
    var f = e.target.files[0]; if(!f) return;
    showFileName(f.name);
    if(f.size > MAXFILE){
      stopParsing();
      setStatus("文件过大（>"+Math.round(MAXFILE/1048576)+"MB），已拒绝读取", "err"); return;
    }
    setStatus("正在解析…", "");
    var reader = new FileReader();
    reader.onerror = function(){ setStatus("读取失败：无法访问该文件", "err"); };
    reader.onload = function(ev){
      parseBytes(ev.target.result, function(err, t){
        if(err){ setStatus("解析失败：" + err.message, "err"); return; }
        if(t.rows.length===0){ setStatus("解析失败：没有解析到任何数据行", "err"); return; }
        cols = t.cols; rawRows = t.rows; keyCol = t.keyCol; keyHeader = t.keyHeader;
        var warn = t.truncated || t.keyFallback || t.longKeys > 0;
        setStatus("已读取 " + rawRows.length + " 行" +
                  (t.enc === "gbk" ? "（按 GBK 编码读取）" : "") +
                  (t.keyFallback ? "（未识别到 Key 列，已用第 1 列）" : "") +
                  (t.longKeys ? "（" + t.longKeys + " 行 Key 超过 " + QRPData.MAXTEXT +
                                " 字符，这些行不出码）" : "") +
                  (t.truncated ? "（表格过大，已按上限截断）" : ""),
                  warn ? "warn" : "ok");
        loadedStatus = { text: $("statusText").textContent, kind: warn ? "warn" : "ok" };
        chipsExpanded = false;
        buildFieldBox();
        buildGS1Map();
        buildFilterUI();
        updateCharTip();
        closeDrawer();
        resetZoom();
        render();
      });
    };
    reader.readAsArrayBuffer(f);
  });
  var loadedStatus = null;   // 载入后的状态栏文字，打印完恢复用

  // 「合计字段」完全由用户选，不再按表头名字硬猜。返回列名或 ""。
  function sumColName(){ return $("sumField").value || ""; }
  function isSumCol(o){ return !!o && !o.isKey && o.name === sumColName(); }

  /* -------------------------------------------------- 字段勾选区（全部列） */
  // 全部用 DOM 节点构建（不用 innerHTML），表格里的任何内容都不会被当作 HTML 执行
  function buildFieldBox(){
    var box = $("fieldBox");
    box.textContent = "";
    cols.forEach(function(o, i){
      var lab = document.createElement("label");
      lab.className = "chip";
      var cb = document.createElement("input");
      cb.type = "checkbox"; cb.className = "fchk"; cb.checked = !!o.isDesc;
      cb.setAttribute("data-idx", String(i));
      cb.addEventListener("change", onFieldToggle);
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(o.name));
      if(isSumCol(o)){
        var s = document.createElement("span");
        s.className = "sub"; s.textContent = "·合计"; lab.appendChild(s);
      }
      box.appendChild(lab);
    });
    refreshChips();
  }

  // 字段很多时只露前 CHIPVIS 个（已勾选的永远露出），其余折叠起来
  function refreshChips(){
    var chips = Array.prototype.slice.call(document.querySelectorAll("#fieldBox .chip"));
    var shown = 0, hidden = 0;
    chips.forEach(function(lab){
      var cb = lab.querySelector("input");
      // 「·合计」角标要跟着「合计字段」的选择走，所以每次都重算一遍
      var o = cols[parseInt(cb.getAttribute("data-idx"),10)];
      var tag = lab.querySelector(".sub");
      if(isSumCol(o) && !tag){
        tag = document.createElement("span");
        tag.className = "sub"; tag.textContent = "·合计";
        lab.appendChild(tag);
      }else if(!isSumCol(o) && tag){
        lab.removeChild(tag);
      }
      var mustShow = cb.checked || chipsExpanded;
      if(mustShow || shown < CHIPVIS){ lab.classList.remove("extra"); shown++; }
      else { lab.classList.add("extra"); hidden++; }
    });
    $("chips").classList.toggle("is-clipped", !chipsExpanded);
    var tg = $("chipsToggle");
    if(hidden > 0 || chipsExpanded){
      tg.classList.remove("hide");
      tg.textContent = chipsExpanded ? "收起" : ("展开全部 " + chips.length + " 个");
    }else tg.classList.add("hide");

    var n = checkedCols().length;
    var base = cols.length ? ("共 " + cols.length + " 个可选字段，已选 " + n + "/" + MAXFIELDS +
                              "。勾选的字段同时参与去重。")
                           : "该表除 Key 外没有其它列。";
    $("fieldHint").textContent = base;
    $("fieldHint").className = "hint";
    // 到上限后把未勾选的禁掉，避免标签被塞爆
    chips.forEach(function(lab){
      var cb = lab.querySelector("input");
      cb.disabled = (!cb.checked && n >= MAXFIELDS);
    });
    if(n >= MAXFIELDS){
      $("fieldHint").textContent = base + " 已达上限，如需换字段请先取消一个。";
      $("fieldHint").className = "hint warn";
    }
  }

  function onFieldToggle(){
    refreshChips();
    updateCharTip();
    render();
  }

  function checkedCols(){
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll(".fchk"), function(el){
      if(el.checked){
        var o = cols[parseInt(el.getAttribute("data-idx"),10)];
        if(o) out.push(o);
      }
    });
    return out;
  }

  /* ------------------------ 聚合（按 Key + 已勾选字段去重；数量列自动合计） */
  // 显示出来的列要么参与了去重（组内取值必然相同），要么是用户指定的合计列，
  // 所以这里不需要再做「多值合并」——原先针对仓库的特判已经不必要了。
  // 分隔符用 \u0000：单元格文本里不可能出现，避免 "A B"+"C" 与 "A"+"B C" 撞成同一个键。
  var KEYSEP = "\u0000";
  function aggregate(rows){
    var sel = checkedCols();
    var sumName = sumColName();
    // 合计列不参与去重（它要被相加），其余勾选字段都是去重键
    var keyCols = sel.filter(function(o){ return o.name !== sumName; });
    // GS1 模式下码的内容来自所映射的各列：这些列必须参与去重，
    // 否则同一 GTIN、不同批号 / 有效期的两行会被合并成一枚，只印出第一行的批号
    var gs1Cols = isGS1() ? gs1Mapped() : [];
    var sumCol = null;
    sel.forEach(function(o){ if(o.name === sumName) sumCol = o; });
    if(!sumCol && sumName) sumCol = { name:sumName };
    var map = dict(), out = [];
    rows.forEach(function(r, idx){
      var k = [r.item];
      // Key 超长的行各自单独成一枚（只显示错误），不能因为前 300 字相同就被合并
      if(r.err) k.push("\u0001" + idx);
      keyCols.forEach(function(o){ k.push(r.v[o.name]||""); });
      gs1Cols.forEach(function(name){ k.push(r.v[name]||""); });
      var key = k.join(KEYSEP);
      var g = map[key];
      if(!g){
        g = { item:r.item, err:r.err, sum:0, v:r.v, dt:r.dt, kdt:r.kdt };
        map[key] = g; out.push(g);
      }
      if(sumCol){
        var x = numOf(r, sumCol);
        if(!isNaN(x)) g.sum += x;
      }
    });
    return out;
  }

  /* ================================================== 通用筛选：三个条件 */
  // 字段令牌："__all__" 全部字段 | "__key__" Key 列 | "c<下标>" 普通列
  function fieldOf(tok){
    if(!tok || tok === "__all__") return null;
    if(tok === "__key__") return keyCol;
    var i = parseInt(tok.slice(1),10);
    return cols[i] || null;
  }
  function valueOfRow(r, f){
    if(!f) return null;
    return f.isKey ? r.item : (r.v[f.name] || "");
  }

  function fillFieldSelect(sel, list, firstLabel, firstValue){
    var cur = sel.value;
    sel.textContent = "";
    var op0 = document.createElement("option");
    op0.value = firstValue; op0.textContent = firstLabel;
    sel.appendChild(op0);
    list.forEach(function(p){
      var op = document.createElement("option");
      op.value = p[0]; op.textContent = p[1];
      sel.appendChild(op);
    });
    var has = Array.prototype.some.call(sel.options, function(o){ return o.value === cur; });
    sel.value = has ? cur : firstValue;
  }

  function buildFilterUI(){
    var all = [["__key__","Key"]], enums = [], nums = [];
    if(keyCol && keyCol.isEnum) enums.push(["__key__","Key"]);
    if(keyCol && keyCol.isNum)  nums.push(["__key__","Key"]);
    cols.forEach(function(o,i){
      all.push(["c"+i, o.name]);
      if(o.isEnum) enums.push(["c"+i, o.name]);
      if(o.isNum)  nums.push(["c"+i, o.name]);
    });

    fillFieldSelect($("tField"), all, "全部字段", "__all__");
    fillFieldSelect($("eField"), enums, "不启用", "");
    fillFieldSelect($("nField"), nums, "不启用", "");

    // 合计字段只列普通数值列（Key 不可能是合计对象），默认不启用
    var sums = [];
    cols.forEach(function(o){ if(o.isNum) sums.push([o.name, o.name]); });
    fillFieldSelect($("sumField"), sums, "不启用", "");

    $("enumCond").classList.toggle("hide", enums.length === 0);
    $("numCond").classList.toggle("hide", nums.length === 0);
    onEnumFieldChange();
    onNumFieldChange();
  }

  function onEnumFieldChange(){
    var f = fieldOf($("eField").value), sel = $("eValue");
    sel.textContent = "";
    var op0 = document.createElement("option");
    op0.value = "__all__"; op0.textContent = "全部";
    sel.appendChild(op0);
    if(!f){
      sel.disabled = true;
      $("enumCond").classList.add("is-off");
      $("enumTip").textContent = "";
      return;
    }
    (f.values || []).forEach(function(v){
      var op = document.createElement("option");
      op.value = v; op.textContent = v;
      sel.appendChild(op);
    });
    sel.disabled = false;
    $("enumCond").classList.remove("is-off");
    $("enumTip").textContent = "「" + f.name + "」共 " + (f.values||[]).length + " 种取值";
  }

  function onNumFieldChange(){
    var f = fieldOf($("nField").value), on = !!f;
    $("nOp").disabled = !on;
    $("nValue").disabled = !on;
    $("numCond").classList.toggle("is-off", !on);
    $("numTip").textContent = on
      ? ("比较「" + f.name + "」" + (isSumCol(f) ? "（去重后的合计值）" : "（原始行的值）"))
      : "";
  }

  function cmp(a, op, b){
    switch(op){
      case "gt": return a >  b;
      case "ge": return a >= b;
      case "eq": return a === b;
      case "ne": return a !== b;
      case "le": return a <= b;
      case "lt": return a <  b;
    }
    return true;
  }

  function kwTokens(){
    return $("kw").value.split(/[\s,;，、\r\n\t]+/)
      .map(function(s){ return s.trim(); }).filter(function(s){ return s!==""; });
  }

  function buildConds(){
    var c = { t:{on:false}, e:{on:false}, n:{on:false} };

    var toks = kwTokens();
    if(toks.length){
      c.t.on = true;
      c.t.field = fieldOf($("tField").value);        // null = 全部字段
      c.t.all = ($("tField").value === "__all__");
      c.t.exact = radio("kwmode") === "exact";
      c.t.toks = toks.slice(0, 5000);
      c.t.low = c.t.toks.map(function(s){ return s.toLowerCase(); });
      // 完全相等：查 Set，每个单元格 O(1)，粘几千个编号也不会卡
      if(c.t.exact){
        c.t.set = new Set(c.t.low);
      }
    }

    var ef = fieldOf($("eField").value);
    if(ef && $("eValue").value !== "__all__"){
      c.e.on = true; c.e.f = ef; c.e.val = $("eValue").value;
    }

    var nf = fieldOf($("nField").value), nv = toNum($("nValue").value);
    if(nf && !isNaN(nv)){
      c.n.on = true; c.n.f = nf; c.n.op = $("nOp").value; c.n.val = nv;
      c.n.onSum = isSumCol(nf);                      // 合计列比的是合计值，聚合后再判
    }
    return c;
  }

  // 文本条件的检索目标
  function textTargets(r, c){
    if(!c.all) return [String(valueOfRow(r, c.field))];
    var out = [r.item];
    for(var n in r.v) out.push(r.v[n]);
    return out;
  }

  var lastMissing = [];
  function currentItems(){
    var c = buildConds();
    var hit = dict();

    // 第一步：行级筛选（文本 / 枚举 / 非合计的数值列）
    var rows = rawRows;
    if(c.t.on || c.e.on || (c.n.on && !c.n.onSum)){
      rows = rawRows.filter(function(r){
        // 文本条件必须最先判：hit 表要如实记录「这个词在表里到底存不存在」，
        // 否则被枚举/数值条件挡掉的行会让它被误报成「未找到」。
        if(c.t.on){
          var tg = textTargets(r, c.t), matched = false, i, j;
          if(c.t.exact){
            for(i=0;i<tg.length;i++){
              var s = String(tg[i]).toLowerCase();
              if(c.t.set.has(s)){ matched = true; hit[s] = 1; }
            }
          }else{
            var hay = tg.join(" ").toLowerCase();
            for(j=0;j<c.t.low.length;j++){
              if(hay.indexOf(c.t.low[j]) >= 0){ matched = true; hit[c.t.low[j]] = 1; }
            }
          }
          if(!matched) return false;
        }
        if(c.e.on && String(valueOfRow(r, c.e.f)) !== c.e.val) return false;
        if(c.n.on && !c.n.onSum){
          var x = numOf(r, c.n.f);
          if(isNaN(x) || !cmp(x, c.n.op, c.n.val)) return false;
        }
        return true;
      });
    }

    lastMissing = c.t.on ? c.t.toks.filter(function(t){ return !hit[t.toLowerCase()]; }) : [];

    // 第二步：去重聚合
    var out = aggregate(rows);

    // 第三步：合计列的数值条件（比的是聚合后的合计值）
    if(c.n.on && c.n.onSum){
      out = out.filter(function(g){ return cmp(g.sum, c.n.op, c.n.val); });
    }

    // 第四步：条数范围
    var from = parseInt($("from").value,10), to = parseInt($("to").value,10);
    var s = (!isNaN(from) && from>0) ? from-1 : 0;
    var e = (!isNaN(to) && to>0) ? to : out.length;
    return out.slice(s, e);
  }

  /* ----------------------------------------------------------- 码图生成 */
  var symCache = dict(), symCacheN = 0;
  /* ------------------------------------------------------------- GS1 */
  // 按表头自动对应 GS1 字段（与 ALIAS 一样先 norm 再比对）；对不上的可在面板里手动选
  var GS1_ALIAS = {
    gtin       : ["gtin","gtin13","gtin14","ean","ean13","upc","codebars","商品条码","国际条码","条码","条形码","商品编码"],
    batch      : ["batch","lot","batchno","lotno","batchnumber","lotnumber","distnumber","批号","批次","批次号","生产批号"],
    expiry     : ["expiry","expirydate","expdate","exp","useby","有效期","有效期至","失效日期","到期日","过期日期"],
    best_before: ["bestbefore","bestbeforedate","bbd","最佳食用日期","最佳食用期","赏味期限"],
    prod_date  : ["proddate","productiondate","mnfdate","mfgdate","manufacturedate","生产日期","制造日期"],
    serial     : ["serial","serialno","serialnumber","序列号"]
  };
  function gs1Selects(){ return document.querySelectorAll("#gs1opts select[data-gs1]"); }
  function isGS1(){ return radio("sym") === "gs1"; }

  // 每个下拉框：（不用）/ Key / 各列；按表头别名预选。GTIN 对不上表头时，Key 若全是 8–14 位数字也预选 Key
  function buildGS1Map(){
    var keyLooksGtin = rawRows.length > 0 && rawRows.slice(0, 50).every(function(r){
      return /^(\d{8}|\d{12,14})$/.test(r.item);
    });
    Array.prototype.forEach.call(gs1Selects(), function(sel){
      var field = sel.getAttribute("data-gs1"), names = GS1_ALIAS[field] || [], pick = "";
      sel.textContent = "";
      function add(value, label){
        var o = document.createElement("option"); o.value = value; o.textContent = label; sel.appendChild(o);
      }
      add("", "（不用）");
      add("__key__", "Key" + (keyHeader ? "（" + keyHeader + "）" : ""));
      if(names.indexOf(norm(keyHeader)) >= 0) pick = "__key__";
      cols.forEach(function(o){
        add(o.name, o.name);
        if(!pick && names.indexOf(norm(o.name)) >= 0) pick = o.name;
      });
      if(!pick && field === "gtin" && keyLooksGtin) pick = "__key__";
      sel.value = pick;
    });
  }

  // 已映射的普通列（不含 Key），供去重使用
  function gs1Mapped(){
    var out = [];
    Array.prototype.forEach.call(gs1Selects(), function(sel){
      if(sel.value !== "" && sel.value !== "__key__" && out.indexOf(sel.value) < 0) out.push(sel.value);
    });
    return out;
  }
  function gs1UsesKey(){
    return Array.prototype.some.call(gs1Selects(), function(sel){ return sel.value === "__key__"; });
  }

  // 一行数据 → gs1Build() 需要的字段。xlsx 的日期单元格用 QRPData 另存的 YYYY-MM-DD，
  // 不管单元格设成「2027年12月31日」还是「31-Dec-27」都能识别
  function gs1Fields(r){
    var f = {};
    Array.prototype.forEach.call(gs1Selects(), function(sel){
      var v = sel.value;
      if(v === "") return;
      f[sel.getAttribute("data-gs1")] = (v === "__key__") ? (r.kdt || r.item)
                                       : ((r.dt && r.dt[v]) || r.v[v] || "");
    });
    return f;
  }

  // 生成 GS1 码；数据有误时返回 {err}，标签上会印出原因。hri 是印在码下方的人可读元素串
  function gs1Symbol(r, qrCell){
    var item, dm = radio("gs1sym") === "dm", content;
    if(r.err && gs1UsesKey()) return { err: r.err };   // Key 超长：绝不拿截断后的内容出码
    try{
      item = QRPCodes.gs1Build(gs1Fields(r));
      content = dm ? QRPCodes.gs1ElementString(item) : QRPCodes.gs1DigitalLink(item, $("gs1dom").value);
    }catch(err){ return { err: err.message }; }
    var key = (dm ? "gs1dm" : "gs1qr") + "|" + qrCell + "|" + content;
    if(symCache[key]) return symCache[key];
    if(symCacheN >= MAXCACHE){ symCache = dict(); symCacheN = 0; }
    var res;
    try{
      if(dm){
        var d = QRPCodes.gs1DataMatrixURL(item, 2);
        res = d ? { url:d, vec:true } : { err:"GS1 数据超出 DataMatrix 容量" };
      }else{
        var qr = qrcode(QR_TYPE, QR_EC);
        qr.addData(content); qr.make();
        res = { url:qr.createDataURL(qrCell, 2), vec:false };
      }
    }catch(err){ res = { err:"无法生成码图" }; }
    res.hri = QRPCodes.gs1ElementString(item);
    symCacheN++;
    return (symCache[key] = res);
  }

  function symbol(text, qrCell){
    var kind = radio("sym");
    var key = kind + "|" + qrCell + "|" + text;
    if(symCache[key]) return symCache[key];
    if(symCacheN >= MAXCACHE){ symCache = dict(); symCacheN = 0; }
    var res;
    try{
      if(kind === "c128"){
        var u = QRPCodes.code128URL(text, 30);
        res = u ? { url:u, vec:true } : { err:"该值含 Code 128 不支持的字符" };
      }else if(kind === "dm"){
        var d = QRPCodes.dataMatrixURL(text, 2);
        res = d ? { url:d, vec:true } : { err:"该值超出 DataMatrix 容量或含非 Latin-1 字符" };
      }else{
        var qr = qrcode(QR_TYPE, QR_EC);
        qr.addData(text); qr.make();
        res = { url:qr.createDataURL(qrCell, 2), vec:false };
      }
    }catch(err){ res = { err:"无法生成码图" }; }
    symCacheN++;
    return (symCache[key] = res);
  }

  /* ----------------------------------------------------------------- 渲染 */
  // 第 4 步的标题上挂一个角标，收起面板时也能一眼看出「现在有筛选生效」，
  // 免得对不上数还以为是解析出了问题
  function updateFilterBadge(){
    var n = 0;
    if(kwTokens().length) n++;
    if($("eField").value && $("eValue").value !== "__all__") n++;
    if($("nField").value && !isNaN(toNum($("nValue").value))) n++;
    if($("from").value !== "" || $("to").value !== "") n++;
    var b = $("filterBadge");
    b.textContent = n ? (n + " 个条件生效") : "";
    b.classList.toggle("hide", n === 0);
  }

  function render(){
    var stage = $("stage");
    printJob++;                                // 正在分批渲染的「打印全部」就此作废
    stage.textContent = "";
    updateFilterBadge();
    var sel = checkedCols();
    $("dlines").disabled = $("dchars").disabled = (sel.length===0);

    if(rawRows.length===0){
      stage.appendChild(emptyState(
        "还没有数据",
        "在左侧第 1 步载入表格（任何含 Key 列的 Excel / CSV 都可以），预览会立即出现在这里。"));
      $("count").textContent = "尚无预览内容";
      setStats("—","—","—");
      $("miss").textContent = ""; $("gridTip").textContent = ""; $("symTip").textContent = "";
      return;
    }

    var items = currentItems();
    $("miss").textContent = lastMissing.length
      ? ("未找到 " + lastMissing.length + " 个：" + lastMissing.slice(0,10).join(" ") +
         (lastMissing.length>10?" …":""))
      : "";

    if(items.length===0){
      stage.appendChild(emptyState("没有匹配的记录", "请放宽第 4 步的筛选条件后重试。"));
      $("count").textContent = "原始 " + rawRows.length + " 行 → 0 枚";
      setStats(rawRows.length, 0, 0);
      $("gridTip").textContent = ""; $("symTip").textContent = "";
      return;
    }

    var capped = items.length > MAXPREVIEW;
    var shown = capped ? items.slice(0, MAXPREVIEW) : items;

    // 版式先算出来，页数按「全部可打印枚数」算，不受预览上限影响
    var layout = makeLayout(shown);
    layout.mount(stage);
    for(var p=0; p<layout.pages; p++) layout.append(p);
    var pages = Math.ceil(items.length / layout.perPage);

    $("count").textContent = "原始 " + rawRows.length + " 行 → 去重后 " + items.length + " 枚，共 " +
      pages + " 页" + (capped ? "（预览只画前 " + MAXPREVIEW + " 枚，打印时可选全部）" : "");
    setStats(rawRows.length, items.length, pages);
    symWarn(items, layout.symW);
    fitZoom();
  }

  // Code 128 是变长的：同一个框里 Key 越长条越细，细过阈值就扫不动，这里给出预警
  function symWarn(items, symW){
    var tip = $("symTip");
    if(isGS1()){
      if(!$("gs1_gtin").value){
        tip.textContent = "GS1：请在下方选择 GTIN 所在的列。";
        tip.className = "hint err"; return;
      }
      var bad = 0, first = "";
      items.forEach(function(r){
        try{ QRPCodes.gs1Build(gs1Fields(r)); }
        catch(err){ bad++; if(!first) first = err.message; }
      });
      tip.textContent = radio("gs1sym") === "dm"
        ? "GS1 DataMatrix：GS1 元素串（FNC1），医药、生鲜追溯常用。"
        : "GS1 Digital Link 二维码：零售 POS 和手机都能扫（GS1 Sunrise 2027）。";
      tip.className = "hint";
      if(bad){
        tip.textContent += " 有 " + bad + " 行数据不合规，标签上会印出原因（例如：" + first + "）。";
        tip.className = "hint err";
      }
      return;
    }
    if(radio("sym") !== "c128"){
      tip.textContent = radio("sym") === "dm"
        ? "DataMatrix：方形，比二维码更省地方，适合小标签。仅支持 Latin-1 字符。"
        : "二维码：容错高、可存中文，通用性最好。";
      tip.className = "hint";
      return;
    }
    var maxMod = 0, i, n;
    for(i=0;i<items.length;i++){
      if(items[i].err) continue;
      n = QRPCodes.code128Width(items[i].item);
      if(n === 0){ maxMod = -1; break; }
      if(n > maxMod) maxMod = n;
    }
    if(maxMod < 0){
      tip.textContent = "有 Key 含非 ASCII 字符（如中文），Code 128 无法编码，这些标签会显示错误提示。";
      tip.className = "hint err"; return;
    }
    var mm = symW / maxMod;
    tip.textContent = "条形码 Code 128：最窄条宽约 " + (Math.round(mm*1000)/1000) + " mm";
    tip.className = "hint";
    if(mm < MINBAR){
      tip.textContent += "，低于 " + MINBAR + " mm，多数扫描枪会读不到。建议减少每行个数、放大码图或改用二维码 / DataMatrix。";
      tip.className = "hint err";
    }
  }

  function setStats(raw, out, pages){
    $("statRaw").textContent   = String(raw);
    $("statOut").textContent   = String(out);
    $("statPages").textContent = String(pages);
  }

  // 全部用 DOM 节点构建，不使用 innerHTML —— 这样整页没有一处 HTML 写入沉降点，
  // CSP 的 require-trusted-types-for 才能真正开起来。
  function emptyState(title, sub){
    var NS = "http://www.w3.org/2000/svg";
    var d = document.createElement("div"); d.className = "empty";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    [[3,3],[14,3],[3,14]].forEach(function(p){
      var rc = document.createElementNS(NS, "rect");
      rc.setAttribute("x", p[0]); rc.setAttribute("y", p[1]);
      rc.setAttribute("width", "7"); rc.setAttribute("height", "7"); rc.setAttribute("rx", "1");
      svg.appendChild(rc);
    });
    var pa = document.createElementNS(NS, "path");
    pa.setAttribute("d", "M14 14h3v3h-3zM20 14v.01M20 20v.01M17 20v.01");
    svg.appendChild(pa);
    d.appendChild(svg);
    var t = document.createElement("div"); t.className = "t"; t.textContent = title;
    var s = document.createElement("div"); s.className = "s"; s.textContent = sub;
    d.appendChild(t); d.appendChild(s);
    return d;
  }

  function qScale(){ return parseFloat(radio("qrscale")) || 1; }
  function fScale(){ return parseFloat(radio("fscale")) || 1; }
  function isBar(){ return radio("sym") === "c128"; }

  function setVars(symW, symH, fs, gap){   // 传入的已是最终尺寸（mm）
    var st = document.documentElement.style;
    st.setProperty("--symw", Math.round(symW*10)/10 + "mm");
    st.setProperty("--symh", Math.round(symH*10)/10 + "mm");
    fs = Math.round(fs*100)/100;
    st.setProperty("--fs", fs+"mm");
    st.setProperty("--fs2", Math.round(fs*0.82*100)/100+"mm");
    st.setProperty("--gap", gap+"mm");
    st.setProperty("--dclamp", $("dlines").value);
  }

  // 一个 A4 单元格的尺寸推算，autoCols 与 layoutA4 共用，保证两者永远一致
  function a4Metrics(cols_, sel){
    var cw = PW / cols_;                    // 单元格宽度（等分，无间隙 → 刀路等距）
    var descLines = sel.length ? Math.min(3, parseInt($("dlines").value,10)||1) : 0;
    var hasRest = sel.length > 1;
    var qr = Math.floor(cw*(cols_<=2 ? 0.52 : 0.78)*qScale()*10)/10;
    if(qr > cw-3) qr = Math.floor((cw-3)*10)/10;
    var fs = Math.max(2.2, Math.round(Math.min(qr*0.13, cw*0.10)*fScale()*100)/100);
    var gap = Math.max(1.2, Math.round(qr*0.06*10)/10);
    var fs2 = fs*0.82;

    var symW = qr, symH = qr;
    if(isBar()){
      // 一维码横向铺满、纵向压扁：宽尽量大，高约为宽的 1/3
      symW = Math.floor(Math.min(cw-2.5, cw*0.94*qScale())*10)/10;
      symH = Math.max(5, Math.round(symW/3.2*10)/10);
    }
    // 单元格高度 = 码图 + 间距 + 文本行 + 上下内边距，所有格统一
    var cellH = Math.round((symH + gap + fs*1.25 + descLines*fs2*1.2 +
                            (hasRest ? fs2*1.25 : 0) + 3) * 10)/10;
    var rows = Math.max(1, Math.floor(PH / cellH));
    return { cw:cw, qr:qr, symW:symW, symH:symH, fs:fs, gap:gap,
             cellH:cellH, rows:rows, perPage:cols_*rows };
  }

  // 「自动」每行个数：在字号还认得清、Key 两行以内放得下的前提下尽量排密
  function autoCols(items, sel){
    var maxKey = 0, i;
    for(i=0;i<items.length;i++){
      if(!items[i].err && items[i].item.length > maxKey) maxKey = items[i].item.length;
    }
    // 一维码要横向空间，密排会让条宽细到扫不动，候选值收窄
    var cand = isBar() ? [4,2,1] : [8,6,4,2,1];
    for(var j=0;j<cand.length;j++){
      var c = cand[j];
      if(sel.length >= 2 && c > 6) continue;                   // 字段多，别排太密
      var m = a4Metrics(c, sel);
      if(m.fs < 2.55) continue;                                // 字太小，扫得到也看不清
      if(maxKey * 0.58 * m.fs > (m.cw - 2.5) * 2) continue;    // Key 两行放不下
      if(isBar()){
        var mods = 0;
        for(i=0;i<items.length;i++){
          if(items[i].err) continue;
          var n = QRPCodes.code128Width(items[i].item);
          if(n > mods) mods = n;
        }
        if(mods > 0 && m.symW / mods < MINBAR) continue;       // 条太细，扫不动
      }
      return c;
    }
    return 1;
  }

  function colsValue(items, sel){
    var v = $("cols").value;
    if(v === "auto") return { cols:autoCols(items, sel), auto:true };
    return { cols:parseInt(v,10) || 4, auto:false };
  }

  // 版式：先把尺寸算好，页面按需逐页生成（「打印全部」要分批生成，不能一口气冻住页面）。
  // 返回 { perPage, symW, pages, mount(stage), append(页号) }
  function makeLayout(items){
    return (radio("mode") === "a4") ? layoutA4(items) : layoutLabels(items);
  }

  function layoutA4(items){
    var sel = checkedCols();
    var pick = colsValue(items, sel);
    var cols_ = pick.cols;
    var m = a4Metrics(cols_, sel);

    setVars(m.symW, m.symH, m.fs, m.gap);
    setPageStyle("@page{ size:A4; margin:8mm; }");
    $("gridTip").textContent = (pick.auto ? "自动：" : "") +
      cols_ + " 个/行 × " + m.rows + " 行 = 每页 " + m.perPage + " 枚";

    var cs = cols_<=2 ? 8 : (cols_<=4 ? 6 : 4);
    var cut = $("cutline").checked;
    var stage = null;
    return {
      perPage: m.perPage, symW: m.symW, pages: Math.ceil(items.length / m.perPage),
      mount: function(el){ stage = el; },
      append: function(p){
        var page = document.createElement("div"); page.className = "a4page";
        var grid = document.createElement("div"); grid.className = "grid" + (cut ? " cut" : "");
        grid.style.gridTemplateColumns = "repeat("+cols_+", 1fr)";
        grid.style.gridAutoRows = m.cellH + "mm";
        var chunk = items.slice(p*m.perPage, (p+1)*m.perPage);
        chunk.forEach(function(it){ grid.appendChild(makeCell(it, cs, sel)); });
        // 补空格，保证最后一页的格线与其它页完全一致（切刀不会错位）
        if(cut){
          var pad = (Math.ceil(chunk.length/cols_)*cols_) - chunk.length;
          for(var i=0;i<pad;i++){
            var e=document.createElement("div"); e.className="cell"; grid.appendChild(e);
          }
        }
        page.appendChild(grid); stage.appendChild(page);
      }
    };
  }

  function layoutLabels(items){
    var d = labelDim(), w = d[0], h = d[1];
    var sel = checkedCols();
    var lines = 1 + (sel.length ? Math.min(2, parseInt($("dlines").value,10)||1) : 0)
                  + (sel.length>1 ? 1 : 0);
    var textH = h * (lines>=4 ? 0.38 : (lines===3 ? 0.32 : (lines===2 ? 0.24 : 0.16)));
    var qr = Math.floor(Math.min(w-3, h-textH-3)*qScale()*10)/10;
    var qrMax = Math.min(w-2, h-3);
    if(qr > qrMax) qr = Math.floor(qrMax*10)/10;
    if(qr < 8) qr = Math.max(8, Math.min(w,h)-4);
    var fs = Math.max(1.9, Math.round(Math.min(qr*0.14, w*0.085)*fScale()*100)/100);

    var symW = qr, symH = qr;
    if(isBar()){
      symW = Math.floor(Math.min(w-2.5, w*0.94*qScale())*10)/10;
      symH = Math.max(4, Math.round(Math.min(symW/3.2, h-textH-2)*10)/10);
    }
    setVars(symW, symH, fs, Math.max(1, Math.round(qr*0.06*10)/10));
    setPageStyle("@page{ size:"+w+"mm "+h+"mm; margin:0; }");
    $("gridTip").textContent = "";

    var wrap = null;
    return {
      perPage: 1, symW: symW, pages: items.length,      // 标签纸一枚一页
      mount: function(el){
        wrap = document.createElement("div"); wrap.className = "labels";
        el.appendChild(wrap);
      },
      append: function(p){
        var lbl = document.createElement("div"); lbl.className = "lbl";
        lbl.style.width = w+"mm"; lbl.style.height = h+"mm";
        lbl.appendChild(makeCell(items[p], 6, sel)); wrap.appendChild(lbl);
      }
    };
  }

  function valOf(r, o){ return isSumCol(o) ? fmtQty(r.sum) : (r.v[o.name] || ""); }

  function cutText(s){
    var n = parseInt($("dchars").value,10);
    if(isNaN(n) || n<=0 || s.length<=n) return s;
    return s.slice(0, n);
  }

  // sel = checkedCols()，由调用方算好传进来：每格都查一遍 DOM 在几千枚时会明显拖慢
  function makeCell(r, qrCell, sel){
    var d = document.createElement("div"); d.className = "cell";
    // 码图内容 = Key（GS1 模式下 = 所选列拼成的 GS1 数据）。
    // Key 超长的行只显示错误，绝不把截断后的内容编进码里
    var sym = isGS1() ? gs1Symbol(r, qrCell)
                      : (r.err ? { err:r.err } : symbol(r.item, qrCell));
    if(sym.url){
      var img = document.createElement("img");
      img.src = sym.url;
      if(sym.vec) img.className = "vec";
      img.alt = r.item;
      d.appendChild(img);
    }else{
      var bad = document.createElement("div");
      bad.className = "bad";
      bad.textContent = "[" + (sym.err || "无法生成码图") + "]";
      d.appendChild(bad);
    }

    var t = document.createElement("div"); t.className = "txt";
    var t1 = document.createElement("div"); t1.className = "t1";
    t1.textContent = r.err ? r.item.slice(0, 40) + "…" : r.item;
    t.appendChild(t1);
    if(sym.hri){                              // GS1 人可读文字，如 (01)…(17)…(10)…
      var th = document.createElement("div"); th.className = "t3"; th.textContent = sym.hri;
      t.appendChild(th);
    }

    if(sel.length){
      var first = cutText(String(valOf(r, sel[0])));
      if(first){
        var t2 = document.createElement("div"); t2.className = "t2"; t2.textContent = first;
        t.appendChild(t2);
      }
      var rest = sel.slice(1).map(function(o){ return valOf(r,o); })
        .filter(function(s){ return s!==""; }).join("  ");
      if(rest){
        var t3 = document.createElement("div"); t3.className = "t3"; t3.textContent = rest;
        t.appendChild(t3);
      }
    }
    d.appendChild(t);
    return d;
  }

  function labelDim(){
    function fix(n, def){ n = parseFloat(n); if(isNaN(n)) n = def; return Math.min(400, Math.max(10, n)); }
    var v = $("lblsize").value;
    if(v==="custom") return [fix($("cw").value,40), fix($("ch").value,30)];
    var p = v.split("x"); return [fix(p[0],40), fix(p[1],30)];
  }

  function updateCharTip(){
    var sel = checkedCols();
    if(!sel.length){ $("dcharsTip").textContent = ""; return; }
    var o = sel[0], max = 0;
    rawRows.forEach(function(r){
      var s = String(r.v[o.name] || "");
      if(s.length>max) max = s.length;
    });
    $("dchars").max = max || 200;
    $("dcharsTip").textContent = max ? ("「"+o.name+"」最长 "+max+" 字符") : "";
  }

  function setPageStyle(css){ $("pageStyle").textContent = css; }

  function setStatus(msg, kind){
    $("statusText").textContent = msg;
    $("status").className = "pill" + (kind ? " is-"+kind : "");
  }
  function showFileName(name){
    var el = $("fileName");
    el.textContent = name;
    el.classList.remove("hide");
  }

  /* --------------------------------------------------------------- 打印 */
  // 预览最多画 MAXPREVIEW 枚。超过时可以「打印全部」，但一次最多 MAXPRINT 枚：
  // 3 万枚一次性渲染会让页面冻住几十秒，浏览器的打印预览也可能直接崩掉。
  // 「打印全部」按页分批生成，每批只占主线程几十毫秒，界面始终能响应。
  function doPrint(){
    if(rawRows.length===0){ alert("请先载入表格文件"); openDrawer(); return; }
    var items = currentItems(), n = items.length;
    if(n===0){ alert("当前无可打印内容，请调整筛选条件"); return; }

    var note = "";
    if(n > MAXPRINT){
      var from = parseInt($("from").value,10);
      if(isNaN(from) || from < 1) from = 1;
      var to = from + MAXPRINT - 1;
      var ok = confirm("当前共 " + n + " 枚，一次最多打印 " + MAXPRINT + " 枚" +
                       "（再多浏览器的打印预览会非常慢，甚至崩溃）。\n\n" +
                       "「确定」：把第 4 步的「条数范围」设为 " + from + " ~ " + to +
                       "，先打印这一批。打完把范围往后改，接着打下一批。\n" +
                       "「取消」：不打印。");
      if(!ok) return;
      $("from").value = String(from); $("to").value = String(to);
      render();
      items = currentItems(); n = items.length;
      note = "已送打第 " + from + "–" + (from + n - 1) + " 枚。下一批：把「条数范围」改成 " +
             (to + 1) + " ~ " + (to + MAXPRINT);
    }else if(n > MAXPREVIEW){
      var all = confirm("共 " + n + " 枚，超过预览上限 " + MAXPREVIEW + " 枚。\n\n" +
                        "「确定」：渲染并打印全部 " + n + " 枚（会先分批生成，需要等一会儿）\n" +
                        "「取消」：只打印预览里的前 " + MAXPREVIEW + " 枚");
      if(!all){ window.print(); return; }
    }
    if(n <= MAXPREVIEW){ window.print(); return; }
    printAll(items, note);
  }

  function printAll(items, note){
    var stage = $("stage"), btn = $("printBtn");
    var job = ++printJob;                      // 期间任何一次 render() 都会让这个任务作废
    stage.textContent = "";
    var layout = makeLayout(items);
    layout.mount(stage);
    var p = 0;
    btn.disabled = true;
    function restore(){
      btn.disabled = false;
      if(loadedStatus) setStatus(loadedStatus.text, loadedStatus.kind);
    }
    (function step(){
      if(job !== printJob){ restore(); return; }
      var until = Date.now() + 40;
      while(p < layout.pages && Date.now() < until) layout.append(p++);
      setStatus("正在生成 " + Math.min(items.length, p * layout.perPage) + " / " + items.length +
                " 枚…", "warn");
      if(p < layout.pages){ setTimeout(step, 0); return; }
      setStatus("已生成 " + items.length + " 枚，正在打开打印窗口…", "warn");
      // 打印窗口关掉后再换回预览（只画前 MAXPREVIEW 枚）；有的浏览器 print() 不阻塞，
      // 所以不能在 print() 之后立刻重画
      window.addEventListener("afterprint", function(){
        if(job !== printJob) return;
        render(); restore();
        if(note) setStatus(note, "warn");
      }, { once:true });
      setTimeout(function(){ window.print(); btn.disabled = false; }, 0);
    })();
  }

  /* ------------------------------------------------- 面板：左右 / 上下折叠 */
  function isMobile(){ return window.matchMedia("(max-width:900px)").matches; }
  function openDrawer(){
    if(!isMobile()) return;
    $("sidebar").classList.add("is-open");
    $("scrim").hidden = false;
    $("menuBtn").setAttribute("aria-expanded", "true");
  }
  function closeDrawer(){
    $("sidebar").classList.remove("is-open");
    $("scrim").hidden = true;
    $("menuBtn").setAttribute("aria-expanded", "false");
  }
  $("menuBtn").addEventListener("click", function(){
    if($("sidebar").classList.contains("is-open")) closeDrawer(); else openDrawer();
  });
  $("scrim").addEventListener("click", closeDrawer);
  $("doneBtn").addEventListener("click", closeDrawer);
  document.addEventListener("keydown", function(e){ if(e.key === "Escape") closeDrawer(); });
  window.addEventListener("resize", function(){ if(!isMobile()) closeDrawer(); });

  // 左右折叠：整条侧栏收起，预览铺满。只有顶栏最左这一个开关，收/放都点它
  function setRail(on){
    $("app").classList.toggle("is-rail", on);
    var b = $("railBtn");
    b.setAttribute("aria-expanded", on ? "false" : "true");
    b.setAttribute("aria-label", on ? "展开设置面板" : "折叠设置面板");
    b.title = on ? "展开设置面板" : "折叠设置面板";
    setTimeout(function(){ fitZoom(); }, 0);
  }
  $("railBtn").addEventListener("click", function(){
    setRail(!$("app").classList.contains("is-rail"));
  });

  // 上下折叠：一键全部展开 / 收起
  var SECTS = ["sect1","sect2","sect3","sect4"];
  $("foldBtn").addEventListener("click", function(){
    var anyOpen = SECTS.some(function(id){ return $(id).open; });
    SECTS.forEach(function(id){ $(id).open = !anyOpen; });
    this.textContent = anyOpen ? "全部展开" : "全部收起";
  });
  SECTS.forEach(function(id){
    $(id).addEventListener("toggle", function(){
      var anyOpen = SECTS.some(function(s){ return $(s).open; });
      $("foldBtn").textContent = anyOpen ? "全部收起" : "全部展开";
    });
  });

  /* ------------------------------------------------------------- 预览缩放 */
  var STEPS = [0.2,0.25,0.3,0.4,0.5,0.65,0.8,1,1.25,1.5,2];
  var zoom = 1, userZoomed = false;

  function applyZoom(z){
    zoom = Math.min(2, Math.max(0.2, z));
    document.documentElement.style.setProperty("--zoom", String(zoom));
    $("zoomVal").textContent = Math.round(zoom*100) + "%";
    $("zoomOut").disabled = zoom <= STEPS[0] + 1e-6;
    $("zoomIn").disabled  = zoom >= STEPS[STEPS.length-1] - 1e-6;
  }
  function step(dir){
    var i, next = zoom;
    if(dir < 0){ for(i=STEPS.length-1;i>=0;i--) if(STEPS[i] < zoom-1e-6){ next = STEPS[i]; break; } }
    else       { for(i=0;i<STEPS.length;i++)    if(STEPS[i] > zoom+1e-6){ next = STEPS[i]; break; } }
    userZoomed = true;
    applyZoom(next);
  }
  // 窄屏（手机）下让整页正好占满可视宽度；用户手动缩放后不再自动接管
  function fitZoom(force){
    if(userZoomed && !force) return;
    var first = $("stage").firstElementChild;
    if(!first || first.classList.contains("empty")) return;
    // 必须用「不随 zoom 变化的」固有宽度，否则会自我缩放成死循环：
    // A4 恒为 210mm @96dpi；标签模式取单枚标签的 offsetWidth（CSS px，不受 zoom 影响）
    var natural;
    if(first.classList.contains("a4page")){
      natural = 794;
    }else{
      var one = first.querySelector(".lbl");
      if(!one) return;
      natural = one.offsetWidth + 16;
    }
    var avail = $("viewport").clientWidth - 20;
    applyZoom(Math.min(1, avail / natural));
  }
  function resetZoom(){ userZoomed = false; }

  $("zoomOut").addEventListener("click", function(){ step(-1); });
  $("zoomIn").addEventListener("click", function(){ step(1); });
  $("zoomVal").addEventListener("click", function(){ userZoomed = false; fitZoom(true); });
  window.addEventListener("resize", debounce(function(){ fitZoom(); }, 200));

  /* ------------------------------------------------------------- 交互绑定 */
  Array.prototype.forEach.call(document.querySelectorAll('input[name="mode"]'), function(el){
    el.addEventListener("change", function(){
      var isLbl = radio("mode") === "label";
      $("a4opts").classList.toggle("hide", isLbl);
      $("lblopts").classList.toggle("hide", !isLbl);
      resetZoom();
      render();
    });
  });
  $("lblsize").addEventListener("change", function(){
    $("customwrap").classList.toggle("hide", this.value!=="custom");
    resetZoom();
    render();
  });
  ["cols","cutline","cw","ch","dlines","tField"]
    .forEach(function(id){ $(id).addEventListener("change", render); });
  $("sumField").addEventListener("change", function(){
    refreshChips();          // 「·合计」角标跟着走
    onNumFieldChange();      // 数值条件的提示要区分「合计值 / 原始行值」
    updateCharTip();
    render();
  });
  Array.prototype.forEach.call(document.querySelectorAll('input[name="sym"]'), function(el){
    el.addEventListener("change", function(){ $("gs1opts").classList.toggle("hide", !isGS1()); });
  });
  Array.prototype.forEach.call(gs1Selects(), function(el){ el.addEventListener("change", render); });
  $("gs1dom").addEventListener("input", debounce(render, 400));
  ["qrscale","fscale","kwmode","sym","gs1sym"].forEach(function(name){
    Array.prototype.forEach.call(document.querySelectorAll('input[name="'+name+'"]'), function(el){
      el.addEventListener("change", render);
    });
  });
  ["kw","from","to","dchars","nValue"].forEach(function(id){
    $(id).addEventListener("input", debounce(render, 400));
  });
  $("eField").addEventListener("change", function(){ onEnumFieldChange(); render(); });
  $("eValue").addEventListener("change", render);
  $("nField").addEventListener("change", function(){ onNumFieldChange(); render(); });
  $("nOp").addEventListener("change", render);
  $("chipsToggle").addEventListener("click", function(){
    chipsExpanded = !chipsExpanded; refreshChips();
  });
  $("clearFilterBtn").addEventListener("click", function(){
    $("kw").value = ""; $("tField").value = "__all__";
    document.querySelector('input[name="kwmode"][value="fuzzy"]').checked = true;
    $("eField").value = ""; onEnumFieldChange();
    $("nField").value = ""; $("nValue").value = ""; onNumFieldChange();
    $("from").value = ""; $("to").value = "";
    render();
  });
  $("applyBtn").addEventListener("click", function(){ render(); closeDrawer(); });
  $("printBtn").addEventListener("click", doPrint);

  // 拖放高亮（文件本身由覆盖在拖放区上的 <input type=file> 原生接收）
  (function(){
    var drop = $("drop");
    ["dragenter","dragover"].forEach(function(t){
      drop.addEventListener(t, function(e){ e.preventDefault(); drop.classList.add("is-over"); });
    });
    ["dragleave","dragend","drop"].forEach(function(t){
      drop.addEventListener(t, function(){ drop.classList.remove("is-over"); });
    });
  })();

  // 主题：默认跟随系统，手动切换后记在本机 localStorage
  (function(){
    var KEY = "qrprint.theme";
    var saved = null;
    try{ saved = localStorage.getItem(KEY); }catch(e){}
    if(saved === "dark" || saved === "light") document.documentElement.setAttribute("data-theme", saved);
    $("themeBtn").addEventListener("click", function(){
      var cur = document.documentElement.getAttribute("data-theme");
      if(!cur) cur = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      var next = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try{ localStorage.setItem(KEY, next); }catch(e){}
    });
  })();

  function debounce(fn, ms){ var t; return function(){ clearTimeout(t); t = setTimeout(fn, ms); }; }

  applyZoom(1);
  render();                                          // 首屏空状态
  if(isMobile()) openDrawer(); else closeDrawer();   // 手机上先把第 1 步露出来
})();
