/* =====================================================================
   测试用的 zip / xlsx 构造工具（不依赖 SheetJS）：手工拼 xlsx 的各个部件，
   用来构造 SheetJS 写不出来的文件——带命名空间前缀的标签、没有 r 属性的单元格、
   富文本与注音、加密标志、xlsb、压缩炸弹等。
   ===================================================================== */
import { deflateRawSync, crc32 } from 'node:zlib';

/* ---------------------------------------------------------- 压缩炸弹 */
// 最小的 xlsx（zip，deflate 压缩），sheet1.xml 里塞 mb 兆的内容：压缩后只有几百 KB，
// 解压与解析却要好几秒。用来验证超时终止与取消
// files: { 路径: 内容 }；opts.store 为 true 时不压缩，opts.flags 写进通用标志位（1 = 加密）
export function zipFiles(files, opts = {}) {
  const local = [], central = [];
  let off = 0;
  for (const [name, data] of Object.entries(files)) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const comp = opts.store ? raw : deflateRawSync(raw, { level: 9 });
    const nm = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(opts.flags || 0, 6); h.writeUInt16LE(opts.store ? 0 : 8, 8);
    h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(nm.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(opts.flags || 0, 8); c.writeUInt16LE(opts.store ? 0 : 8, 10);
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
  // 每行都写成第 1 行、单元格只有样式没有值：既不触发行数上限，也不占单元格预算，
  // 解析器只能老老实实把整份 XML 扫完——用来模拟「又大又慢」的文件
  const row = '<row r="1">' + '<c r="A1" s="0"/>'.repeat(20) + '</row>';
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

// 手工拼一个 xlsx：sheets 为 [sheet1.xml 的 <sheetData> 内容, …]；可附带 sharedStrings / styles 的内容
export function xlsxParts({ sheets, sst, styles, date1904 = false, prefix = '', wbPath = 'xl/workbook.xml' }, opts) {
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const P = prefix ? prefix + ':' : '', X = prefix ? `xmlns:${prefix}="${ns}"` : `xmlns="${ns}"`;
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="/${wbPath}"/></Relationships>`,
  };
  const wbRels = [];
  const sheetEls = sheets.map((_, i) => {
    wbRels.push(`<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`);
    return `<${P}sheet name="S${i + 1}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
  });
  if (sst) { wbRels.push(`<Relationship Id="rS" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/>`); files['xl/sharedStrings.xml'] = `<?xml version="1.0"?><${P}sst ${X}>${sst}</${P}sst>`; }
  if (styles) { wbRels.push(`<Relationship Id="rT" Type="${rel}/styles" Target="styles.xml"/>`); files['xl/styles.xml'] = `<?xml version="1.0"?><${P}styleSheet ${X}>${styles}</${P}styleSheet>`; }
  const dir = wbPath.slice(0, wbPath.lastIndexOf('/'));
  files[wbPath] = `<?xml version="1.0"?><${P}workbook ${X} xmlns:r="${rel}"><${P}workbookPr${date1904 ? ' date1904="1"' : ''}/><${P}sheets>${sheetEls.join('')}</${P}sheets></${P}workbook>`;
  files[`${dir}/_rels/${wbPath.slice(dir.length + 1)}.rels`] = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels.join('')}</Relationships>`;
  sheets.forEach((sd, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0"?><${P}worksheet ${X}><${P}sheetData>${sd}</${P}sheetData></${P}worksheet>`; });
  return zipFiles(files, opts);
}
