// Savita Jan Seva Kendra — QR Print Queue
// Vercel Serverless + Neon Postgres (free). Env: DATABASE_URL, AUTH_SECRET, SETUP_CODE (optional)
const crypto = require('crypto');
const fs = require('fs');

const SHOP = { name: 'सविता जन सेवा केन्द्र', owner: 'Surjeet Kumar Verma', phone: '+91 7522010241' };
const MAX_BYTES = 4 * 1024 * 1024;
const LOCAL = process.env.LOCAL_TEST === '1';
const LOCAL_FILE = '/tmp/qr-print-local.json';

let _sql = null;
function db() {
  if (_sql) return _sql;
  if (!process.env.DATABASE_URL) return null;
  const { neon } = require('@neondatabase/serverless');
  _sql = neon(process.env.DATABASE_URL);
  return _sql;
}
function secret() { return process.env.AUTH_SECRET || (LOCAL ? 'local-test-secret' : ''); }

// ---------- local test store ----------
function localLoad() {
  try { return JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8')); }
  catch (e) { return { settings: {}, jobs: [] }; }
}
function localSave(s) { fs.writeFileSync(LOCAL_FILE, JSON.stringify(s)); }

// ---------- helpers ----------
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function verifyPw(pw, stored) {
  try {
    const [salt, hash] = String(stored || '').split(':');
    const test = crypto.scryptSync(String(pw), salt, 64);
    return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
  } catch (e) { return false; }
}
function b64url(b) { return Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function signToken() {
  const p = b64url(JSON.stringify({ role: 'admin', exp: Math.floor(Date.now() / 1000) + 12 * 3600 }));
  return p + '.' + b64url(crypto.createHmac('sha256', secret()).update(p).digest());
}
function verifyToken(t) {
  try {
    const [p, sig] = String(t || '').split('.');
    const expect = b64url(crypto.createHmac('sha256', secret()).update(p).digest());
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
    const d = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    return d.role === 'admin' && d.exp > Math.floor(Date.now() / 1000);
  } catch (e) { return false; }
}
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
function makeToken() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let o = ''; for (let i = 0; i < 6; i++) o += c[crypto.randomInt(c.length)];
  return 'PR-' + o;
}
const attempts = new Map();
function blocked(k) { const r = attempts.get(k); return !!(r && r.until > Date.now()); }
function failed(k) { const r = attempts.get(k) || { n: 0, until: 0 }; r.n++; if (r.n >= 5) { r.until = Date.now() + 5 * 60000; r.n = 0; } attempts.set(k, r); }

// ---------- storage ----------
async function ensure(sql) {
  await sql`CREATE TABLE IF NOT EXISTS qr_settings (key TEXT PRIMARY KEY, value TEXT)`;
  await sql`CREATE TABLE IF NOT EXISTS qr_jobs (
    id SERIAL PRIMARY KEY, token TEXT UNIQUE, name TEXT, mobile TEXT,
    copies INT DEFAULT 1, color TEXT, page_size TEXT, file_name TEXT, mime TEXT,
    file_data BYTEA, status TEXT DEFAULT 'pending',
    created_at TIMESTAMPTZ DEFAULT now(), done_at TIMESTAMPTZ)`;
  // auto-delete: 24 ghante purane pending document hata do
  await sql`UPDATE qr_jobs SET file_data=NULL, status='expired' WHERE status='pending' AND created_at < now() - interval '24 hours'`;
}
async function getSetting(sql, key) {
  if (LOCAL) return localLoad().settings[key] || null;
  const rows = await sql`SELECT value FROM qr_settings WHERE key=${key}`;
  return rows.length ? rows[0].value : null;
}
async function setSetting(sql, key, value) {
  if (LOCAL) { const s = localLoad(); s.settings[key] = value; localSave(s); return; }
  await sql`INSERT INTO qr_settings(key,value) VALUES(${key},${value}) ON CONFLICT(key) DO UPDATE SET value=${value}`;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST') return send(405, { ok: false, error: 'POST only' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const action = clean(body.action, 40);
  const sql = LOCAL ? null : db();
  if (!LOCAL && !sql) return send(500, { ok: false, error: 'Server setup baaki hai (DATABASE_URL). Dukaan par sampark karein.' });
  if (!secret()) return send(500, { ok: false, error: 'Server setup baaki hai (AUTH_SECRET).' });
  try {
    if (!LOCAL) await ensure(sql);

    if (action === 'status') {
      const hash = await getSetting(sql, 'admin_hash');
      return send(200, { ok: true, shop: SHOP, setup_needed: !hash, setup_code_needed: !!process.env.SETUP_CODE });
    }

    if (action === 'upload') {
      const name = clean(body.name, 80), mobile = clean(body.mobile, 15);
      const copies = Math.min(50, Math.max(1, parseInt(body.copies, 10) || 1));
      const color = body.color === 'color' ? 'color' : 'bw';
      const pageSize = ['A4', 'A3', 'Legal', 'Photo'].includes(body.page_size) ? body.page_size : 'A4';
      const fileName = clean(body.file_name, 120) || 'document';
      const mime = clean(body.mime, 60);
      const allowed = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
      if (!allowed[mime]) return send(400, { ok: false, error: 'Sirf PDF ya photo (JPG/PNG) bhejein.' });
      if (mobile && !/^[6-9]\d{9}$/.test(mobile.replace(/\D/g, '').slice(-10))) return send(400, { ok: false, error: 'Mobile number sahi daalein ya khaali chhod dein.' });
      const buf = Buffer.from(String(body.data_base64 || ''), 'base64');
      if (!buf.length) return send(400, { ok: false, error: 'File nahi mili. Dobara chunein.' });
      if (buf.length > MAX_BYTES) return send(400, { ok: false, error: 'File 4 MB se badi hai. Chhoti file bhejein ya dukaan par WhatsApp karein.' });
      const head = buf.slice(0, 8).toString('latin1');
      const magicOk = mime === 'application/pdf' ? head.startsWith('%PDF')
        : mime === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8
        : mime === 'image/png' ? head.startsWith('\x89PNG')
        : head.startsWith('RIFF');
      if (!magicOk) return send(400, { ok: false, error: 'File sahi nahi lag rahi. Asli PDF/photo bhejein.' });
      const token = makeToken();
      if (LOCAL) {
        const s = localLoad();
        s.jobs.push({ id: s.jobs.length + 1, token, name, mobile, copies, color, page_size: pageSize, file_name: fileName, mime, data: buf.toString('base64'), status: 'pending', created_at: new Date().toISOString() });
        localSave(s);
      } else {
        await sql`INSERT INTO qr_jobs(token,name,mobile,copies,color,page_size,file_name,mime,file_data)
          VALUES(${token},${name},${mobile},${copies},${color},${pageSize},${fileName},${mime},${buf})`;
      }
      return send(200, { ok: true, token, message: 'Document dukaan ki print queue me aa gaya hai.' });
    }

    if (action === 'setup') {
      const existing = await getSetting(sql, 'admin_hash');
      if (existing) return send(400, { ok: false, error: 'Admin password pehle se set hai. Login karein.' });
      if (process.env.SETUP_CODE && clean(body.code, 60) !== process.env.SETUP_CODE) return send(403, { ok: false, error: 'Setup code galat hai.' });
      const pw = String(body.password || '');
      if (pw.length < 6) return send(400, { ok: false, error: 'Password kam se kam 6 akshar ka rakhein.' });
      await setSetting(sql, 'admin_hash', hashPw(pw));
      return send(200, { ok: true, token: signToken() });
    }

    if (action === 'login') {
      const key = 'login';
      if (blocked(key)) return send(429, { ok: false, error: 'Bahut galat koshish. 5 minute baad try karein.' });
      const hash = await getSetting(sql, 'admin_hash');
      if (!hash) return send(400, { ok: false, error: 'Pehle admin password set karein.', setup_needed: true });
      if (!verifyPw(body.password || '', hash)) { failed(key); return send(401, { ok: false, error: 'Password galat hai.' }); }
      attempts.delete(key);
      return send(200, { ok: true, token: signToken() });
    }

    // ---- admin only ----
    if (!verifyToken(body.token)) return send(401, { ok: false, error: 'Login karein.' });

    if (action === 'list') {
      let jobs;
      if (LOCAL) jobs = localLoad().jobs.filter(j => j.status === 'pending').map(({ data, ...rest }) => rest).reverse();
      else jobs = await sql`SELECT id,token,name,mobile,copies,color,page_size,file_name,mime,status,created_at
        FROM qr_jobs WHERE status='pending' ORDER BY created_at DESC LIMIT 100`;
      return send(200, { ok: true, jobs });
    }
    if (action === 'download') {
      const id = parseInt(body.id, 10);
      if (LOCAL) {
        const j = localLoad().jobs.find(x => x.id === id && x.status === 'pending');
        if (!j || !j.data) return send(404, { ok: false, error: 'Document nahi mila (shayad delete ho gaya).' });
        return send(200, { ok: true, file_name: j.file_name, mime: j.mime, data_base64: j.data });
      }
      const rows = await sql`SELECT file_name,mime,file_data FROM qr_jobs WHERE id=${id} AND status='pending'`;
      if (!rows.length || !rows[0].file_data) return send(404, { ok: false, error: 'Document nahi mila (shayad delete ho gaya).' });
      return send(200, { ok: true, file_name: rows[0].file_name, mime: rows[0].mime, data_base64: Buffer.from(rows[0].file_data).toString('base64') });
    }
    if (action === 'done' || action === 'delete') {
      const id = parseInt(body.id, 10);
      if (LOCAL) {
        const s = localLoad(); const j = s.jobs.find(x => x.id === id);
        if (j) { j.status = action === 'done' ? 'done' : 'deleted'; j.data = null; localSave(s); }
      } else if (action === 'done') {
        await sql`UPDATE qr_jobs SET status='done', file_data=NULL, done_at=now() WHERE id=${id}`;
      } else {
        await sql`UPDATE qr_jobs SET status='deleted', file_data=NULL WHERE id=${id}`;
      }
      return send(200, { ok: true });
    }
    if (action === 'change_password') {
      const hash = await getSetting(sql, 'admin_hash');
      if (!verifyPw(body.old_password || '', hash)) return send(401, { ok: false, error: 'Purana password galat hai.' });
      const pw = String(body.new_password || '');
      if (pw.length < 6) return send(400, { ok: false, error: 'Naya password kam se kam 6 akshar ka rakhein.' });
      await setSetting(sql, 'admin_hash', hashPw(pw));
      return send(200, { ok: true });
    }
    return send(400, { ok: false, error: 'Unknown action' });
  } catch (e) {
    return send(500, { ok: false, error: 'Server error. Thodi der baad try karein.' });
  }
};
