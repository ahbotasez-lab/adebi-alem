// «Әдеби әлем» — сайттың сервер бөлігі
// Кіру (оқушы/ұстаз), нәтижелер, ұсыныстар және ЖИ көмекшісі.
// Netlify баптауларындағы айнымалылар:
//   TEACHER_PASSWORD  — ұстаздың құпиясөзі (міндетті)
//   TEACHER_LOGIN     — ұстаздың логині (әдепкі: ustaz)
//   ANTHROPIC_API_KEY — ЖИ кілті (автормен сұхбат пен эссе сарапшысы үшін)
//   REGISTRATION      — off деп жазсаңыз, оқушылардың өздігінен тіркелуі жабылады
//   SESSION_SECRET    — қалауыңызша кез келген ұзын сөз (міндетті емес)
import { scryptSync, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';

const env = (k) => (globalThis.Netlify?.env?.get?.(k)) ?? process.env[k];
const CHAT_MODEL = () => env('CHAT_MODEL') || 'claude-haiku-5-5';
const ESSAY_MODEL = () => env('ESSAY_MODEL') || 'claude-sonnet-5-5';
// ЖИ әдепкіде өшірулі (Netlify кредитін үнемдеу үшін). Қосу үшін Netlify-де AI_ENABLED = 1 кілтін қосыңыз.
const aiOn = () => env('AI_ENABLED') === '1';
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const cut = (s, n) => String(s ?? '').slice(0, n);

let _store;
async function store() {
  if (_store) return _store;
  if (globalThis.__TEST_STORE__) return (_store = globalThis.__TEST_STORE__);
  const { getStore } = await import('@netlify/blobs');
  return (_store = getStore({ name: 'adebi-alem', consistency: 'strong' }));
}
const getJ = async (k) => (await store()).get(k, { type: 'json' });
const setJ = async (k, v) => (await store()).setJSON(k, v);
const del = async (k) => (await store()).delete(k);
async function listJ(prefix) {
  const s = await store(); const { blobs } = await s.list({ prefix });
  const out = []; for (const b of blobs) { const v = await s.get(b.key, { type: 'json' }); if (v) out.push({ key: b.key, ...v }); }
  return out;
}

// ---- құпиясөз бен токен ----
const secret = () => env('SESSION_SECRET') || ('adebi:' + (env('TEACHER_PASSWORD') || ''));
const b64u = (b) => Buffer.from(b).toString('base64url');
const hashPw = (pw, salt) => scryptSync(String(pw), salt, 32).toString('hex');
const sameStr = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
function sign(p) { const body = b64u(JSON.stringify({ ...p, e: Date.now() + 30 * 864e5 })); return body + '.' + createHmac('sha256', secret()).update(body).digest('base64url'); }
function verify(tok) {
  if (!tok || !tok.includes('.')) return null;
  const [body, sig] = tok.split('.'); const good = createHmac('sha256', secret()).update(body).digest('base64url');
  if (!sameStr(sig, good)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.e > Date.now() ? p : null; } catch { return null; }
}
const TR = { а:'a',ә:'a',б:'b',в:'v',г:'g',ғ:'g',д:'d',е:'e',ё:'yo',ж:'zh',з:'z',и:'i',й:'i',к:'k',қ:'q',л:'l',м:'m',н:'n',ң:'n',о:'o',ө:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ұ:'u',ү:'u',ф:'f',х:'h',һ:'h',ц:'ts',ч:'ch',ш:'sh',щ:'sh',ъ:'',ы:'y',і:'i',ь:'',э:'e',ю:'yu',я:'ya' };
const translit = (s) => [...String(s).toLowerCase()].map(c => TR[c] ?? (/[a-z0-9]/.test(c) ? c : '')).join('');
const PWCH = 'abcdefghjkmnpqrstuvwxyz23456789';
const genPw = () => [...randomBytes(6)].map(x => PWCH[x % PWCH.length]).join('');
const cleanLogin = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 30);

async function makeStudent({ name, cls, login, password }) {
  name = cut(name, 60).trim(); cls = cut(cls, 20).trim();
  if (!name) throw new Error('name');
  let base = cleanLogin(login) || (translit(name.split(/\s+/)[0]) || 'oqushy').slice(0, 14);
  let lg = login ? base : base + Math.floor(10 + Math.random() * 90);
  for (let i = 0; await getJ('users/' + lg); i++) { if (login) throw new Error('taken'); lg = base + Math.floor(100 + Math.random() * 900); if (i > 20) throw new Error('taken'); }
  const pw = cut(password, 40) || genPw(), salt = randomBytes(12).toString('hex');
  await setJ('users/' + lg, { login: lg, name, cls, salt, hash: hashPw(pw, salt), created: Date.now() });
  return { login: lg, password: pw, name, cls };
}

// ---- ЖИ ----
async function ask(b) {
  const key = aiOn() && env('ANTHROPIC_API_KEY'); if (!key) return json({ error: 'no_key' }, 503);
  let payload;
  if (b.kind === 'chat') {
    const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-9).filter(m => m && (m.role === 'user' || m.role === 'assistant') && m.content).map(m => ({ role: m.role, content: cut(m.content, 1500) }));
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return json({ error: 'bad_messages' }, 400);
    payload = { model: CHAT_MODEL(), max_tokens: 700, system: cut(b.system, 12000), messages: msgs };
  } else if (b.kind === 'essay') {
    const imgs = (Array.isArray(b.images) ? b.images : []).slice(0, 3).filter(s => typeof s === 'string' && s.length < 4_000_000);
    const content = imgs.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }));
    content.push({ type: 'text', text: cut(b.prompt, 16000) });
    payload = { model: ESSAY_MODEL(), max_tokens: 2500, messages: [{ role: 'user', content }] };
  } else return json({ error: 'bad_kind' }, 400);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: r.status === 429 ? 'rate_limited' : 'upstream', detail: d?.error?.message || '' }, 502);
    const text = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    return text ? json({ text }) : json({ error: 'empty' }, 502);
  } catch { return json({ error: 'network' }, 502); }
}

export default async (req) => {
  const url = new URL(req.url), path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, ''), m = req.method;
  let b = {}; if (m === 'POST') { try { b = await req.json(); } catch { b = {}; } }
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const me = verify(tok);
  const teacherOn = !!env('TEACHER_PASSWORD');
  try {
    if (path === 'status') return json({ ok: true, ai: !!(aiOn() && env('ANTHROPIC_API_KEY')), teacher: teacherOn });

    if (path === 'login' && m === 'POST') {
      const login = cleanLogin(b.login), pw = String(b.password || '');
      if (b.role === 'teacher') {
        if (!teacherOn) return json({ error: 'no_teacher' }, 503);
        if (sameStr(login, env('TEACHER_LOGIN') || 'ustaz') && sameStr(pw, env('TEACHER_PASSWORD'))) {
          const u = { r: 'teacher', l: login, n: 'Ұстаз' }; return json({ token: sign(u), role: 'teacher', login, name: 'Ұстаз' });
        }
        return json({ error: 'wrong' }, 401);
      }
      const sl = cleanLogin(translit(b.login)); const u = sl && await getJ('users/' + sl);
      if (!u || !sameStr(hashPw(pw, u.salt), u.hash)) return json({ error: 'wrong' }, 401);
      return json({ token: sign({ r: 'student', l: u.login, n: u.name, c: u.cls }), role: 'student', login: u.login, name: u.name, cls: u.cls });
    }

    if (path === 'register' && m === 'POST') {
      if ((env('REGISTRATION') || '').toLowerCase() === 'off') return json({ error: 'reg_off' }, 403);
      const name = cut(b.name, 60).trim(), cls = cut(b.cls, 20).trim(), login = cleanLogin(translit(b.login)), pw = String(b.password || '');
      if (name.split(/\s+/).length < 2) return json({ error: 'name' }, 400);
      if (login.length < 3) return json({ error: 'login_short' }, 400);
      if (pw.length < 4) return json({ error: 'pw_short' }, 400);
      if (login === cleanLogin(env('TEACHER_LOGIN') || 'ustaz')) return json({ error: 'taken' }, 409);
      let u; try { u = await makeStudent({ name, cls, login, password: pw }); } catch (e) { return json({ error: e.message === 'taken' ? 'taken' : 'bad' }, e.message === 'taken' ? 409 : 400); }
      return json({ token: sign({ r: 'student', l: u.login, n: u.name, c: u.cls }), role: 'student', login: u.login, name: u.name, cls: u.cls });
    }

    if (path === 'me') { if (!me) return json({ error: 'login' }, 401); return json({ role: me.r, login: me.l, name: me.n, cls: me.c || '' }); }

    if (path === 'ask' && m === 'POST') { if (!me) return json({ error: 'login' }, 401); return await ask(b); }

    if (path === 'suggest' && m === 'POST') {
      const text = cut(b.text, 1000).trim(); if (!text) return json({ error: 'empty' }, 400);
      const id = Date.now() + '-' + randomBytes(3).toString('hex');
      await setJ('suggestions/' + id, { id, text, name: me ? me.n : cut(b.name, 60) || 'Қонақ', login: me?.l || '', cls: me?.c || '', at: Date.now() });
      return json({ ok: true });
    }

    if (path === 'progress' && m === 'POST') {
      if (!me || me.r !== 'student') return json({ error: 'login' }, 401);
      const r = { login: me.l, name: me.n, cls: me.c || '', coins: +b.coins || 0, quiz: b.quiz && typeof b.quiz === 'object' ? b.quiz : {}, game: b.game && typeof b.game === 'object' ? b.game : {}, essays: Array.isArray(b.essays) ? b.essays.slice(-10) : [], updated: Date.now() };
      const old = await getJ('results/' + me.l);
      if (old) { r.coins = Math.max(r.coins, +old.coins || 0); for (const k in old.quiz || {}) { const o = old.quiz[k], n = r.quiz[k]; if (!n || (o && (o.best || 0) > (n.best || 0))) r.quiz[k] = o; } for (const k in old.game || {}) r.game[k] = Math.max(+old.game[k] || 0, +r.game[k] || 0); if (!r.essays.length) r.essays = old.essays || []; }
      if (JSON.stringify(JSON.stringify(r)).length > 60000) return json({ error: 'big' }, 400);
      await setJ('results/' + me.l, r); return json({ ok: true });
    }
    if (path === 'progress' && m === 'GET') { if (!me || me.r !== 'student') return json({ error: 'login' }, 401); return json((await getJ('results/' + me.l)) || {}); }

    // ---- ұстаз ----
    if (path.startsWith('t/')) {
      if (!me || me.r !== 'teacher') return json({ error: 'login' }, 401);
      const sub = path.slice(2);
      if (sub === 'students' && m === 'GET') {
        const users = await listJ('users/'), res = await listJ('results/'); const R = Object.fromEntries(res.map(r => [r.login, r]));
        return json({ students: users.map(u => ({ login: u.login, name: u.name, cls: u.cls, created: u.created, result: R[u.login] || null })).sort((a, b) => (a.cls || '').localeCompare(b.cls || '') || a.name.localeCompare(b.name)) });
      }
      if (sub === 'students' && m === 'POST') {
        const lines = Array.isArray(b.list) ? b.list.slice(0, 200) : [b]; const out = [];
        for (const it of lines) { try { out.push(await makeStudent(it)); } catch (e) { out.push({ name: it?.name || '', error: e.message }); } }
        return json({ created: out });
      }
      if (sub === 'reset' && m === 'POST') {
        const u = await getJ('users/' + cleanLogin(b.login)); if (!u) return json({ error: 'not_found' }, 404);
        const pw = genPw(); u.salt = randomBytes(12).toString('hex'); u.hash = hashPw(pw, u.salt); await setJ('users/' + u.login, u);
        return json({ login: u.login, password: pw, name: u.name, cls: u.cls });
      }
      if (sub === 'delete' && m === 'POST') { const lg = cleanLogin(b.login); await del('users/' + lg); await del('results/' + lg); return json({ ok: true }); }
      if (sub === 'suggestions' && m === 'GET') { const s = await listJ('suggestions/'); return json({ suggestions: s.sort((a, b) => b.at - a.at) }); }
      if (sub === 'suggestions-delete' && m === 'POST') { await del('suggestions/' + String(b.id || '').replace(/[^0-9a-f-]/g, '')); return json({ ok: true }); }
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'server', detail: String(e && e.message || e) }, 500);
  }
};

export const config = { path: '/api/*' };
