/* =====================================================================
   QRprint — 码制模块（Code 128 一维条码 + Data Matrix ECC200）
   ---------------------------------------------------------------------
   二维码沿用内联的 qrcode.js；本文件补上另外两种，同样不依赖任何外部资源。
   两者都输出 {w, h, get(x,y)} 形式的点阵，再由 toDataURL() 画成 PNG。

   实现依据：
     Code 128  —— ISO/IEC 15417，107 个 11 模块图案 + 模 103 校验
     Data Matrix —— ISO/IEC 16022 ECC200：ASCII 编码 + GF(256) RS 纠错
                    + Annex F 的 utah 放置算法
   ===================================================================== */
var QRPCodes = (function(){
  "use strict";

  /* ============================================================ Code 128 */
  // 107 个图案，每个 6 个元素（条,空,条,空,条,空）共 11 模块；106 为终止符（13 模块）
  var C128 = [
    "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
    "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
    "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
    "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
    "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
    "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
    "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
    "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
    "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
    "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
    "114131","311141","411131","211412","211214","211232","2331112"
  ];
  var START_B = 104, START_C = 105, STOP = 106;

  function isDigits(s){ return /^[0-9]+$/.test(s); }

  // 只支持可打印 ASCII（32~126）。中文等超出 Code 128 字符集，返回 null 由调用方提示。
  function code128Values(text){
    var i;
    for(i=0;i<text.length;i++){
      var c = text.charCodeAt(i);
      if(c < 32 || c > 126) return null;
    }
    if(text.length === 0) return null;

    var vals = [];
    if(isDigits(text) && text.length % 2 === 0){
      // 纯偶数位数字 → 全程 Code C，长度减半
      vals.push(START_C);
      for(i=0;i<text.length;i+=2) vals.push(parseInt(text.substr(i,2),10));
    }else{
      // 其余一律 Code B，简单且永远合法
      vals.push(START_B);
      for(i=0;i<text.length;i++) vals.push(text.charCodeAt(i) - 32);
    }
    // 校验位：起始符权重 1，其后依次 1,2,3…，模 103
    var sum = vals[0];
    for(i=1;i<vals.length;i++) sum += vals[i] * i;
    vals.push(sum % 103);
    vals.push(STOP);
    return vals;
  }

  // 展开成模块位数组（1=条，0=空），两端各留 10 模块静区
  function code128Modules(text){
    var vals = code128Values(text);
    if(!vals) return null;
    var QUIET = 10, bits = [], i, k;
    for(i=0;i<QUIET;i++) bits.push(0);
    for(i=0;i<vals.length;i++){
      var pat = C128[vals[i]], dark = 1;
      for(k=0;k<pat.length;k++){
        var n = pat.charCodeAt(k) - 48;
        while(n-- > 0) bits.push(dark);
        dark ^= 1;
      }
    }
    for(i=0;i<QUIET;i++) bits.push(0);
    return { bits:bits, values:vals };
  }

  /* ========================================================= Data Matrix */
  // GF(256)，本原多项式 0x12D
  var LOG = new Int16Array(256), EXP = new Int16Array(512);
  (function(){
    var x = 1;
    for(var i=0;i<255;i++){
      EXP[i] = x; LOG[x] = i;
      x <<= 1;
      if(x & 0x100) x ^= 0x12D;
    }
    for(i=255;i<512;i++) EXP[i] = EXP[i-255];
    LOG[0] = 0;
  })();
  function gmul(a,b){ return (a===0||b===0) ? 0 : EXP[LOG[a]+LOG[b]]; }

  // 生成多项式 Π(x - α^i)，i = 1..n（Data Matrix 从 α^1 起）
  function rsGen(n){
    var g = [1], i, j;
    for(i=1;i<=n;i++){
      g.push(0);
      for(j=g.length-1;j>0;j--) g[j] = g[j-1] ^ gmul(g[j], EXP[i]);
      g[0] = gmul(g[0], EXP[i]);
    }
    return g;   // g[0] 为常数项，g[n] = 1
  }
  function rsEcc(data, n){
    var g = rsGen(n), ecc = new Array(n), i, j;
    for(i=0;i<n;i++) ecc[i] = 0;
    for(i=0;i<data.length;i++){
      var f = data[i] ^ ecc[0];
      for(j=0;j<n-1;j++) ecc[j] = ecc[j+1] ^ gmul(g[n-1-j], f);
      ecc[n-1] = gmul(g[0], f);
    }
    return ecc;
  }

  // 方形规格，覆盖到 204 个数据码字，够任何 Key 用（ISO/IEC 16022 表 7）
  //            [符号边长, 数据码字, 纠错码字, 区块行数(=列数), RS 交错块数]
  // 52×52 起纠错码分成两块交错排列：码字 k 属于第 k % 块数 块
  var DM_SIZES = [
    [10,   3,   5, 1, 1], [12,   5,   7, 1, 1], [14,   8,  10, 1, 1], [16,  12,  12, 1, 1],
    [18,  18,  14, 1, 1], [20,  22,  18, 1, 1], [22,  30,  20, 1, 1], [24,  36,  24, 1, 1],
    [26,  44,  28, 1, 1], [32,  62,  36, 2, 1], [36,  86,  42, 2, 1], [40, 114,  48, 2, 1],
    [44, 144,  56, 2, 1], [48, 174,  68, 2, 1], [52, 204,  84, 2, 2]
  ];

  // 按交错块分别计算纠错码，再交错排回：块 b 取数据码字 b, b+n, b+2n…，
  // 它的第 i 个纠错码字放在纠错区的 b + i*n 位置
  function dmEcc(data, eccN, blocks){
    if(blocks === 1) return rsEcc(data, eccN);
    var per = eccN / blocks, out = new Array(eccN), b, i;
    for(b=0;b<blocks;b++){
      var part = [];
      for(i=b;i<data.length;i+=blocks) part.push(data[i]);
      var e = rsEcc(part, per);
      for(i=0;i<per;i++) out[b + i*blocks] = e[i];
    }
    return out;
  }

  // ASCII 编码：两位数字合并，其余单字节；>127 用 Upper Shift(235)
  function dmEncode(text){
    var out = [], i = 0;
    while(i < text.length){
      var c = text.charCodeAt(i);
      var d1 = text.charCodeAt(i), d2 = (i+1 < text.length) ? text.charCodeAt(i+1) : -1;
      if(d1>=48 && d1<=57 && d2>=48 && d2<=57){
        out.push((d1-48)*10 + (d2-48) + 130); i += 2; continue;
      }
      if(c < 128){ out.push(c + 1); i++; continue; }
      if(c < 256){ out.push(235); out.push(c - 128 + 1); i++; continue; }
      return null;   // 非 Latin-1（如中文）无法用 ASCII 编码方案表示
    }
    return out;
  }

  // 填充：首个用 129(PAD)，其后按 253 状态随机化
  function dmPad(data, cap){
    if(data.length > cap) return null;
    if(data.length < cap){
      data.push(129);
      while(data.length < cap){
        var pos = data.length + 1;                 // 1 基码字位置
        var r = ((149 * pos) % 253) + 1;
        var v = 129 + r;
        data.push(v > 254 ? v - 254 : v);
      }
    }
    return data;
  }

  /* ---- Annex F：把码字比特摆进映射矩阵 ---- */
  function dmPlace(nrow, ncol, total){
    var arr = new Int32Array(nrow*ncol);           // 0 = 未填，否则 = 码字号*10 + 位号

    function put(row, col, chr, bit){
      if(row < 0){ row += nrow; col += 4 - ((nrow + 4) % 8); }
      if(col < 0){ col += ncol; row += 4 - ((ncol + 4) % 8); }
      arr[row*ncol + col] = chr*10 + bit;
    }
    function utah(row, col, chr){
      put(row-2, col-2, chr, 1); put(row-2, col-1, chr, 2);
      put(row-1, col-2, chr, 3); put(row-1, col-1, chr, 4);
      put(row-1, col,   chr, 5); put(row,   col-2, chr, 6);
      put(row,   col-1, chr, 7); put(row,   col,   chr, 8);
    }
    function corner1(chr){
      put(nrow-1, 0, chr, 1); put(nrow-1, 1, chr, 2); put(nrow-1, 2, chr, 3);
      put(0, ncol-2, chr, 4); put(0, ncol-1, chr, 5); put(1, ncol-1, chr, 6);
      put(2, ncol-1, chr, 7); put(3, ncol-1, chr, 8);
    }
    function corner2(chr){
      put(nrow-3, 0, chr, 1); put(nrow-2, 0, chr, 2); put(nrow-1, 0, chr, 3);
      put(0, ncol-4, chr, 4); put(0, ncol-3, chr, 5); put(0, ncol-2, chr, 6);
      put(0, ncol-1, chr, 7); put(1, ncol-1, chr, 8);
    }
    function corner3(chr){
      put(nrow-3, 0, chr, 1); put(nrow-2, 0, chr, 2); put(nrow-1, 0, chr, 3);
      put(0, ncol-2, chr, 4); put(0, ncol-1, chr, 5); put(1, ncol-1, chr, 6);
      put(2, ncol-1, chr, 7); put(3, ncol-1, chr, 8);
    }
    function corner4(chr){
      put(nrow-1, 0, chr, 1); put(nrow-1, ncol-1, chr, 2); put(nrow-3, 0, chr, 3);
      put(nrow-2, 0, chr, 4); put(nrow-1, 0, chr, 5); put(nrow-3, ncol-1, chr, 6);
      put(nrow-2, ncol-1, chr, 7); put(nrow-1, ncol-1, chr, 8);
    }
    function free(r,c){ return arr[r*ncol + c] === 0; }

    var chr = 1, row = 4, col = 0;
    do{
      if(row === nrow && col === 0) corner1(chr++);
      if(row === nrow-2 && col === 0 && (ncol % 4) !== 0) corner2(chr++);
      if(row === nrow-2 && col === 0 && (ncol % 8) === 4) corner3(chr++);
      if(row === nrow+4 && col === 2 && (ncol % 8) === 0) corner4(chr++);
      do{
        if(row < nrow && col >= 0 && free(row,col)) utah(row, col, chr++);
        row -= 2; col += 2;
      }while(row >= 0 && col < ncol);
      row += 1; col += 3;
      do{
        if(row >= 0 && col < ncol && free(row,col)) utah(row, col, chr++);
        row += 2; col -= 2;
      }while(row < nrow && col >= 0);
      row += 3; col += 1;
    }while(row < nrow || col < ncol);

    // 右下角 2×2 若未被码字占用，按规范填成固定图案：
    //   ■ □        -1 = 恒暗
    //   □ ■        -2 = 恒亮
    var corner = false;
    if(free(nrow-1, ncol-1)){
      arr[(nrow-1)*ncol + ncol-1] = -1;
      arr[(nrow-2)*ncol + ncol-2] = -1;
      arr[(nrow-1)*ncol + ncol-2] = -2;
      arr[(nrow-2)*ncol + ncol-1] = -2;
      corner = true;
    }
    return { map:arr, cornerFixed:corner, used:chr-1, expect:total };
  }

  function dataMatrix(text){
    var data = dmEncode(text);
    return data ? dmSymbol(data) : null;
  }

  // 由已编码好的数据码字生成符号（GS1 DataMatrix 先插入 FNC1 再走这里）
  function dmSymbol(data){
    var spec = null, i;
    for(i=0;i<DM_SIZES.length;i++){
      if(data.length <= DM_SIZES[i][1]){ spec = DM_SIZES[i]; break; }
    }
    if(!spec) return null;

    var side = spec[0], cap = spec[1], eccN = spec[2], reg = spec[3];
    data = dmPad(data.slice(), cap);
    if(!data) return null;
    var all = data.concat(dmEcc(data, eccN, spec[4]));

    // 映射矩阵尺寸 = 符号尺寸去掉每个区块四周的定位边
    var nrow = side - 2*reg, ncol = side - 2*reg;
    var pl = dmPlace(nrow, ncol, all.length);

    var mapBits = new Uint8Array(nrow*ncol);
    for(i=0;i<nrow*ncol;i++){
      var v = pl.map[i];
      if(v === -1){ mapBits[i] = 1; continue; }    // 角落固定暗
      if(v <= 0){ mapBits[i] = 0; continue; }      // 角落固定亮
      var cw = Math.floor(v/10), bit = v % 10;      // bit 1 = 最高位
      mapBits[i] = (all[cw-1] >> (8 - bit)) & 1;
    }

    // 组装成完整符号：每个区块加 L 形定位边与交替时钟边
    var dr = nrow / reg, dc = ncol / reg;           // 单区块数据区尺寸
    var sym = new Uint8Array(side*side);
    var ri, rj, r, c;
    for(ri=0; ri<reg; ri++){
      for(rj=0; rj<reg; rj++){
        var r0 = ri*(dr+2), c0 = rj*(dc+2);
        for(r=0;r<dr;r++){
          for(c=0;c<dc;c++){
            sym[(r0+1+r)*side + (c0+1+c)] = mapBits[(ri*dr+r)*ncol + (rj*dc+c)];
          }
        }
        for(r=0;r<dr+2;r++){
          sym[(r0+r)*side + c0] = 1;                         // 左边实心
          sym[(r0+r)*side + (c0+dc+1)] = (r % 2) ? 1 : 0;    // 右边交替
        }
        for(c=0;c<dc+2;c++){
          sym[(r0+dr+1)*side + (c0+c)] = 1;                  // 下边实心
          sym[r0*side + (c0+c)] = (c % 2) ? 0 : 1;           // 上边交替
        }
      }
    }
    return { size:side, bits:sym, codewords:all, data:data, ecc:all.slice(cap),
             spec:spec, place:pl };
  }

  /* ===================================================== 画成 SVG data URL */
  // 用矢量而不是位图：打印时无论放大到多少 mm，条宽/模块边界都是精确的，
  // 不会像位图那样被重采样糊掉——这对能否扫得动是关键。
  function svgURL(w, h, path, stretch){
    var s = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" ' +
            (stretch ? 'preserveAspectRatio="none" ' : '') +
            'shape-rendering="crispEdges">' +
            '<rect width="' + w + '" height="' + h + '" fill="#fff"/>' +
            '<path fill="#000" d="' + path + '"/></svg>';
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(s);
  }

  // Code 128：viewBox 单位 = 1 模块；barH 为条高（模块数）
  function code128URL(text, barH){
    var m = code128Modules(text);
    if(!m) return null;
    var h = barH || 30, d = "", i = 0, bits = m.bits;
    while(i < bits.length){
      if(bits[i]){
        var j = i; while(j < bits.length && bits[j]) j++;
        d += "M" + i + " 0h" + (j-i) + "v" + h + "h-" + (j-i) + "z";
        i = j;
      }else i++;
    }
    // 条码横向被拉伸填满标签框：各条宽度按同一比例缩放，相对关系不变，仍可扫
    return svgURL(bits.length, h, d, true);
  }
  // 一个 Key 编成 Code 128 后的总模块数（用来算最窄条宽是否还扫得动）
  function code128Width(text){
    var m = code128Modules(text);
    return m ? m.bits.length : 0;
  }

  // Data Matrix：viewBox 单位 = 1 模块，quiet 为静区模块数（规范要求 ≥1）
  function dataMatrixURL(text, quiet){
    var dm = dataMatrix(text);
    return dm ? dmURL(dm, quiet) : null;
  }
  function dmURL(dm, quiet){
    var q = (quiet === undefined) ? 2 : quiet;
    var n = dm.size, side = n + 2*q, d = "", r, c;
    for(r=0;r<n;r++){
      c = 0;
      while(c < n){
        if(dm.bits[r*n+c]){
          var e = c; while(e < n && dm.bits[r*n+e]) e++;
          d += "M" + (c+q) + " " + (r+q) + "h" + (e-c) + "v1h-" + (e-c) + "z";
          c = e;
        }else c++;
      }
    }
    return svgURL(side, side, d);
  }

  /* ================================================================ GS1 */
  // GTIN + 批号 / 序列号 / 日期 → GS1 Digital Link（印成二维码）或 GS1 元素串（印成 GS1 DataMatrix）。
  // 规则与姊妹项目 qrbarcode（gs1.py）一致，两边跑同一份测试向量（test/gs1_vectors.json）。
  // 数据有误时抛出 Error，message 是可以直接印在标签上的中文提示。
  var GS1_DATES = [["prod_date", "11", "生产日期"], ["pack_date", "13", "包装日期"],
                   ["best_before", "15", "最佳食用日期"], ["expiry", "17", "有效期"]];
  // GS1 字符集 82（General Specifications 图 7.11-1），批号 / 序列号最多 20 个字符
  var GS1_CSET82 = /^[!"%&'()*+,\-.\/0-9:;<=>?A-Z_a-z]{1,20}$/;

  // 模 10 校验位（GTIN、EAN 通用）：从右往左权重 3、1 交替
  function gs1CheckDigit(digits){
    var sum = 0, w = 3, i;
    for(i = digits.length - 1; i >= 0; i--){ sum += (digits.charCodeAt(i) - 48) * w; w = 4 - w; }
    return (10 - sum % 10) % 10;
  }

  // GTIN-8/12/13/14 → 14 位，并核对校验位
  function gs1Gtin(raw){
    var s = String(raw).trim();
    if(!/^(\d{8}|\d{12,14})$/.test(s)) throw new Error("GTIN 须为 8、12、13 或 14 位数字");
    var g = ("00000000000000" + s).slice(-14), cd = gs1CheckDigit(g.slice(0, 13));
    if(Number(g.charAt(13)) !== cd) throw new Error("GTIN 校验位应为 " + cd + "，不是 " + g.charAt(13));
    return g;
  }

  // 日期 → YYMMDD。接受 YYMMDD、YYYY-MM-DD（也可用 / 或 .），以及 Excel 日期序列号
  // （读 xlsx 时日期单元格是数字）。日为 00 表示当月月底，GS1 允许。
  function gs1Date(raw, label){
    var s = String(raw).trim(), m, y, mo, d;
    if((m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/.exec(s))){ y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if(/^\d{6}$/.test(s)){ y = 2000 + +s.slice(0, 2); mo = +s.slice(2, 4); d = +s.slice(4); }
    else if(/^\d{5}(\.\d+)?$/.test(s)){
      // Excel 序列号：自 1899-12-30 起的天数，5 位数覆盖 1927–2173 年
      var t = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000);
      y = t.getUTCFullYear(); mo = t.getUTCMonth() + 1; d = t.getUTCDate();
    }
    else throw new Error(label + "须为 YYMMDD、YYYY-MM-DD 或 Excel 日期");
    if(y < 2000 || y > 2099) throw new Error(label + "须在 2000–2099 年之间");
    if(mo < 1 || mo > 12) throw new Error(label + "的月份无效");
    if(d !== 0 && (d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate())) throw new Error(label + "的日期无效");
    return ("0" + (y % 100)).slice(-2) + ("0" + mo).slice(-2) + ("0" + d).slice(-2);
  }

  function gs1Text(raw, label){
    var s = String(raw).trim();
    if(!GS1_CSET82.test(s)) throw new Error(label + "须为 1–20 个 GS1 允许的字符（字母、数字和常用符号，不含空格和中文）");
    return s;
  }

  // 解析域名：https 开头，可带路径前缀，不带 ? # 和账号密码；默认 GS1 的 id.gs1.org
  function gs1Resolver(raw){
    var s = String(raw == null ? "" : raw).trim() || "https://id.gs1.org";
    var m = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)(\/[^?#\s]*)?$/.exec(s);
    if(!m) throw new Error("解析域名须为 https:// 开头、不带 ? 和 # 的网址");
    return "https://" + m[1] + (m[2] || "").replace(/\/+$/, "");
  }

  // fields：{gtin, batch（或 lot）, serial, prod_date, pack_date, best_before, expiry}；空值视为未填
  function gs1Build(fields){
    var f = fields || {};
    function has(k){ return f[k] != null && String(f[k]).trim() !== ""; }
    if(!has("gtin")) throw new Error("缺少 GTIN");
    var batch = has("batch") ? f.batch : (has("lot") ? f.lot : "");
    var item = { gtin: gs1Gtin(f.gtin),
                 batch: batch !== "" ? gs1Text(batch, "批号") : "",
                 serial: has("serial") ? gs1Text(f.serial, "序列号") : "",
                 dates: [] };                               // [[AI, YYMMDD]]，按 AI 从小到大
    GS1_DATES.forEach(function(d){ if(has(d[0])) item.dates.push([d[1], gs1Date(f[d[0]], d[2])]); });
    return item;
  }

  // 与 Python urllib.parse.quote(v, safe="") 一致：字母数字和 -._~ 以外一律百分号编码
  function gs1Pct(v){
    return encodeURIComponent(v).replace(/[!'()*]/g, function(c){
      return "%" + c.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  function gs1DigitalLink(item, resolver){
    var path = "/01/" + item.gtin;
    if(item.batch) path += "/10/" + gs1Pct(item.batch);
    if(item.serial) path += "/21/" + gs1Pct(item.serial);
    var q = item.dates.map(function(d){ return d[0] + "=" + d[1]; }).join("&");
    return gs1Resolver(resolver) + path + (q ? "?" + q : "");
  }

  // 人可读的元素串；定长 AI（01、日期）在前，变长 AI（10、21）在后，少用一个 FNC1
  function gs1ElementString(item){
    var s = "(01)" + item.gtin;
    item.dates.forEach(function(d){ s += "(" + d[0] + ")" + d[1]; });
    if(item.batch) s += "(10)" + item.batch;
    if(item.serial) s += "(21)" + item.serial;
    return s;
  }

  // GS1 DataMatrix：首码字 FNC1(232) 表明是 GS1 数据；变长字段后面还有字段时，再用 FNC1 分隔
  function gs1DataMatrix(item){
    var cw = [232], s = "01" + item.gtin, vars = [];
    item.dates.forEach(function(d){ s += d[0] + d[1]; });
    if(item.batch) vars.push("10" + item.batch);
    if(item.serial) vars.push("21" + item.serial);
    vars.forEach(function(v, i){
      s += v;
      if(i < vars.length - 1){ cw = cw.concat(dmEncode(s)); cw.push(232); s = ""; }
    });
    return dmSymbol(cw.concat(dmEncode(s)));
  }
  function gs1DataMatrixURL(item, quiet){
    var dm = gs1DataMatrix(item);
    return dm ? dmURL(dm, quiet) : null;
  }

  return {
    gs1Build: gs1Build,
    gs1CheckDigit: gs1CheckDigit,
    gs1Date: gs1Date,
    gs1DigitalLink: gs1DigitalLink,
    gs1ElementString: gs1ElementString,
    gs1DataMatrix: gs1DataMatrix,
    gs1DataMatrixURL: gs1DataMatrixURL,
    code128Modules: code128Modules,
    code128Values: code128Values,
    code128URL: code128URL,
    code128Width: code128Width,
    dataMatrix: dataMatrix,
    dataMatrixURL: dataMatrixURL,
    dmEncode: dmEncode,
    rsEcc: rsEcc,
    gmul: gmul,
    EXP: EXP,
    LOG: LOG,
    C128: C128,
    DM_SIZES: DM_SIZES
  };
})();
