// Turns the Lewis Ford tech-hours dashboard workbook (the board-mapped one from Muse) into the board's JSON.
// Used by the ingest function on Netlify and by scripts/parse-local.mjs for testing.
//
// It reads the sheet whose name starts with "Dashboard":
//  - the title line "Week of Mon Dec 14 – Sat Dec 19, 2026"                  -> weekStart
//  - the MAIN SHOP block, up to "MAIN SUBTOTAL": "TEAM — Dave + Austin" rows (members are the rows the team's
//    SUM formulas cover, or else the indented rows under it) and solo rows such as "Roberto — BATRES, ROBERTO C"
//  - the EXPRESS block, up to "EXPRESS SUBTOTAL"
//  - columns by header name, so they can move: Mon, Tue, Wed, Thu, Fri, Sat and MTD ("MTD HOURS (Tekion Dec 1–17)")
// The board name is the part before the dash ("Cody — Dakota Ritchie" shows as CODY).
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

// Charts and pictures aren't needed, and ExcelJS crashes on chart-only drawings, so drawings and charts
// are taken out of the file (and unhooked from the sheets) before loading.
async function withoutDrawings(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  for (const name of Object.keys(zip.files)) {
    if (/^xl\/(drawings|charts)\//.test(name)) {
      zip.remove(name);
    } else if (/^xl\/worksheets\/_rels\/[^/]+\.rels$/.test(name)) {
      const xml = await zip.file(name).async('string');
      zip.file(name, xml.replace(/<Relationship\b[^>]*\/relationships\/drawing"[^>]*\/>/g, ''));
    } else if (/^xl\/worksheets\/[^/]+\.xml$/.test(name)) {
      const xml = await zip.file(name).async('string');
      zip.file(name, xml.replace(/<drawing\b[^>]*\/>/g, ''));
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// ExcelJS cell values can be rich text, formulas, hyperlinks or dates; flatten to plain values.
function plain(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if ('result' in v) return plain(v.result);
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text).join('');
    if ('text' in v) return v.text;
    if ('error' in v) return null;
  }
  return v;
}
function rowsOf(ws) {
  const out = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    const vals = [];
    for (let c = 1; c <= ws.columnCount; c++) vals.push(plain(row.getCell(c).value));
    out[n - 1] = vals;
  });
  for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = [];
  return out;
}
const num = v => (v === null || v === undefined || v === '' || v instanceof Date || isNaN(Number(v)) ? null : Number(v));
const text = v => (v === null || v === undefined ? '' : String(v));
const low = v => text(v).replace(/\s+/g, ' ').trim().toLowerCase();
const pad = n => String(n).padStart(2, '0');
const boardName = a => a.trim().split(/\s+[—–]\s+|\s+-\s+/)[0].trim();

export async function parseWorkbook(buffer, { receivedAt = new Date().toISOString() } = {}) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await withoutDrawings(buffer));
  const warnings = [];
  const ws = wb.worksheets.find(w => /^\s*dashboard/i.test(w.name));
  if (!ws) throw new Error('Could not find the Dashboard sheet (its name should start with "Dashboard").');
  const R = rowsOf(ws);
  const A = R.map(r => text(r[0]));
  const formulaOf = (i, c) => {
    if (c < 0) return null;
    const v = ws.getRow(i + 1).getCell(c + 1).value;
    return v && typeof v === 'object' ? (v.formula || v.sharedFormula || null) : null;
  };

  // Week start from the title lines
  const title = R.slice(0, 6).map(r => r.map(text).join(' ')).join(' ');
  const wm = title.match(/week of\s+(?:mon\w*\.?\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2})\b[\s\S]*?\b(20\d{2})\b/i);
  const mo = wm ? MONTHS.indexOf(wm[1].toLowerCase()) + 1 : 0;
  if (!mo) throw new Error('Could not read the week from the title line (expected "Week of Mon Dec 14 … 2026").');
  const weekStart = `${wm[3]}-${pad(mo)}-${pad(+wm[2])}`;

  // Header rows start with "Technician": the first is Main, the one after the EXPRESS title is Express
  const headerRows = A.map((a, i) => (/^\s*technician/i.test(a) ? i : -1)).filter(i => i >= 0);
  const mainHead = headerRows[0];
  if (mainHead === undefined) throw new Error('Could not find the "Technician" header row.');
  const xpTitle = A.findIndex((a, i) => i > mainHead && /^\s*express\b/i.test(a) && !/subtotal/i.test(a));
  const xpHead = xpTitle < 0 ? undefined : headerRows.find(i => i > xpTitle);
  const endOf = (from, re) => { const i = A.findIndex((a, k) => k > from && re.test(a)); return i < 0 ? R.length : i; };

  const columns = h => {
    const H = R[h].map(low);
    return { day: DAY_KEYS.map(d => H.findIndex(x => x.startsWith(d))), mtd: H.findIndex(x => x.startsWith('mtd')), wk: H.findIndex(x => x.startsWith('wk')) };
  };
  const read = (r, C) => ({ d: C.day.map(c => (c >= 0 ? num(r[c]) : null)), mtd: C.mtd >= 0 ? num(r[C.mtd]) : null });

  function block(from, to, C, label) {
    const out = []; let team = null;
    const close = () => { if (team && !team.lead) warnings.push(`${label}: "${team.title}" had no member rows.`); };
    for (let i = from; i < to; i++) {
      const raw = A[i], a = raw.trim();
      if (!a) continue;
      if (/^team\b/i.test(a)) {
        close();
        // "=SUM(C11:C12)" in a day or WK column names the member rows
        const f = [...C.day, C.wk].map(c => formulaOf(i, c)).find(Boolean);
        const m = f && /([A-Z]+)(\d+):\1(\d+)/.exec(f);
        team = { title: a, lead: null, rows: m ? new Set(Array.from({ length: +m[3] - +m[2] + 1 }, (_, k) => +m[2] - 1 + k)) : null };
        continue;
      }
      const n = boardName(a);
      if (!n) continue;
      const v = read(R[i], C);
      const member = team && (team.rows ? team.rows.has(i) : /^\s/.test(raw));
      if (member) {
        if (!team.lead) { team.lead = { n: n.toUpperCase(), ...v, with: [] }; out.push(team.lead); }
        else team.lead.with.push({ n, ...v });
      } else {
        close(); team = null;
        out.push({ n: n.toUpperCase(), ...v });
      }
    }
    close();
    out.forEach(t => { if (t.with && !t.with.length) delete t.with; });
    return out;
  }

  const mainC = columns(mainHead);
  if (mainC.day.some(c => c < 0)) throw new Error('The Main header row is missing one of the Mon–Sat columns.');
  const main = block(mainHead + 1, endOf(mainHead, /^\s*main subtotal/i), mainC, 'Main');
  if (!main.length) throw new Error('No technicians found in the Main block.');
  let express = [];
  if (xpHead !== undefined) express = block(xpHead + 1, endOf(xpHead, /^\s*express subtotal/i), columns(xpHead), 'Express');
  else warnings.push('No Express block found.');
  if (mainC.mtd < 0) warnings.push('No MTD column found, so month to date will be blank.');

  // "MTD HOURS (Tekion Dec 1–17)" -> "Dec 1–17"
  const lm = mainC.mtd >= 0 ? /\(([^)]*)\)/.exec(text(R[mainHead][mainC.mtd])) : null;
  const mtdLabel = lm ? lm[1].replace(/tekion/i, '').trim() || null : null;

  return { weekStart, mtdLabel, main, express, source: 'workbook', receivedAt, asOf: null, warnings };
}
