/* Minimal, dependency-free XLSX reader and writer for the browser (and Node 18+).
   Reader: unzips with DecompressionStream("deflate-raw"); every cell is returned as text.
   Writer: stored (uncompressed) zip; strings are inline strings, never formulas. */
(function (root) {
  "use strict";
  const td = new TextDecoder("utf-8");
  const te = new TextEncoder();

  // ------------------------------------------------------------------ zip read
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function unzip(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("الملف ليس ملف Excel صالح (xlsx)");
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const files = {};
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + xlen + clen;
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      files[name] = {method, data: u8.subarray(start, start + csize)};
    }
    return {
      names: Object.keys(files),
      async text(name) {
        const f = files[name]; if (!f) return null;
        const raw = f.method === 0 ? f.data : await inflateRaw(f.data);
        return td.decode(raw);
      },
    };
  }

  // ------------------------------------------------------------------ xml helpers
  const unesc = (s) => s.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-f]+|#\d+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<"; if (k === "gt") return ">"; if (k === "quot") return '"'; if (k === "apos") return "'"; if (k === "amp") return "&";
    return String.fromCodePoint(k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
  });
  const attr = (tag, name) => { const m = tag.match(new RegExp("\\s" + name + '="([^"]*)"')); return m ? unesc(m[1]) : null; };
  const textOf = (xml) => { let s = ""; for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) s += unesc(m[1]); return s; };
  const colIndex = (ref) => { let n = 0; for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

  const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
  function serialToText(v) {
    const ms = Math.round((Number(v) - 25569) * 86400000);
    const d = new Date(ms); if (isNaN(d)) return v;
    const z = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${z(d.getUTCMonth() + 1)}-${z(d.getUTCDate())} ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}:${z(d.getUTCSeconds())}`;
  }

  async function readXlsx(buf) {
    const z = await unzip(buf);
    if (z.names.includes("xl/workbook.bin")) throw new Error("ملفات xlsb غير مدعومة: احفظ الملف بصيغة xlsx");
    const wb = await z.text("xl/workbook.xml");
    if (!wb) throw new Error("الملف ليس ملف Excel صالح (xlsx). الملفات القديمة xls احفظها xlsx أو CSV أولًا");
    const rels = (await z.text("xl/_rels/workbook.xml.rels")) || "";
    const relMap = {};
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) relMap[attr(m[0], "Id")] = attr(m[0], "Target");
    const sheets = [];
    for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
      let target = relMap[attr(m[0], "r:id")] || "";
      target = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
      sheets.push({name: attr(m[0], "name"), path: target});
    }
    const sst = [];
    const ss = await z.text("xl/sharedStrings.xml");
    if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) sst.push(textOf(m[1]));
    const dateStyles = new Set();
    const styles = await z.text("xl/styles.xml");
    if (styles) {
      const custom = {};
      for (const m of styles.matchAll(/<numFmt\b[^>]*>/g)) custom[attr(m[0], "numFmtId")] = attr(m[0], "formatCode") || "";
      const xfs = (styles.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || "";
      let i = 0;
      for (const m of xfs.matchAll(/<xf\b[^>]*>/g)) {
        const id = Number(attr(m[0], "numFmtId") || 0);
        const code = (custom[id] || "").replace(/"[^"]*"|\[[^\]]*\]/g, "");
        if (DATE_IDS.has(id) || (custom[id] && /[ydhs]/i.test(code) && !/^general$/i.test(code))) dateStyles.add(i);
        i++;
      }
    }
    return {
      sheetNames: sheets.map((s) => s.name),
      async sheet(name) {
        const sh = sheets.find((s) => s.name === name) || sheets[0];
        const xml = (await z.text(sh.path)) || "";
        const grid = [];
        for (const rm of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g)) {
          const rAttr = rm[1] || rm[3] || "";
          const rn = Number((rAttr.match(/\sr="(\d+)"/) || [])[1] || grid.length + 1) - 1;
          const cells = [];
          for (const cm of (rm[2] || "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
            const a = " " + cm[1], body = cm[2] || "";
            const ref = attr(a, "r"); const t = attr(a, "t"); const s = Number(attr(a, "s") || -1);
            const ci = ref ? colIndex(ref) : cells.length;
            const vm = body.match(/<v>([\s\S]*?)<\/v>/);
            let v = vm ? unesc(vm[1]) : "";
            if (t === "s") v = sst[Number(v)] ?? "";
            else if (t === "inlineStr") v = textOf(body);
            else if (t === "b") v = v === "1" ? "True" : "False";
            else if ((t === null || t === "n") && v !== "" && dateStyles.has(s)) v = serialToText(v);
            cells[ci] = v;
          }
          for (let k = 0; k < cells.length; k++) if (cells[k] === undefined) cells[k] = "";
          grid[rn] = cells;
        }
        for (let k = 0; k < grid.length; k++) if (!grid[k]) grid[k] = [];
        return grid;
      },
    };
  }

  // ------------------------------------------------------------------ zip write
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

  function zip(entries) {
    const parts = [], central = []; let offset = 0;
    for (const [name, content] of entries) {
      const data = typeof content === "string" ? te.encode(content) : content;
      const nameB = te.encode(name); const crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nameB.length, true);
      parts.push(new Uint8Array(h.buffer), nameB, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nameB.length, true);
      c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), nameB);
      offset += 30 + nameB.length + data.length;
    }
    const csize = central.reduce((s, x) => s + x.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true);
    e.setUint32(12, csize, true); e.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(e.buffer)];
    const out = new Uint8Array(all.reduce((s, x) => s + x.length, 0)); let p = 0;
    for (const x of all) { out.set(x, p); p += x.length; }
    return out;
  }

  const xesc = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colName = (i) => { let s = ""; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

  /** sheets: [{name, headers:[], rows:[[...]], widths:[], note?}] */
  function writeXlsx(sheets) {
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="3"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/></font><font><b/><sz val="11"/><color rgb="FF8E2C48"/><name val="Arial"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF8E2C48"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border/><border><left style="thin"><color rgb="FFE3C6CF"/></left><right style="thin"><color rgb="FFE3C6CF"/></right><top style="thin"><color rgb="FFE3C6CF"/></top><bottom style="thin"><color rgb="FFE3C6CF"/></bottom></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="top" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
    const entries = [];
    const sheetXml = sheets.map((sh) => {
      const rows = []; let r = 1;
      const cell = (ci, ri, v, s) => {
        const ref = colName(ci) + ri;
        if (typeof v === "number" && isFinite(v)) return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
        if (typeof v === "boolean") v = v ? "نعم" : "لا";
        return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xesc(v == null ? "" : v)}</t></is></c>`;
      };
      let merge = "";
      if (sh.note) { rows.push(`<row r="1">${cell(0, 1, sh.note, 3)}</row>`); merge = `<mergeCells count="1"><mergeCell ref="A1:${colName(Math.max(sh.headers.length, 1) - 1)}1"/></mergeCells>`; r = 3; }
      const hr = r;
      rows.push(`<row r="${r}">${sh.headers.map((h, i) => cell(i, r, h, 1)).join("")}</row>`); r++;
      for (const row of sh.rows) { rows.push(`<row r="${r}">${row.map((v, i) => cell(i, r, v, 2)).join("")}</row>`); r++; }
      const cols = (sh.widths || []).map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
      const last = colName(Math.max(sh.headers.length, 1) - 1);
      const filter = sh.rows.length ? `<autoFilter ref="A${hr}:${last}${hr + sh.rows.length}"/>` : "";
      return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="${hr}" topLeftCell="A${hr + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
${cols ? `<cols>${cols}</cols>` : ""}<sheetData>${rows.join("")}</sheetData>${filter}${merge}</worksheet>`;
    });
    entries.push(["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`]);
    entries.push(["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
    entries.push(["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>
${sheets.map((s, i) => `<sheet name="${xesc(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>
${sheets.some((s) => s.rows.length) ? `<definedNames>${sheets.map((s, i) => s.rows.length ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xesc(s.name.slice(0, 31))}'!$A$${s.note ? 3 : 1}:$${colName(s.headers.length - 1)}$${(s.note ? 3 : 1) + s.rows.length}</definedName>` : "").join("")}</definedNames>` : ""}</workbook>`]);
    entries.push(["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`]);
    entries.push(["xl/styles.xml", styles]);
    sheetXml.forEach((x, i) => entries.push([`xl/worksheets/sheet${i + 1}.xml`, x]));
    return zip(entries);
  }

  const api = {readXlsx, writeXlsx, unzip, crc32};
  if (typeof module === "object" && module.exports) module.exports = api; else root.XLSX = api;
})(typeof self !== "undefined" ? self : this);
