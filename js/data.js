// ---------- Shared content model (services, prices, opening hours) ----------
// Used by both the public site (main.js) and the admin backoffice (admin.js).
//
// Source of truth: the heybelle-admin Cloudflare Worker (Workers KV storage).
// The public site reads it on every load; the admin editor reads it, lets you
// change it, and writes straight back to it — no separate "publish" step and
// nothing tied to any one browser or device.

const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const API_BASE = IS_LOCAL ? 'http://localhost:8787' : 'https://api.heybelle.ch';
// Public identifier; the matching secret lives only in the Worker. The local value is Cloudflare's always-pass test key.
const TURNSTILE_SITEKEY = IS_LOCAL ? '1x00000000000000000000AA' : 'TURNSTILE_SITEKEY_PLACEHOLDER';
const ADMIN_SESSION_KEY = 'heybelle_admin_pw';
const CONTENT_CACHE_KEY = 'heybelle_content_cache';

// Public visitors: last good copy is kept as a fallback if the API is briefly unreachable.
// Admin ({ fresh: true }): always the real server state, errors are thrown so nothing stale gets edited.
async function fetchPublishedContent({ fresh = false } = {}) {
  try {
    const res = await fetch(`${API_BASE}/api/content${fresh ? '?fresh=1' : ''}`, fresh ? { cache: 'no-store', headers: authHeaders() } : {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !data.categories || !data.hours) throw new Error('invalid shape');
    if (!fresh) {
      try { localStorage.setItem(CONTENT_CACHE_KEY, JSON.stringify(data)); } catch {}
    }
    return data;
  } catch (err) {
    if (fresh) throw err;
    console.error('Konnte Inhalte nicht laden:', err);
    try {
      const cached = JSON.parse(localStorage.getItem(CONTENT_CACHE_KEY));
      if (cached && cached.categories && cached.hours) return cached;
    } catch {}
    return { hours: {}, categories: [] };
  }
}

async function loadContent(options) {
  return fetchPublishedContent(options);
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

// ---------- Admin auth + save (server-verified, shared across every device) ----------
function getAdminPassword() {
  return sessionStorage.getItem(ADMIN_SESSION_KEY) || '';
}

function setAdminPassword(password) {
  if (password) sessionStorage.setItem(ADMIN_SESSION_KEY, password);
  else sessionStorage.removeItem(ADMIN_SESSION_KEY);
}

function authHeaders() {
  return { Authorization: `Bearer ${getAdminPassword()}` };
}

async function checkAdminLogin(password) {
  const res = await fetch(`${API_BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  return res.status;
}

async function saveContentRemote(content) {
  const res = await fetch(`${API_BASE}/api/content`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(content),
  });
  if (!res.ok) {
    if (res.status === 401) throw new Error('Nicht angemeldet oder Sitzung abgelaufen.');
    if (res.status === 429) throw new Error('Zu viele Anfragen. Bitte kurz warten und nochmals speichern.');
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Speichern fehlgeschlagen (HTTP ${res.status}).`);
  }
  return res.json();
}
