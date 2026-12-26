// The two endpoints' logic, kept apart from Netlify so it can be tested with a stand-in store.
import { parseWorkbook } from './parse-workbook.mjs';
import { clean } from './clean.mjs';
import { same, json } from './auth.mjs';

const MAX_BYTES = 10 * 1024 * 1024;
export const STORE_NAME = 'lfs-tech-board';
export const STALE_MINUTES = 26 * 60; // /api/status reports ok:false once the data is older than this
const KEEP_WEEKS = 3;                 // weeks sent to the board (this week, last week for the recap, one spare)

// POST /api/ingest
export async function ingest(req, store, envToken) {
  if (req.method !== 'POST') return json({ ok: false, error: 'Use POST.' }, 405);
  // Token model (fixed Dec 26, 2026 after repeated 401s): the LIVE token is
  // stored in Blobs un der 'ingest-token' and read fresh on every request, so
  // changing it never needs a redeploy. The INGEST_TOKEN env var is the MASTER
  // token: a deployed function only sees the env value from its last deploy,
  // so the env var alone went stale whenever the token was edited in Netlify
  // settings — that desync was the 401 loop. The master is always accepted as
  // a fallback and can rotate the live token without a redeploy by sending it
  // as the Bearer token plus the header x-set-ingest-token: <new value>. On a
  // 401 the response reports sentLength/expectedLength (lengths only).
  const sent = ((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.headers.get('x-ingest-token') || '').trim();
  const master = envToken ? String(envToken).trim() : '';
  let live = '';
  try { const t = await store.get('ingest-token'); if (t) live = String(t).trim(); } catch (_) {}
  const expected = live || master;
  if (!expected && !master) return json({ ok: false, error: 'INGEST_TOKEN is not set on the site.' }, 500);

  const setTo = (req.headers.get('x-set-ingest-token') || '').trim();
  if (setTo) {
    if (!master || !same(sent, master)) return json({ ok: false, error: 'Unauthorized.', sentLength: sent.length, expectedLength: master.length }, 401);
    await store.set('ingest-token', setTo);
    return json({ ok: true, tokenUpdated: true, tokenLength: setTo.length });
  }

  if (!same(sent, expected) && !(master && same(sent, master))) {
    return json({ ok: false, error: 'Unauthorized.', sentLength: sent.length, expectedLength: expected.length }, 401);
  }

  const receivedAt = new Date().toISOString();
  const type = (req.headers.get('content-type') || '').toLowerCase();
  try {
    let feed;
    if (type.includes('application/json')) {
      const body = await req.text();
      if (body.length > MAX_BYTES) return json({ ok: false, error: 'Body too large.' }, 413);
      feed = { ...JSON.parse(body), receivedAt, source: 'json' };
    } else {
      let buf;
      if (type.includes('multipart/form-data')) {
        const form = await req.formData();
        const file = form.get('file') || [...form.values()].find(v => typeof v === 'object');
        if (!file) return json({ ok: false, error: 'No file in the form (use field name "file").' }, 400);
        buf = Buffer.from(await file.arrayBuffer());
      } else {
        buf = Buffer.from(await req.arrayBuffer());
      }
      if (!buf.length) return json({ ok: false, error: 'Empty body.' }, 400);
      if (buf.length > MAX_BYTES) return json({ ok: false, error: 'File too large.' }, 413);
      if (buf[0] !== 0x50 || buf[1] !== 0x4b) return json({ ok: false, error: 'Not an .xlsx file. Send the workbook or JSON.' }, 415);
      feed = await parseWorkbook(buf, { receivedAt });
    }
    const data = clean(feed);
    // Keep the outgoing week if it was only ever saved as "latest" (uploads from before weeks/ existed)
    const prev = await store.get('latest', { type: 'json' });
    if (prev?.weekStart && prev.weekStart !== data.weekStart && !(await store.get(`weeks/${prev.weekStart}`, { type: 'json' }))) {
      await store.setJSON(`weeks/${prev.weekStart}`, prev);
    }
    await store.setJSON('latest', data);
    await store.setJSON(`weeks/${data.weekStart}`, data);   // newest upload for each week, kept for the Monday recap
    await store.setJSON(`history/${receivedAt}`, data);
    const all = [...data.main, ...data.express].flatMap(t => [t, ...(t.with || [])]);
    const weekHours = Math.round(all.reduce((a, p) => a + p.d.reduce((x, y) => x + (y || 0), 0), 0) * 100) / 100;
    return json({ ok: true, receivedAt, weekStart: data.weekStart, rows: data.main.length + data.express.length, weekHours, warnings: data.warnings });
  } catch (e) {
    return json({ ok: false, error: e.message }, e.status || 422);
  }
}

// GET /api/board and GET /api/status. If BOARD_VIEW_KEY is set, both need ?key=<BOARD_VIEW_KEY>.
export async function board(req, store, viewKey) {
  const url = new URL(req.url);
  if (viewKey && !same(url.searchParams.get('key'), viewKey)) return json({ error: 'Unauthorized.' }, 401);
  const latest = await store.get('latest', { type: 'json' });
  if (url.pathname.endsWith('/status')) {
    if (!latest) return json({ ok: false, message: 'No upload yet.' }, 404);
    const ageMinutes = Math.round((Date.now() - new Date(latest.asOf || latest.receivedAt).getTime()) / 60000);
    return json({ ok: ageMinutes <= STALE_MINUTES, receivedAt: latest.receivedAt, asOf: latest.asOf, weekStart: latest.weekStart, ageMinutes, source: latest.source, warnings: latest.warnings });
  }
  if (!latest) return json({ error: 'No upload yet.' }, 404);
  // The board shows last week as a recap until Monday 3 PM, so it gets the most recent weeks, not only the latest upload
  const weeks = { [latest.weekStart]: latest };
  try {
    const { blobs } = await store.list({ prefix: 'weeks/' });
    for (const key of blobs.map(b => b.key).sort().slice(-KEEP_WEEKS)) {
      const w = await store.get(key, { type: 'json' });
      if (w?.weekStart) weeks[w.weekStart] = w;
    }
  } catch { /* the latest upload alone still draws the board */ }
  return json({ ...latest, weeks });
}
