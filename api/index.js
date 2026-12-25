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
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'customer'`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS file_size INT DEFAULT 0`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS pages INT DEFAULT 1`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS amount_paise INT DEFAULT 0`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS pay_status TEXT DEFAULT 'na'`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS utr TEXT`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ`;
  await sql`ALTER TABLE qr_jobs ADD COLUMN IF NOT EXISTS agent_error TEXT`;
  await cleanup(sql);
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

async function dashSettings(sql){
  const g=async(k,d)=>{const v=await getSetting(sql,k);return v==null?d:v;};
  const rateBw=Math.max(0,Math.min(1000,parseFloat(await g('rate_bw','5'))||0));
  const rateColor=Math.max(0,Math.min(1000,parseFloat(await g('rate_color','10'))||0));
  const upiId=clean(await g('upi_id',''),80);
  return { auto_print:(await g('auto_print','0'))==='1', permission_mode:(await g('permission_mode','0'))==='1',
    queue_paused:(await g('queue_paused','0'))==='1', auto_delete_hours:parseInt(await g('auto_delete_hours','24'),10)||24,
    upi_id:upiId, upi_name:clean(await g('upi_name',SHOP.name),80), rate_bw:rateBw, rate_color:rateColor,
    payment_enabled:!!upiId, agent_enabled:!!(await getSetting(sql,'agent_key_hash')),
    agent_key_hint:await g('agent_key_hint','') };
}
function payInfo(st,copies,color,pages){
  if(!st.payment_enabled) return { required:false, amount_paise:0, amount:0 };
  const rate=color==='color'?st.rate_color:st.rate_bw;
  const amountPaise=Math.round(rate*100)*copies*pages;
  return { required:amountPaise>0, amount_paise:amountPaise, amount:amountPaise/100, rate, copies, pages,
    upi_id:st.upi_id, upi_name:st.upi_name };
}
async function agentOk(sql,key){
  const stored=await getSetting(sql,'agent_key_hash');
  if(!stored||!key) return false;
  const hash=crypto.createHash('sha256').update(String(key)).digest('hex');
  try{return crypto.timingSafeEqual(Buffer.from(hash),Buffer.from(stored));}catch(e){return false;}
}
async function cleanup(sql){
  const st=await dashSettings(sql);
  const hrs=Math.min(120,Math.max(1,st.auto_delete_hours));
  if(LOCAL){
    const s=localLoad(); const now=Date.now();
    s.jobs=s.jobs.filter(j=>now-new Date(j.created_at).getTime() < 5*864e5);
    s.jobs.forEach(j=>{ if(j.status==='printing'&&j.claimed_at&&now-new Date(j.claimed_at).getTime()>10*60000){j.status='pending';j.claimed_at=null;}
      if((j.status==='pending'||j.status==='waiting') && now-new Date(j.created_at).getTime()>hrs*36e5){j.status='expired';j.data=null;} });
    localSave(s); return;
  }
  await sql`UPDATE qr_jobs SET status='pending',claimed_at=NULL WHERE status='printing' AND claimed_at < now() - interval '10 minutes'`;
  await sql`DELETE FROM qr_jobs WHERE created_at < now() - interval '5 days'`;
  await sql`UPDATE qr_jobs SET file_data=NULL,status='expired' WHERE status IN ('pending','waiting','printing') AND created_at < now() - (${hrs} * interval '1 hour')`;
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
    if (!LOCAL) await ensure(sql); else await cleanup(null);

    if (action === 'status') {
      const hash = await getSetting(sql, 'admin_hash');
      const st = await dashSettings(sql);
      return send(200, { ok: true, shop: SHOP, setup_needed: !hash, setup_code_needed: !!process.env.SETUP_CODE,
        payment: { enabled: st.payment_enabled, upi_id: st.payment_enabled ? st.upi_id : '', upi_name: st.upi_name,
          rate_bw: st.rate_bw, rate_color: st.rate_color } });
    }

    if (action === 'pay_utr') {
      const token = clean(body.token, 20).toUpperCase();
      const utr = clean(body.utr, 30).replace(/\s/g, '');
      if (!/^PR-[A-Z0-9]{6}$/.test(token)) return send(400, { ok: false, error: 'Token sahi nahi hai.' });
      if (!/^[A-Za-z0-9]{6,30}$/.test(utr)) return send(400, { ok: false, error: 'UTR / reference number sahi daalein (payment app ki history me milta hai).' });
      if (LOCAL) {
        const s = localLoad(); const j = s.jobs.find(x => x.token === token);
        if (!j) return send(404, { ok: false, error: 'Token nahi mila.' });
        if (j.pay_status === 'paid') return send(200, { ok: true, pay_status: 'paid', message: 'Payment pehle se Paid mark hai.' });
        if (!j.pay_status || j.pay_status === 'na') return send(400, { ok: false, error: 'Is job par online payment lagu nahi hai.' });
        j.utr = utr; j.pay_status = 'utr_submitted'; localSave(s);
      } else {
        const rows = await sql`SELECT pay_status FROM qr_jobs WHERE token=${token}`;
        if (!rows.length) return send(404, { ok: false, error: 'Token nahi mila.' });
        if (rows[0].pay_status === 'paid') return send(200, { ok: true, pay_status: 'paid', message: 'Payment pehle se Paid mark hai.' });
        if (!rows[0].pay_status || rows[0].pay_status === 'na') return send(400, { ok: false, error: 'Is job par online payment lagu nahi hai.' });
        await sql`UPDATE qr_jobs SET utr=${utr},pay_status='utr_submitted' WHERE token=${token}`;
      }
      return send(200, { ok: true, pay_status: 'utr_submitted',
        message: 'UTR dukaan ko mil gaya. Dukaan payment check karke Paid mark karegi — tab tak status "Verification baaki" rahega.' });
    }

    // ---- print agent (alag key, admin password nahi) ----
    if (['agent_pending','agent_download','agent_done','agent_fail'].includes(action)) {
      if (blocked('agent')) return send(429, { ok: false, error: 'Bahut galat koshish. 5 minute baad try karein.' });
      if (!(await agentOk(sql, body.agent_key))) { failed('agent'); return send(401, { ok: false, error: 'Agent key galat hai ya band kar di gayi hai.' }); }
      attempts.delete('agent');
      if (action === 'agent_pending') {
        let jobs;
        if (LOCAL) jobs = localLoad().jobs.filter(j => j.status === 'pending')
          .map(j => ({ id:j.id, token:j.token, name:j.name, copies:j.copies, color:j.color, page_size:j.page_size,
            file_name:j.file_name, mime:j.mime, pages:j.pages||1, pay_status:j.pay_status||'na', created_at:j.created_at }));
        else jobs = await sql`SELECT id,token,name,copies,color,page_size,file_name,mime,pages,pay_status,created_at
          FROM qr_jobs WHERE status='pending' ORDER BY created_at ASC LIMIT 20`;
        jobs = jobs.map(j => ({ ...j, print_allowed: ['na','paid'].includes(j.pay_status || 'na') }));
        return send(200, { ok: true, jobs });
      }
      const id = parseInt(body.id, 10);
      if (action === 'agent_download') {
        if (LOCAL) {
          const s = localLoad(); const j = s.jobs.find(x => x.id === id && x.status === 'pending');
          if (!j || !j.data) return send(404, { ok: false, error: 'Document nahi mila.' });
          if (!['na','paid'].includes(j.pay_status || 'na')) return send(403, { ok: false, error: 'Payment verification baaki hai, print ruka hai.' });
          j.status = 'printing'; j.claimed_at = new Date().toISOString(); localSave(s);
          return send(200, { ok: true, job: { id:j.id, token:j.token, copies:j.copies, color:j.color, page_size:j.page_size, file_name:j.file_name, mime:j.mime }, data_base64: j.data });
        }
        const rows = await sql`UPDATE qr_jobs SET status='printing',claimed_at=now()
          WHERE id=${id} AND status='pending' AND COALESCE(pay_status,'na') IN ('na','paid')
          RETURNING id,token,copies,color,page_size,file_name,mime,file_data`;
        if (!rows.length || !rows[0].file_data) return send(404, { ok: false, error: 'Document nahi mila ya payment verification baaki hai.' });
        const r = rows[0];
        return send(200, { ok: true, job: { id:r.id, token:r.token, copies:r.copies, color:r.color, page_size:r.page_size, file_name:r.file_name, mime:r.mime },
          data_base64: Buffer.from(r.file_data).toString('base64') });
      }
      if (action === 'agent_done' || action === 'agent_fail') {
        const err = clean(body.error, 300);
        if (LOCAL) {
          const s = localLoad(); const j = s.jobs.find(x => x.id === id);
          if (j) { if (action === 'agent_done') { j.status='done'; j.data=null; j.done_at=new Date().toISOString(); }
            else { j.status='pending'; j.agent_error=err; } j.claimed_at=null; localSave(s); }
        } else if (action === 'agent_done') {
          await sql`UPDATE qr_jobs SET status='done',file_data=NULL,done_at=now(),claimed_at=NULL,agent_error=NULL WHERE id=${id} AND status='printing'`;
        } else {
          await sql`UPDATE qr_jobs SET status='pending',claimed_at=NULL,agent_error=${err} WHERE id=${id} AND status='printing'`;
        }
        return send(200, { ok: true });
      }
      return send(400, { ok: false, error: 'Unknown agent action' });
    }

    if (action === 'upload') {
      const st=await dashSettings(sql);
      const source=body.source==='walkin'?'walkin':'customer';
      if(source==='walkin' && !verifyToken(body.token)) return send(401,{ok:false,error:'Login karein.'});
      if(source==='customer' && st.queue_paused) return send(400,{ok:false,error:'Print queue abhi band hai. Dukaan par sampark karein: '+SHOP.phone});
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
      const pages = mime === 'application/pdf'
        ? Math.min(500, Math.max(1, parseInt(body.pages, 10) || 1)) : 1;
      const pay = source === 'customer' ? payInfo(st, copies, color, pages) : { required:false, amount_paise:0 };
      const payStatus = pay.required ? 'unpaid' : 'na';
      if (LOCAL) {
        const s = localLoad();
        s.jobs.push({ id: (s.jobs.reduce((m,j)=>Math.max(m,j.id),0)+1), token, name, mobile, copies, color, page_size: pageSize, file_name: fileName, mime, data: buf.toString('base64'), status: (source==='customer'&&st.permission_mode)?'waiting':'pending', source, file_size: buf.length, pages, amount_paise: pay.amount_paise, pay_status: payStatus, utr: null, created_at: new Date().toISOString() });
        localSave(s);
      } else {
        const status=(source==='customer'&&st.permission_mode)?'waiting':'pending';
        await sql`INSERT INTO qr_jobs(token,name,mobile,copies,color,page_size,file_name,mime,file_data,status,source,file_size,pages,amount_paise,pay_status)
          VALUES(${token},${name},${mobile},${copies},${color},${pageSize},${fileName},${mime},${buf},${status},${source},${buf.length},${pages},${pay.amount_paise},${payStatus})`;
      }
      return send(200, { ok: true, token, message: 'Document dukaan ki print queue me aa gaya hai.',
        payment: pay.required ? { ...pay, pay_status: payStatus } : { required:false } });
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

    if (action === 'list' || action === 'dashboard') {
      let jobs;
      if (LOCAL) jobs = localLoad().jobs.map(({ data, ...rest }) => rest).reverse();
      else jobs = await sql`SELECT id,token,name,mobile,copies,color,page_size,file_name,mime,status,source,file_size,pages,amount_paise,pay_status,utr,agent_error,created_at,done_at
        FROM qr_jobs ORDER BY created_at DESC LIMIT 500`;
      const today=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});
      const dayOf=j=>new Date(j.created_at).toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});
      const stats={ walkin: jobs.filter(j=>j.source==='walkin'&&dayOf(j)===today).length,
        pending: jobs.filter(j=>['pending','waiting','printing'].includes(j.status)).length,
        printed: jobs.filter(j=>j.status==='done'&&dayOf(j)===today).length,
        rejected: jobs.filter(j=>['rejected','expired','failed'].includes(j.status)&&dayOf(j)===today).length };
      return send(200, { ok: true, jobs, stats, settings: await dashSettings(sql) });
    }
    if (action === 'summary') {
      let jobs;
      if (LOCAL) jobs = localLoad().jobs;
      else jobs = await sql`SELECT copies,color,status,source,amount_paise,pay_status,created_at FROM qr_jobs ORDER BY created_at`;
      const days=[];
      for(let i=4;i>=0;i--){
        const d=new Date(Date.now()-i*864e5).toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});
        const js=jobs.filter(j=>new Date(j.created_at).toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'})===d);
        days.push({ date:d, jobs:js.length, printed:js.filter(j=>j.status==='done').length,
          pending:js.filter(j=>j.status==='pending'||j.status==='waiting').length,
          rejected:js.filter(j=>['rejected','expired','failed'].includes(j.status)).length,
          bw:js.filter(j=>j.color!=='color').length, color:js.filter(j=>j.color==='color').length,
          copies:js.reduce((a,j)=>a+(j.copies||1),0), walkin:js.filter(j=>j.source==='walkin').length,
          paid_amount:js.filter(j=>j.pay_status==='paid').reduce((a,j)=>a+(j.amount_paise||0),0)/100 });
      }
      const total=days.reduce((a,d)=>({jobs:a.jobs+d.jobs,printed:a.printed+d.printed,pending:a.pending+d.pending,rejected:a.rejected+d.rejected,bw:a.bw+d.bw,color:a.color+d.color,copies:a.copies+d.copies,walkin:a.walkin+d.walkin,paid_amount:a.paid_amount+d.paid_amount}),{jobs:0,printed:0,pending:0,rejected:0,bw:0,color:0,copies:0,walkin:0,paid_amount:0});
      return send(200,{ok:true,days,total});
    }
    if (action === 'settings') {
      if('auto_print' in body) await setSetting(sql,'auto_print',body.auto_print?'1':'0');
      if('permission_mode' in body) await setSetting(sql,'permission_mode',body.permission_mode?'1':'0');
      if('queue_paused' in body) await setSetting(sql,'queue_paused',body.queue_paused?'1':'0');
      if('auto_delete_hours' in body) await setSetting(sql,'auto_delete_hours',String(Math.min(120,Math.max(1,parseInt(body.auto_delete_hours,10)||24))));
      if('upi_id' in body){
        const upi=clean(body.upi_id,80);
        if(upi && !/^[A-Za-z0-9.\-_]{2,}@[A-Za-z][A-Za-z0-9.\-]{1,}$/.test(upi))
          return send(400,{ok:false,error:'UPI ID sahi nahi lag rahi (jaise naam@okhdfcbank). Khaali chhodne par payment band ho jayega.'});
        await setSetting(sql,'upi_id',upi);
      }
      if('upi_name' in body) await setSetting(sql,'upi_name',clean(body.upi_name,80)||SHOP.name);
      if('rate_bw' in body) await setSetting(sql,'rate_bw',String(Math.max(0,Math.min(1000,parseFloat(body.rate_bw)||0))));
      if('rate_color' in body) await setSetting(sql,'rate_color',String(Math.max(0,Math.min(1000,parseFloat(body.rate_color)||0))));
      await cleanup(sql);
      return send(200,{ok:true,settings:await dashSettings(sql)});
    }
    if (action === 'verify_payment') {
      const id=parseInt(body.id,10);
      if (LOCAL){const s=localLoad();const j=s.jobs.find(x=>x.id===id);
        if(!j||!['unpaid','utr_submitted'].includes(j.pay_status)) return send(400,{ok:false,error:'Is job ka payment verify nahi ho sakta.'});
        j.pay_status='paid';j.paid_at=new Date().toISOString();localSave(s);}
      else{
        const rows=await sql`UPDATE qr_jobs SET pay_status='paid',paid_at=now() WHERE id=${id} AND pay_status IN ('unpaid','utr_submitted') RETURNING id`;
        if(!rows.length) return send(400,{ok:false,error:'Is job ka payment verify nahi ho sakta.'});
      }
      return send(200,{ok:true,pay_status:'paid'});
    }
    if (action === 'reject_payment') {
      const id=parseInt(body.id,10);
      if (LOCAL){const s=localLoad();const j=s.jobs.find(x=>x.id===id);if(j&&j.pay_status==='utr_submitted'){j.pay_status='unpaid';j.utr=null;localSave(s);}}
      else await sql`UPDATE qr_jobs SET pay_status='unpaid',utr=NULL WHERE id=${id} AND pay_status='utr_submitted'`;
      return send(200,{ok:true,pay_status:'unpaid'});
    }
    if (action === 'agent_key_create') {
      const key='agent_'+crypto.randomBytes(24).toString('hex');
      await setSetting(sql,'agent_key_hash',crypto.createHash('sha256').update(key).digest('hex'));
      await setSetting(sql,'agent_key_hint','****'+key.slice(-4));
      return send(200,{ok:true,agent_key:key,message:'Ye key sirf abhi dikh rahi hai. Print Agent me daalein, kisi ko na bhejein. Nayi key banane par purani band ho jayegi.'});
    }
    if (action === 'agent_key_revoke') {
      await setSetting(sql,'agent_key_hash',''); await setSetting(sql,'agent_key_hint','');
      return send(200,{ok:true});
    }
    if (action === 'clear_completed') {
      if (LOCAL){const s=localLoad();s.jobs=s.jobs.filter(j=>['pending','waiting','printing'].includes(j.status));localSave(s);}
      else await sql`DELETE FROM qr_jobs WHERE status NOT IN ('pending','waiting','printing')`;
      return send(200,{ok:true});
    }
    if (action === 'approve' || action === 'reject') {
      const id=parseInt(body.id,10);
      if (LOCAL){const s=localLoad();const j=s.jobs.find(x=>x.id===id);if(j){j.status=action==='approve'?'pending':'rejected';if(action==='reject')j.data=null;localSave(s);}}
      else if(action==='approve') await sql`UPDATE qr_jobs SET status='pending' WHERE id=${id} AND status='waiting'`;
      else await sql`UPDATE qr_jobs SET status='rejected',file_data=NULL WHERE id=${id}`;
      return send(200,{ok:true});
    }
    if (action === 'download') {
      const id = parseInt(body.id, 10);
      if (LOCAL) {
        const j = localLoad().jobs.find(x => x.id === id && (['pending','waiting','printing'].includes(x.status)));
        if (!j || !j.data) return send(404, { ok: false, error: 'Document nahi mila (shayad delete ho gaya).' });
        return send(200, { ok: true, file_name: j.file_name, mime: j.mime, data_base64: j.data });
      }
      const rows = await sql`SELECT file_name,mime,file_data FROM qr_jobs WHERE id=${id} AND status IN ('pending','waiting','printing')`;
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
