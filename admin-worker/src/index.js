import DEFAULT_CONTENT from './default-content.json';

const CONTACT_TO_EMAIL = 'info@heybelle.ch';
const CONTACT_FROM_EMAIL = 'heybelle Website <kontaktformular@heybelle.ch>';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RESEND_URL = 'https://api.resend.com/emails';

// Must match the <select id="service"> options in index.html.
const SERVICES = [
  'Gesichtsbehandlung', 'Fake Freckles', 'Augenbrauen & Wimpern', 'Japanese Head Spa',
  'Haarentfernung', 'Dental', 'Gutschein', 'Sonstiges',
];

const MAX_BODY = { contact: 8 * 1024, login: 1024, content: 256 * 1024 };
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EMAIL_RE = /^[^\s@<>,;:"'()[\]\\]+@[^\s@<>,;:"'()[\]\\]+\.[A-Za-z]{2,}$/;
const PHONE_RE = /^[0-9+()/.\s-]{5,30}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PREVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.tobiasmahrer-heybelle\.pages\.dev$/;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

const splitList = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

// ---------- Origin / CORS ----------
// "site" origins may read and write. Pages preview deployments may only read public content.
function getOrigin(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return { origin: null, site: false, preview: false };
  const site = splitList(env.ALLOWED_ORIGINS).includes(origin);
  const preview = !site && PREVIEW_ORIGIN_RE.test(origin);
  return { origin, site, preview };
}

function corsHeaders(o, methods) {
  if (!o.site && !o.preview) return {};
  return {
    'Access-Control-Allow-Origin': o.origin,
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function respond(data, status, o, methods, extra = {}) {
  const isString = typeof data === 'string';
  return new Response(isString ? data : JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...corsHeaders(o, methods),
      ...extra,
    },
  });
}

// ---------- Helpers ----------
async function readJson(request, maxBytes) {
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) return { status: 415 };
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { status: 413 };

  const chunks = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel();
        return { status: 413 };
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return { data: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { status: 400 };
  }
}

async function clientKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`heybelle:${ip}`));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function overLimit(limiter, key) {
  if (!limiter) throw new Error('rate limiter binding missing');
  const { success } = await limiter.limit({ key });
  return !success;
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

async function isAuthorized(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const m = /^Bearer (.+)$/.exec(request.headers.get('Authorization') || '');
  return !!m && (await safeEqual(m[1], env.ADMIN_PASSWORD));
}

const singleLine = (s) => s.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim();

// ---------- Content validation (rebuilds the object from known fields only) ----------
const isStr = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
const isPrice = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100000;

function cleanContent(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  if (!d.hours || typeof d.hours !== 'object') return null;

  const hours = {};
  for (const day of ['0', '1', '2', '3', '4', '5', '6']) {
    const h = d.hours[day];
    if (!h || typeof h.closed !== 'boolean') return null;
    const timeOk = (t) => (h.closed ? t === '' || TIME_RE.test(t) : TIME_RE.test(t));
    if (typeof h.open !== 'string' || typeof h.close !== 'string' || !timeOk(h.open) || !timeOk(h.close)) return null;
    hours[day] = { open: h.open, close: h.close, closed: h.closed };
  }

  if (!Array.isArray(d.categories) || d.categories.length < 1 || d.categories.length > 20) return null;
  const categories = [];
  for (const c of d.categories) {
    if (!c || !ID_RE.test(c.id) || !isStr(c.label, 1, 80) || !Array.isArray(c.treatments) || c.treatments.length > 60) return null;
    const treatments = [];
    for (const t of c.treatments) {
      if (!t || !ID_RE.test(t.id) || !isStr(t.name, 1, 120) || !isStr(t.desc, 0, 4000) || !isStr(t.duration, 0, 60)) return null;
      if (!isPrice(t.price) || !(t.salePrice === null || isPrice(t.salePrice)) || typeof t.topSeller !== 'boolean') return null;
      const clean = { id: t.id, name: t.name, desc: t.desc, duration: t.duration, price: t.price, salePrice: t.salePrice, topSeller: t.topSeller };
      if (t.tag != null && t.tag !== '') {
        if (!isStr(t.tag, 1, 40)) return null;
        clean.tag = t.tag;
      }
      treatments.push(clean);
    }
    const cat = { id: c.id, label: c.label, treatments };
    if (c.zones != null) {
      if (!Array.isArray(c.zones) || c.zones.length > 60) return null;
      cat.zones = [];
      for (const z of c.zones) {
        if (!z || !ID_RE.test(z.id) || !isStr(z.name, 1, 80) || !isPrice(z.price)) return null;
        cat.zones.push({ id: z.id, name: z.name, price: z.price });
      }
    }
    categories.push(cat);
  }
  return { hours, categories };
}

// ---------- Handlers ----------
async function handleContentGet(request, env, ctx, o) {
  const methods = 'GET, PUT, OPTIONS';
  if (await overLimit(env.RL_READ, await clientKey(request))) {
    return respond({ error: 'Zu viele Anfragen.' }, 429, o, methods, { 'Retry-After': '30' });
  }

  const fresh = new URL(request.url).searchParams.get('fresh') === '1';
  if (fresh && !(await isAuthorized(request, env))) return respond({ error: 'Unauthorized' }, 401, o, methods);
  const cacheKey = new Request(`${new URL(request.url).origin}/api/content`);
  const cache = caches.default;
  const headers = { 'Cache-Control': 'public, max-age=30' };

  if (!fresh) {
    const hit = await cache.match(cacheKey);
    if (hit) return respond(await hit.text(), 200, o, methods, headers);
  }

  const stored = await env.HEYBELLE_CONTENT.get('content');
  const body = stored || JSON.stringify(DEFAULT_CONTENT);
  if (!fresh) {
    ctx.waitUntil(cache.put(cacheKey, new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } })));
    return respond(body, 200, o, methods, headers);
  }
  return respond(body, 200, o, methods);
}

async function handleContentPut(request, env, ctx, o) {
  const methods = 'GET, PUT, OPTIONS';
  if (!o.site) return respond({ error: 'Forbidden' }, 403, o, methods);
  if (await overLimit(env.RL_WRITE, await clientKey(request))) {
    return respond({ error: 'Zu viele Anfragen.' }, 429, o, methods, { 'Retry-After': '30' });
  }
  if (!(await isAuthorized(request, env))) return respond({ error: 'Unauthorized' }, 401, o, methods);

  const body = await readJson(request, MAX_BODY.content);
  if (body.status) return respond({ error: 'Ungültige Anfrage.' }, body.status, o, methods);
  const clean = cleanContent(body.data);
  if (!clean) return respond({ error: 'Ungültige Inhalte.' }, 400, o, methods);

  // Keep a way back: previous version, plus the first version seen each day (30 days).
  const prev = await env.HEYBELLE_CONTENT.get('content');
  if (prev) {
    await env.HEYBELLE_CONTENT.put('content:prev', prev);
    const snapKey = `content:snap:${new Date().toISOString().slice(0, 10)}`;
    if (!(await env.HEYBELLE_CONTENT.get(snapKey))) {
      await env.HEYBELLE_CONTENT.put(snapKey, prev, { expirationTtl: 30 * 86400 });
    }
  }
  await env.HEYBELLE_CONTENT.put('content', JSON.stringify(clean));
  ctx.waitUntil(caches.default.delete(new Request(`${new URL(request.url).origin}/api/content`)));
  return respond({ ok: true }, 200, o, methods);
}

async function verifyTurnstile(token, ip, env) {
  if (!env.TURNSTILE_SECRET_KEY) return { status: 503 };
  let result;
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { status: 503 };
    result = await res.json();
  } catch {
    return { status: 503 };
  }
  if (!result.success) return { status: 400 };
  if (!splitList(env.TURNSTILE_HOSTNAMES).includes(result.hostname)) return { status: 400 };
  if (result.action && result.action !== 'contact') return { status: 400 };
  return { ok: true };
}

async function takeDailySlot(env) {
  const cap = Number(env.DAILY_MAIL_CAP) || 40;
  const key = `cap:mail:${new Date().toISOString().slice(0, 10)}`;
  const used = Number(await env.HEYBELLE_CONTENT.get(key)) || 0;
  if (used >= cap) return false;
  await env.HEYBELLE_CONTENT.put(key, String(used + 1), { expirationTtl: 2 * 86400 });
  return true;
}

async function handleContact(request, env, ctx, o) {
  const methods = 'POST, OPTIONS';
  if (!o.site) return respond({ error: 'Forbidden' }, 403, o, methods);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (await overLimit(env.RL_CONTACT, await clientKey(request))) {
    return respond({ error: 'Zu viele Anfragen. Bitte warte kurz und versuche es erneut.' }, 429, o, methods, { 'Retry-After': '60' });
  }

  const body = await readJson(request, MAX_BODY.contact);
  if (body.status) return respond({ error: 'Ungültige Anfrage.' }, body.status, o, methods);
  const d = body.data;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return respond({ error: 'Ungültige Anfrage.' }, 400, o, methods);

  // Honeypot: real visitors never see this field. Bots get a fake success.
  if (typeof d.website === 'string' && d.website !== '') return respond({ ok: true }, 200, o, methods);

  const invalid = () => respond({ error: 'Bitte alle Felder korrekt ausfüllen.' }, 400, o, methods);
  if (![d.name, d.email, d.phone, d.service, d.message].every((v) => typeof v === 'string')) return invalid();
  const name = singleLine(d.name);
  const email = d.email.trim();
  const phone = d.phone.trim();
  const message = d.message.replace(/\r\n/g, '\n').trim();
  if (!isStr(name, 1, 100) || !isStr(email, 3, 254) || !EMAIL_RE.test(email)) return invalid();
  if (!PHONE_RE.test(phone) || !SERVICES.includes(d.service) || !isStr(message, 1, 2000)) return invalid();

  if (typeof d.turnstileToken !== 'string' || d.turnstileToken.length < 10 || d.turnstileToken.length > 2048) {
    return respond({ error: 'Bitte schliesse die Sicherheitsprüfung ab.' }, 400, o, methods);
  }
  const human = await verifyTurnstile(d.turnstileToken, ip, env);
  if (human.status === 503) return respond({ error: 'Der Versand ist gerade nicht möglich. Bitte melde dich per WhatsApp oder Telefon.' }, 503, o, methods);
  if (!human.ok) return respond({ error: 'Sicherheitsprüfung fehlgeschlagen. Bitte lade die Seite neu und versuche es nochmals.' }, 400, o, methods);

  if (!env.RESEND_API_KEY) return respond({ error: 'Der Versand ist gerade nicht möglich. Bitte melde dich per WhatsApp oder Telefon.' }, 503, o, methods);
  if (!(await takeDailySlot(env))) {
    return respond({ error: 'Heute sind über das Formular leider keine weiteren Anfragen mehr möglich. Bitte melde dich per WhatsApp oder Telefon.' }, 429, o, methods);
  }

  const text = [
    'Neue Anfrage über das Kontaktformular auf heybelle.ch', '',
    `Name: ${name}`, `E-Mail: ${email}`, `Telefon: ${phone}`, `Interesse: ${d.service}`, '',
    'Nachricht:', message,
  ].join('\n');

  let sent = false;
  try {
    const res = await fetch(env.RESEND_API_URL || RESEND_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: CONTACT_FROM_EMAIL, to: CONTACT_TO_EMAIL, reply_to: email, subject: `Terminanfrage: ${d.service}`, text }),
      signal: AbortSignal.timeout(8000),
    });
    sent = res.ok;
    if (!sent) console.error('resend rejected', res.status);
  } catch (e) {
    console.error('resend failed', e && e.name);
  }
  if (!sent) return respond({ error: 'Der Versand ist fehlgeschlagen. Bitte melde dich per WhatsApp oder Telefon.' }, 502, o, methods);
  return respond({ ok: true }, 200, o, methods);
}

async function handleLogin(request, env, ctx, o) {
  const methods = 'POST, OPTIONS';
  if (!o.site) return respond({ error: 'Forbidden' }, 403, o, methods);
  if (await overLimit(env.RL_LOGIN, await clientKey(request))) {
    return respond({ ok: false, error: 'Zu viele Versuche. Bitte warte eine Minute.' }, 429, o, methods, { 'Retry-After': '60' });
  }
  if (!env.ADMIN_PASSWORD) return respond({ ok: false }, 503, o, methods);

  const body = await readJson(request, MAX_BODY.login);
  if (body.status) return respond({ ok: false }, body.status, o, methods);
  const ok = !!body.data && typeof body.data.password === 'string' && (await safeEqual(body.data.password, env.ADMIN_PASSWORD));
  return respond({ ok }, ok ? 200 : 401, o, methods);
}

const ROUTES = {
  '/api/content': { GET: handleContentGet, PUT: handleContentPut },
  '/api/contact': { POST: handleContact },
  '/api/login': { POST: handleLogin },
};

export default {
  async fetch(request, env, ctx) {
    const o = getOrigin(request, env);
    try {
      const route = ROUTES[new URL(request.url).pathname];
      if (!route) return respond('Not found', 404, {}, '');

      const allowed = Object.keys(route).concat('OPTIONS').join(', ');
      if (request.method === 'OPTIONS') {
        const open = o.site || (o.preview && route.GET && !request.headers.get('Access-Control-Request-Headers')?.toLowerCase().includes('authorization'));
        if (!open) return respond({ error: 'Forbidden' }, 403, {}, '');
        return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...corsHeaders(o, allowed) } });
      }

      const handler = route[request.method];
      if (!handler) return respond({ error: 'Method not allowed' }, 405, o, allowed, { Allow: allowed });
      return await handler(request, env, ctx, o);
    } catch (e) {
      console.error('unhandled', e && e.message);
      return respond({ error: 'Serverfehler.' }, 500, o, '');
    }
  },
};
