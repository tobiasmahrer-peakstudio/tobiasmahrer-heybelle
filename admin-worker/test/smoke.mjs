// Negative-path smoke test for the worker. Run against `wrangler dev` using the
// local .dev.vars (Turnstile dummy keys, DAILY_MAIL_CAP=2, mock Resend on :8799).
//   cd admin-worker && npx wrangler dev --port 8787   (other terminal)
//   node test/smoke.mjs
// Extra runs against a second instance (port 8788) with other secrets:
//   MODE=reject    wrangler dev --port 8788 --var TURNSTILE_SECRET_KEY:2x0000000000000000000000000000000AA
//   MODE=nosecrets wrangler dev --port 8788 --var TURNSTILE_SECRET_KEY: --var ADMIN_PASSWORD: --var RESEND_API_KEY:
//   MODE=noresend  wrangler dev --port 8788 --var RESEND_API_KEY:
import http from 'node:http';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const ORIGIN = 'http://localhost:4173';
const GOOD_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const mails = [];
http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => { mails.push(JSON.parse(b)); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"mock"}'); });
}).listen(8799);

let ipCounter = 10;
const nextIp = () => `203.0.113.${ipCounter++}`;
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + extra}`); };

async function call(path, { method = 'POST', origin = ORIGIN, ip = nextIp(), type = 'application/json', body, headers = {} } = {}) {
  const h = { 'CF-Connecting-IP': ip, ...headers };
  if (origin) h.Origin = origin;
  if (type) h['Content-Type'] = type;
  const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  let json = null; try { json = await res.clone().json(); } catch {}
  return { status: res.status, headers: res.headers, json };
}

const form = (over = {}) => ({ name: 'Anna Muster', email: 'anna@example.ch', phone: '+41 76 530 30 18', service: 'Gesichtsbehandlung', message: 'Hallo, ich möchte einen Termin.', turnstileToken: GOOD_TOKEN, ...over });
const status = async (name, expected, path, opts) => { const r = await call(path, opts); check(name, r.status === expected, `got ${r.status}`); return r; };

const MODE = process.env.MODE;
if (MODE) {
  const mailsBefore = mails.length;
  const r = await call('/api/contact', { body: form() });
  if (MODE === 'reject') {
    check('Turnstile says no -> 400, no mail', r.status === 400 && mails.length === mailsBefore, `got ${r.status}`);
  } else if (MODE === 'nosecrets') {
    check('Turnstile secret missing -> 503 (fail closed), no mail', r.status === 503 && mails.length === mailsBefore, `got ${r.status}`);
    await status('admin password missing: empty login -> 503, never 200', 503, '/api/login', { body: { password: '' } });
    await status('admin password missing: PUT with empty bearer -> 401', 401, '/api/content', { method: 'PUT', headers: { Authorization: 'Bearer ' }, body: {} });
  } else if (MODE === 'noresend') {
    check('Resend key missing -> 503, no mail', r.status === 503 && mails.length === mailsBefore, `got ${r.status}`);
  }
  console.log(`\n${results.filter(Boolean).length}/${results.length} passed (${MODE})`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

// --- Contact: protocol / origin / size
await status('contact: no Origin -> 403', 403, '/api/contact', { origin: null, body: form() });
await status('contact: foreign Origin -> 403', 403, '/api/contact', { origin: 'https://evil.example', body: form() });
await status('contact: preview Origin may not post -> 403', 403, '/api/contact', { origin: 'https://abc.tobiasmahrer-heybelle.pages.dev', body: form() });
await status('contact: text/plain -> 415', 415, '/api/contact', { type: 'text/plain', body: JSON.stringify(form()) });
await status('contact: 9 KB body -> 413', 413, '/api/contact', { body: form({ message: 'x'.repeat(9000) }) });
await status('contact: invalid JSON -> 400', 400, '/api/contact', { body: '{nope' });
await status('contact: GET -> 405', 405, '/api/contact', { method: 'GET', type: null });

// --- Contact: validation
await status('contact: missing Turnstile token -> 400', 400, '/api/contact', { body: form({ turnstileToken: undefined }) });
await status('contact: email with header injection -> 400', 400, '/api/contact', { body: form({ email: 'a@b.ch\r\nBcc: victim@example.com' }) });
await status('contact: service outside allowlist -> 400', 400, '/api/contact', { body: form({ service: 'X\r\nBcc: victim@example.com' }) });
await status('contact: message too long -> 400', 400, '/api/contact', { body: form({ message: 'x'.repeat(2001) }) });
await status('contact: wrong field type -> 400', 400, '/api/contact', { body: form({ name: { a: 1 } }) });

// --- Contact: honeypot, happy path, daily cap
const before = mails.length;
const bot = await call('/api/contact', { body: form({ website: 'http://spam.example' }) });
check('contact: honeypot -> fake 200, no mail', bot.status === 200 && mails.length === before, `status ${bot.status}, mails ${mails.length - before}`);

const ok1 = await call('/api/contact', { body: form({ name: 'Anna\r\nBcc: x@y.z' }) });
check('contact: valid request -> 200', ok1.status === 200, `got ${ok1.status} ${JSON.stringify(ok1.json)}`);
const m = mails[mails.length - 1] || {};
check('mail: fixed recipient and sender', m.to === 'info@heybelle.ch' && /kontaktformular@heybelle\.ch/.test(m.from || ''), JSON.stringify(m));
check('mail: reply_to = visitor email, subject from allowlist', m.reply_to === 'anna@example.ch' && m.subject === 'Terminanfrage: Gesichtsbehandlung', JSON.stringify(m));
check('mail: line breaks stripped from name', /Name: Anna Bcc: x@y\.z\n/.test(m.text || ''), m.text);
check('contact: mail API got Authorization-less body only (no secrets in payload)', !JSON.stringify(m).includes('re_local_dummy'));
await call('/api/contact', { body: form() });
const capped = await call('/api/contact', { body: form() });
check('contact: daily cap reached -> 429', capped.status === 429, `got ${capped.status}`);

// --- Contact: per-IP burst limit (3 / 60 s)
const burstIp = nextIp();
const codes = [];
for (let i = 0; i < 5; i++) codes.push((await call('/api/contact', { ip: burstIp, body: '{nope' })).status);
check('contact: 4th request/min from one IP -> 429', codes.slice(0, 3).every((c) => c === 400) && codes[3] === 429 && codes[4] === 429, codes.join(','));

// --- Login
await status('login: foreign Origin -> 403', 403, '/api/login', { origin: 'https://evil.example', body: { password: 'test-admin-password' } });
await status('login: wrong password -> 401', 401, '/api/login', { body: { password: 'nope' } });
await status('login: right password -> 200', 200, '/api/login', { body: { password: 'test-admin-password' } });
await status('login: empty password -> 401', 401, '/api/login', { body: { password: '' } });
const loginIp = nextIp();
const lc = [];
for (let i = 0; i < 7; i++) lc.push((await call('/api/login', { ip: loginIp, body: { password: 'guess' + i } })).status);
check('login: brute force is throttled (6th attempt/min -> 429)', lc.slice(0, 5).every((c) => c === 401) && lc[5] === 429, lc.join(','));

// --- Content read / write
const get = await call('/api/content', { method: 'GET', type: null });
check('content GET: allowed Origin gets exact CORS origin, never *', get.status === 200 && get.headers.get('access-control-allow-origin') === ORIGIN, get.headers.get('access-control-allow-origin'));
const foreign = await call('/api/content', { method: 'GET', type: null, origin: 'https://evil.example' });
check('content GET: foreign Origin gets no CORS header', foreign.status === 200 && !foreign.headers.get('access-control-allow-origin'));
const pre = await call('/api/content', { method: 'OPTIONS', type: null, origin: 'https://evil.example', headers: { 'Access-Control-Request-Method': 'PUT' } });
check('content: preflight from foreign Origin -> 403', pre.status === 403, `got ${pre.status}`);
check('responses carry nosniff + CSP none', get.headers.get('x-content-type-options') === 'nosniff' && /default-src 'none'/.test(get.headers.get('content-security-policy') || ''));

const valid = get.json;
await status('content PUT: no auth -> 401', 401, '/api/content', { method: 'PUT', body: valid });
await status('content PUT: wrong password -> 401', 401, '/api/content', { method: 'PUT', headers: { Authorization: 'Bearer wrong' }, body: valid });
const auth = { Authorization: 'Bearer test-admin-password' };
await status('content PUT: no Origin -> 403', 403, '/api/content', { method: 'PUT', origin: null, headers: auth, body: valid });
await status('content PUT: broken shape -> 400', 400, '/api/content', { method: 'PUT', headers: auth, body: { hours: {}, categories: 'x' } });
const evil = structuredClone(valid); evil.categories[0].treatments[0].id = '"><img src=x onerror=alert(1)>';
await status('content PUT: unsafe id -> 400', 400, '/api/content', { method: 'PUT', headers: auth, body: evil });
const huge = structuredClone(valid); huge.categories[0].treatments[0].desc = 'x'.repeat(300000);
await status('content PUT: 300 KB -> 413', 413, '/api/content', { method: 'PUT', headers: auth, body: huge });
const edited = structuredClone(valid); edited.categories[0].treatments[0].price = 123; edited.categories[0].treatments[0].injected = '<b>x</b>';
await status('content PUT: valid -> 200', 200, '/api/content', { method: 'PUT', headers: auth, body: edited });
await status('content: fresh read without auth -> 401', 401, '/api/content?fresh=1', { method: 'GET', type: null });
const fresh = await call('/api/content?fresh=1', { method: 'GET', type: null, headers: auth });
const t0 = fresh.json && fresh.json.categories[0].treatments[0];
check('content: fresh read shows new price, unknown fields dropped', t0 && t0.price === 123 && !('injected' in t0), JSON.stringify(t0));
await status('content: DELETE -> 405', 405, '/api/content', { method: 'DELETE', type: null });
await status('unknown path -> 404', 404, '/api/admin', { method: 'GET', type: null });

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
