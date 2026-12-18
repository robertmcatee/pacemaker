/* ============================================================
   Pacemaker — Cloudflare Worker (free tier)
   The only backend for the Pacemaker dashboard.

   What it does:
   - Exchanges a PACER username/password (+ one-time passcode)
     for a nextGenCSO session token via the official PACER
     Authentication API. The password is used once, in memory,
     and is NEVER stored, logged, or returned.
   - Keeps the token server-side in KV, keyed by a random
     session id handed to the browser as an HttpOnly cookie.
   - Runs PACER Case Locator (PCL) searches with that token and
     logs every billed page to a per-quarter fee log in KV.
   - Holds the watchlist, deadlines, and opinions stream in KV.
   - On a cron schedule, re-checks watched cases while a stored
     token is still valid and flags the ones that changed.

   PACER endpoints and field names follow the official guides:
   - PACER Authentication API User Guide (April 2025)
   - PACER Case Locator (PCL) API User Guide
   Anything about those external schemas that could not be
   verified from the guides is isolated in the ADAPTER section
   below so it can be corrected in exactly one place.
   ============================================================ */

const ALLOWED_ORIGIN = 'https://robertmcatee.net';
const SESSION_COOKIE = 'pm_session';
const SESSION_TTL_SECONDS = 60 * 60 * 8; // token kept at most 8h; PACER may expire it sooner

/* PACER pricing: $0.10/page through 2026-12-31; $0.12/page from 2027-01-01. */
function pageRate(date = new Date()) {
  return date >= new Date('2027-01-01T00:00:00Z') ? 0.12 : 0.10;
}
function waiverCap(date = new Date()) {
  return date >= new Date('2027-01-01T00:00:00Z') ? 40.00 : 30.00;
}
function quarterLabel(date = new Date()) {
  return 'Q' + (Math.floor(date.getUTCMonth() / 3) + 1) + ' ' + date.getUTCFullYear();
}
function quarterKey(date = new Date()) {
  return date.getUTCFullYear() + '-Q' + (Math.floor(date.getUTCMonth() / 3) + 1);
}

/* ============================================================
   ADAPTER — PACER Authentication API + PCL API schema.
   Everything uncertain about the judiciary's wire format lives
   here and nowhere else.

   Auth (per the Authentication API guide):
     POST https://pacer.login.uscourts.gov/services/cso-auth
     JSON body: { loginId, password, otpCode? , redactFlag? }
     200 response JSON contains the token in `nextGenCSO`.
   UNCERTAIN: the exact body field for the one-time passcode is
   documented as an optional OTP field; "otpCode" is the name
   used in the guide's JSON example. If MFA logins fail, check
   this field name first.

   PCL (per the PCL API user guide):
     Base: https://pcl.uscourts.gov/pcl-public-api/rest/
     POST /cases/find    — case search
     POST /parties/find  — party search
     Header: X-NEXT-GEN-CSO: <token>
     JSON criteria body; results paged at 54 per page.
   UNCERTAIN: the precise criteria field names and the exact
   response envelope. pclFind() sends a criteria object built
   by buildCaseCriteria()/buildPartyCriteria() and normalizes
   whatever comes back through normalizePclResults(), which
   tolerates the documented shapes (a top-level array, or an
   object carrying the rows under `content` / `cases` /
   `parties` / `results`). Verify both against the current
   PCL API user guide before first production use.
   ============================================================ */
const PACER_AUTH_URL = 'https://pacer.login.uscourts.gov/services/cso-auth';
const PCL_BASE = 'https://pcl.uscourts.gov/pcl-public-api/rest';
const PCL_PAGE_SIZE = 54;

async function pacerAuthenticate({ username, password, otp }) {
  const body = { loginId: username, password };
  if (otp) body.otpCode = otp;
  const res = await fetch(PACER_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('PACER login rejected (HTTP ' + res.status + ')');
  const data = await res.json().catch(() => ({}));
  const token = data.nextGenCSO || data.token;
  if (!token) throw new Error(data.errorDescription ? ('PACER: ' + data.errorDescription)
                                                     : 'PACER login returned no session token');
  return token;
}

function buildCaseCriteria(query) {
  // Per the PCL API guide (Oct 2026), a case-number search sends
  // caseNumberFull alone, in a format such as o:yy-tp-nnnnn
  // (5:26-cv-01861). Do not add the component fields: caseType is
  // List[String] and caseYear/caseNumber are Strings there, and
  // sending them as a bare string/integers makes PCL reject the
  // whole request with HTTP 400 (seen on the first cron run,
  // 2026-12-18).
  const q = String(query).trim();
  if (/^(?:\d+:)?\d{2,4}[- ]?[a-z]{1,3}[- ]?\d+$/i.test(q) || /^\d{2,4}-\d+$/.test(q)) {
    return { caseNumberFull: q };
  }
  return { caseTitle: q };
}

function buildPartyCriteria(query) {
  const parts = String(query).trim().split(/\s+/);
  const criteria = { lastName: parts[0] };
  if (parts.length > 1) criteria.firstName = parts.slice(1).join(' ');
  // No partyName field exists in the guide's party-search schema;
  // lastName/firstName are the whole name criteria.
  return criteria;
}

function normalizePclResults(data) {
  const rows = Array.isArray(data) ? data
    : (data.content || data.cases || data.parties || data.results || []);
  return rows.map(r => ({
    court: r.courtId || r.court || '',
    caseNumber: r.caseNumberFull || r.caseNumber || '',
    title: r.caseTitle || r.partyName || r.title || '',
    filed: r.dateFiled || r.filedDate || '',
    status: r.dateTerminated ? ('Terminated ' + r.dateTerminated) : (r.caseStatus || 'Open'),
    raw: r,
  }));
}

async function pclFind(token, kind, criteria) {
  const path = kind === 'party' ? '/parties/find' : '/cases/find';
  const res = await fetch(PCL_BASE + path + '?page=0', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-NEXT-GEN-CSO': token,
    },
    body: JSON.stringify(criteria),
  });
  /* PCL rotates tokens: a response may carry a fresh token in this
     header, which then replaces the one we sent. */
  const refreshedToken = res.headers.get('X-NEXT-GEN-CSO') || null;
  if (res.status === 401 || res.status === 403) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    const err = new Error('PACER session expired — sign in again (PCL said: ' + detail + ')');
    err.code = 'SESSION_EXPIRED';
    throw err;
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error('PCL search failed (HTTP ' + res.status + ')' + (detail ? ': ' + detail : ''));
  }
  const data = await res.json().catch(() => ({}));
  const results = normalizePclResults(data);
  /* PCL bills per page of results (54/page), and bills even when
     nothing matches, so a search always costs at least one page. */
  // The guide's envelope carries receipt.billablePages and
  // pageInfo.totalElements; there is no top-level totalElements.
  const billable = data.receipt && parseInt(data.receipt.billablePages, 10);
  const total = data.pageInfo && typeof data.pageInfo.totalElements === 'number'
    ? data.pageInfo.totalElements : results.length;
  const pages = Number.isFinite(billable) && billable > 0
    ? billable : Math.max(1, Math.ceil(total / PCL_PAGE_SIZE));
  return { results, pages, refreshedToken };
}

/* ============================================================
   KV layout (single namespace, binding WATCHLIST):
     session:<id>        -> { token, username, createdAt }   (TTL)
     latestSession       -> session id of the most recent login
     watchlist:<user>    -> [ { court, caseNumber, title, ... } ]
     deadlines:<user>    -> [ { date, label } ]
     filinglog:<user>    -> [ { date, court, caseNumber, title, notes } ]
     footprint:<user>    -> { lastName, firstName, seen: [caseNumber] }
     opinions:<user>     -> [ { date, title, cite, judge, summary, url } ]
     fees:<user>:<YYYY-Qn> -> [ { ts, description, pages, amount } ]
     cronStatus          -> { lastRun, checked, changed, note }
   The un-keyed watchlist/deadlines/opinions/fees keys are the
   single-user first build's data. They belong to LEGACY_OWNER
   alone and migrate only into that account — never into the
   first other account that happens to read them.
   ============================================================ */

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const headers = { 'Vary': 'Origin' };
  if (origin === ALLOWED_ORIGIN) {
    headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
  }
  return headers;
}

function json(request, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(request), ...extraHeaders },
  });
}

function sessionIdFrom(request) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([a-f0-9-]{36})'));
  return m ? m[1] : null;
}

async function getSession(env, request) {
  const id = sessionIdFrom(request);
  if (!id) return null;
  const raw = await env.WATCHLIST.get('session:' + id);
  return raw ? { id, ...JSON.parse(raw) } : null;
}

async function requireToken(env, request) {
  const s = await getSession(env, request);
  if (!s) throw new Error('Not signed in');
  return s;
}

/* Personal data is keyed to the PACER account that owns it —
   watchlist:<user>, deadlines:<user>, opinions:<user>,
   fees:<user>:<quarter> — so one account's dashboard never shows
   another's. The un-keyed legacy keys (from the single-user first
   build) are that one user's data: they migrate only into
   LEGACY_OWNER's account. Any other account starts empty. */
const LEGACY_OWNER = 'robertmcatee';
async function logFee(env, username, description, pages) {
  const now = new Date();
  const key = 'fees:' + username + ':' + quarterKey(now);
  const log = JSON.parse((await env.WATCHLIST.get(key)) || '[]');
  log.push({ ts: now.toISOString(), description, pages, amount: +(pages * pageRate(now)).toFixed(2) });
  await env.WATCHLIST.put(key, JSON.stringify(log));
}

async function feeSummary(env, username) {
  const now = new Date();
  const key = 'fees:' + username + ':' + quarterKey(now);
  let raw = await env.WATCHLIST.get(key);
  if (raw === null && username === LEGACY_OWNER) {
    const legacy = await env.WATCHLIST.get('fees:' + quarterKey(now));
    if (legacy !== null) { await env.WATCHLIST.put(key, legacy); raw = legacy; }
  }
  const log = JSON.parse(raw || '[]');
  const used = log.reduce((sum, e) => sum + e.amount, 0);
  return {
    quarter: quarterLabel(now),
    used: +used.toFixed(2),
    cap: waiverCap(now),
    log: log.map(e => ({ date: e.ts.slice(0, 10), description: e.description, pages: e.pages, amount: e.amount })),
  };
}

async function getUserList(env, base, username) {
  const keyed = base + ':' + username;
  const raw = await env.WATCHLIST.get(keyed);
  if (raw !== null) return JSON.parse(raw);
  if (username === LEGACY_OWNER) {
    const legacy = await env.WATCHLIST.get(base);
    if (legacy !== null) { await env.WATCHLIST.put(keyed, legacy); return JSON.parse(legacy); }
  }
  return [];
}
async function putUserList(env, base, username, list) {
  await env.WATCHLIST.put(base + ':' + username, JSON.stringify(list));
}

/* A cheap fingerprint of the fields an attorney would notice
   changing: status/termination and title. */
function caseFingerprint(normalized) {
  return [normalized.caseNumber, normalized.title, normalized.status].join('|');
}

/* ---------------- route handlers ---------------- */

/* Login runs as a background job: PACER's auth service can take
   20+ seconds to answer, which outlasts a phone browser's patience
   for a single request. POST /api/login starts the exchange and
   returns a job id at once; the page polls /api/login/status until
   the job lands, and the status response carries the session cookie. */
async function handleLogin(env, request, ctx) {
  const { username, password, otp } = await request.json().catch(() => ({}));
  if (!username || !password) return json(request, { error: 'Username and password are required' }, 400);
  const jobId = crypto.randomUUID();
  await env.WATCHLIST.put('loginjob:' + jobId, JSON.stringify({ status: 'pending', ts: Date.now() }),
    { expirationTtl: 600 });
  ctx.waitUntil((async () => {
    try {
      const token = await pacerAuthenticate({ username, password, otp });
      // Password is dropped here — only the token is stored.
      const id = crypto.randomUUID();
      await env.WATCHLIST.put('session:' + id, JSON.stringify({ token, username, createdAt: Date.now() }),
        { expirationTtl: SESSION_TTL_SECONDS });
      await env.WATCHLIST.put('latestSession', id, { expirationTtl: SESSION_TTL_SECONDS });
      await env.WATCHLIST.put('loginjob:' + jobId, JSON.stringify({ status: 'done', sessionId: id, username }),
        { expirationTtl: 600 });
    } catch (e) {
      await env.WATCHLIST.put('loginjob:' + jobId, JSON.stringify({ status: 'error', error: e.message }),
        { expirationTtl: 600 });
    }
  })());
  return json(request, { ok: true, pending: true, jobId }, 202);
}

async function handleLoginStatus(env, request) {
  const jobId = new URL(request.url).searchParams.get('job');
  if (!jobId) return json(request, { error: 'Missing job id' }, 400);
  const job = JSON.parse((await env.WATCHLIST.get('loginjob:' + jobId)) || 'null');
  if (!job) return json(request, { status: 'error', error: 'Login job expired — sign in again' });
  if (job.status === 'done') {
    const cookie = SESSION_COOKIE + '=' + job.sessionId + '; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=' + SESSION_TTL_SECONDS;
    return json(request, { status: 'done', username: job.username }, 200, { 'Set-Cookie': cookie });
  }
  if (job.status === 'error') return json(request, { status: 'error', error: job.error });
  return json(request, { status: 'pending' });
}

async function handleMe(env, request) {
  const id = sessionIdFrom(request);
  if (!id) return json(request, { error: 'Not signed in' }, 401);
  const s = JSON.parse((await env.WATCHLIST.get('session:' + id)) || 'null');
  if (!s) return json(request, { error: 'Not signed in' }, 401);
  return json(request, { username: s.username });
}

async function handleLogout(env, request) {
  const id = sessionIdFrom(request);
  if (id) {
    await env.WATCHLIST.delete('session:' + id);
    // The cron must not keep a pointer to a signed-out session.
    if ((await env.WATCHLIST.get('latestSession')) === id) {
      await env.WATCHLIST.delete('latestSession');
    }
  }
  const cookie = SESSION_COOKIE + '=; HttpOnly; Secure; SameSite=None; Path=/; Max-Age=0';
  return json(request, { ok: true }, 200, { 'Set-Cookie': cookie });
}

async function handleSearch(env, request) {
  let session;
  try { session = await requireToken(env, request); }
  catch (e) { return json(request, { error: e.message }, 401); }
  const { type, query } = await request.json().catch(() => ({}));
  if (!query) return json(request, { error: 'Empty search' }, 400);
  const kind = type === 'party' ? 'party' : 'case';
  const criteria = kind === 'party' ? buildPartyCriteria(query) : buildCaseCriteria(query);
  try {
    const { results, pages, refreshedToken } = await pclFind(session.token, kind, criteria);
    if (refreshedToken && refreshedToken !== session.token) {
      session.token = refreshedToken;
      await env.WATCHLIST.put('session:' + session.id,
        JSON.stringify({ token: session.token, username: session.username, createdAt: session.createdAt }),
        { expirationTtl: SESSION_TTL_SECONDS });
    }
    await logFee(env, session.username, (kind === 'party' ? 'Party search — ' : 'Case search — ') + query, pages);
    return json(request, { results, pagesBilled: pages });
  } catch (e) {
    await env.WATCHLIST.put('lastSearchError:' + session.username,
      JSON.stringify({ ts: new Date().toISOString(), kind, query, error: e.message }));
    return json(request, { error: e.message }, e.code === 'SESSION_EXPIRED' ? 401 : 502);
  }
}

async function handleWatchlistGet(env, request) {
  const s = await getSession(env, request);
  return json(request, { cases: await getUserList(env, 'watchlist', s.username) });
}

async function handleWatchlistPost(env, request) {
  const s = await getSession(env, request);
  const entry = await request.json().catch(() => ({}));
  if (!entry.caseNumber) return json(request, { error: 'Case number is required' }, 400);
  if (!entry.title) entry.title = entry.caseNumber;
  const list = await getUserList(env, 'watchlist', s.username);
  const existing = list.find(c => c.caseNumber === entry.caseNumber && c.court === entry.court);
  if (!existing) {
    list.push({
      court: entry.court || '', caseNumber: entry.caseNumber, title: entry.title,
      judge: entry.judge || '', status: entry.status || 'Open',
      changed: false, lastLook: null, fingerprint: null, keyDate: entry.keyDate || '',
    });
    await putUserList(env, 'watchlist', s.username, list);
  }
  return json(request, { ok: true, cases: list });
}

async function handleWatchlistRemove(env, request) {
  const s = await getSession(env, request);
  const { court, caseNumber } = await request.json().catch(() => ({}));
  if (!caseNumber) return json(request, { error: 'Case number is required' }, 400);
  const list = await getUserList(env, 'watchlist', s.username);
  const kept = list.filter(c => !(c.caseNumber === caseNumber && c.court === (court || c.court)));
  await putUserList(env, 'watchlist', s.username, kept);
  return json(request, { ok: true, cases: kept });
}

async function handleWatchlistSeen(env, request) {
  const s = await getSession(env, request);
  const { caseNumber, court } = await request.json().catch(() => ({}));
  const list = await getUserList(env, 'watchlist', s.username);
  for (const c of list) {
    if (c.caseNumber === caseNumber && c.court === court) {
      c.changed = false;
      c.lastLook = new Date().toISOString().slice(0, 10);
    }
  }
  await putUserList(env, 'watchlist', s.username, list);
  return json(request, { ok: true, cases: list });
}

async function handleDeadlines(env, request) {
  const s = await getSession(env, request);
  if (request.method === 'POST') {
    const entry = await request.json().catch(() => ({}));
    if (!entry.date || !entry.label) return json(request, { error: 'Date and label are required' }, 400);
    const list = await getUserList(env, 'deadlines', s.username);
    list.push({ date: entry.date, label: entry.label });
    list.sort((a, b) => a.date.localeCompare(b.date));
    await putUserList(env, 'deadlines', s.username, list);
    return json(request, { ok: true, deadlines: await withFlags(list) });
  }
  return json(request, { deadlines: await withFlags(await getUserList(env, 'deadlines', s.username)) });
}

async function handleFilingLog(env, request) {
  const s = await getSession(env, request);
  if (request.method === 'POST') {
    const entry = await request.json().catch(() => ({}));
    if (!entry.caseNumber || !entry.title) return json(request, { error: 'Case number and document title are required' }, 400);
    const list = await getUserList(env, 'filinglog', s.username);
    list.unshift({
      date: entry.date || new Date().toISOString().slice(0, 10),
      court: entry.court || '', caseNumber: entry.caseNumber,
      title: entry.title, notes: entry.notes || '',
    });
    const kept = list.slice(0, 200);
    await putUserList(env, 'filinglog', s.username, kept);
    return json(request, { ok: true, entries: kept });
  }
  return json(request, { entries: await getUserList(env, 'filinglog', s.username) });
}

async function handleFilingLogRemove(env, request) {
  const s = await getSession(env, request);
  const target = await request.json().catch(() => ({}));
  if (!target.caseNumber || !target.title) return json(request, { error: 'Case number and document title are required' }, 400);
  const list = await getUserList(env, 'filinglog', s.username);
  const idx = list.findIndex(e => e.date === target.date && e.court === target.court &&
    e.caseNumber === target.caseNumber && e.title === target.title);
  if (idx >= 0) list.splice(idx, 1);
  await putUserList(env, 'filinglog', s.username, list);
  return json(request, { ok: true, entries: list });
}

/* The "Your cases" footprint: the name the user searches under,
   and every case number a party search on that name has already
   shown them, so the next run can badge what is new. A single
   object per account, not a list — read and replaced whole. */
async function handleFootprint(env, request) {
  const s = await getSession(env, request);
  const key = 'footprint:' + s.username;
  if (request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const prev = JSON.parse((await env.WATCHLIST.get(key)) || 'null') || {};
    const fp = {
      lastName: body.lastName !== undefined ? String(body.lastName) : (prev.lastName || ''),
      firstName: body.firstName !== undefined ? String(body.firstName) : (prev.firstName || ''),
      seen: Array.isArray(body.seen) ? [...new Set(body.seen.map(String))].slice(0, 500)
                                     : (Array.isArray(prev.seen) ? prev.seen : []),
    };
    await env.WATCHLIST.put(key, JSON.stringify(fp));
    return json(request, { ok: true, footprint: fp });
  }
  return json(request, { footprint: JSON.parse((await env.WATCHLIST.get(key)) || 'null') });
}

function withFlags(list) {
  const now = Date.now();
  const in30 = 30 * 24 * 60 * 60 * 1000;
  return list.map(d => ({ ...d, within30: (new Date(d.date + 'T23:59:59Z') - now) <= in30 && new Date(d.date + 'T23:59:59Z') >= now }));
}

async function handleOpinions(env, request) {
  const s = await getSession(env, request);
  if (request.method === 'POST') {
    const entry = await request.json().catch(() => ({}));
    if (!entry.title) return json(request, { error: 'Title is required' }, 400);
    const list = await getUserList(env, 'opinions', s.username);
    if (!list.some(o => o.cite === entry.cite && o.title === entry.title)) {
      list.unshift(entry);
      await putUserList(env, 'opinions', s.username, list.slice(0, 100));
    }
    return json(request, { ok: true, opinions: list });
  }
  /* The panel shows the user's own additions merged with the
     shared govinfo stream (public data, one copy for everyone). */
  const mine = await getUserList(env, 'opinions', s.username);
  const stream = await getList_(env, 'opinions:stream');
  const seen = new Set(mine.map(o => (o.cite || '') + '|' + (o.title || '').toLowerCase()));
  const merged = mine.concat(stream.filter(o => !seen.has((o.cite || '') + '|' + (o.title || '').toLowerCase())));
  merged.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return json(request, { opinions: merged });
}
async function getList_(env, key) {
  return JSON.parse((await env.WATCHLIST.get(key)) || '[]');
}

/* ---------------- govinfo opinions stream ----------------
   Pulls every TXWD civil opinion govinfo publishes, all seven
   divisions, into the shared stream. Runs off the worker cron,
   at most once per five hours; govinfo loads in nightly batches,
   so the collections endpoint is paged at 1000 and filtered by
   package id (USCOURTS-txwd-<division digit>_…-cv-…). A personal
   govinfo key can be set as GOVINFO_KEY; the shared DEMO_KEY is
   the fallback and its rate limits only ever delay a refresh. */
const TXWD_DIVISIONS = { '1': 'Austin', '2': 'Del Rio', '3': 'El Paso', '4': 'Midland-Odessa', '5': 'San Antonio', '6': 'Waco', '7': 'Pecos' };
async function refreshOpinionStream(env) {
  try {
    const meta = JSON.parse((await env.WATCHLIST.get('opinionsStreamMeta')) || 'null') || {};
    if (meta.lastRun && Date.now() - meta.lastRun < 5 * 3600 * 1000) return;
    const key = env.GOVINFO_KEY || 'DEMO_KEY';
    const since = meta.watermark || new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString().slice(0, 19) + 'Z';
    const stream = await getList_(env, 'opinions:stream');
    const known = new Set(stream.map(o => o.pkg));
    let maxModified = since;
    let offset = 0;
    for (let page = 0; page < 3; page++) {
      const url = 'https://api.govinfo.gov/collections/USCOURTS/' + encodeURIComponent(since) +
        '?offset=' + offset + '&pageSize=1000&api_key=' + key;
      const res = await fetch(url);
      if (!res.ok) return;
      const data = await res.json();
      const pkgs = data.packages || [];
      for (const p of pkgs) {
        if (p.lastModified > maxModified) maxModified = p.lastModified;
        if (!p.packageId.startsWith('USCOURTS-txwd-') || !p.packageId.includes('-cv-')) continue;
        if (known.has(p.packageId)) continue;
        const sres = await fetch('https://api.govinfo.gov/packages/' + p.packageId + '/summary?api_key=' + key);
        if (!sres.ok) continue;
        const s = await sres.json();
        const digit = (p.packageId.split('-')[2] || '').charAt(0);
        stream.push({
          date: s.dateIssued || '', title: s.title || p.title,
          cite: (s.caseNumber || '') + ', TXWD',
          judge: s.judge || '', summary: '',
          url: s.detailsLink || ('https://www.govinfo.gov/app/details/' + p.packageId),
          division: TXWD_DIVISIONS[digit] || '', pkg: p.packageId,
        });
        known.add(p.packageId);
      }
      offset += pkgs.length;
      if (!data.nextPage || pkgs.length === 0) break;
    }
    stream.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    await env.WATCHLIST.put('opinions:stream', JSON.stringify(stream.slice(0, 200)));
    await env.WATCHLIST.put('opinionsStreamMeta', JSON.stringify({ lastRun: Date.now(), watermark: maxModified }));
  } catch (e) { /* a failed refresh leaves the stream as it was */ }
}

/* ---------------- cron ----------------
   Re-checks watched cases with the most recent login's token.
   PACER tokens expire and cannot be refreshed without the
   user's password + a fresh one-time passcode, so when no
   valid token exists the run records that and stops — it never
   stores credentials to re-login on its own. */
async function checkWatchedCases(env) {
  const status = { lastRun: new Date().toISOString(), checked: 0, changed: 0, note: '' };
  const sessionId = await env.WATCHLIST.get('latestSession');
  const raw = sessionId && await env.WATCHLIST.get('session:' + sessionId);
  if (!raw) {
    status.note = 'No stored PACER session — sign in to Pacemaker to resume checks.';
    await env.WATCHLIST.put('cronStatus', JSON.stringify(status));
    return;
  }
  const sessionRec = JSON.parse(raw);
  let token = sessionRec.token;
  const list = await getUserList(env, 'watchlist', sessionRec.username);
  for (const c of list) {
    try {
      const { results, pages, refreshedToken } = await pclFind(token, 'case', buildCaseCriteria(c.caseNumber));
      if (refreshedToken && refreshedToken !== token) {
        token = refreshedToken;
        sessionRec.token = token;
        await env.WATCHLIST.put('session:' + sessionId, JSON.stringify(sessionRec),
          { expirationTtl: SESSION_TTL_SECONDS });
      }
      await logFee(env, sessionRec.username, 'Scheduled re-check — ' + c.caseNumber, pages);
      status.checked++;
      const match = results.find(r => r.caseNumber === c.caseNumber) || results[0];
      if (match) {
        const fp = caseFingerprint(match);
        if (c.fingerprint && c.fingerprint !== fp) {
          c.changed = true;
          c.status = match.status;
          c.title = match.title || c.title;
          status.changed++;
        }
        c.fingerprint = fp;
      }
    } catch (e) {
      if (e.code === 'SESSION_EXPIRED') { status.note = 'Stored PACER session expired.'; break; }
      status.note = 'Check failed for ' + c.caseNumber + ': ' + e.message;
    }
  }
  await putUserList(env, 'watchlist', sessionRec.username, list);
  await env.WATCHLIST.put('cronStatus', JSON.stringify(status));
}

/* ---------------- entry points ---------------- */

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    const url = new URL(request.url);
    /* Dashboard data is private to the signed-in user: everything
       except the login handshake and the health check requires a
       live session cookie. (Before this gate, the watchlist,
       deadlines, fees and opinions endpoints answered anyone who
       knew the address.) */
    const PUBLIC_PATHS = ['/api/login', '/api/login/status', '/api/status'];
    if (!PUBLIC_PATHS.includes(url.pathname)) {
      const s = await getSession(env, request);
      if (!s) return json(request, { error: 'Not signed in' }, 401);
    }
    try {
      switch (url.pathname) {
        case '/api/login':    return await handleLogin(env, request, ctx);
        case '/api/login/status': return await handleLoginStatus(env, request);
        case '/api/me':       return await handleMe(env, request);
        case '/api/logout':   return await handleLogout(env, request);
        case '/api/search':   return await handleSearch(env, request);
        case '/api/fees':     { const s = await getSession(env, request); return json(request, await feeSummary(env, s.username)); }
        case '/api/opinions': return await handleOpinions(env, request);
        case '/api/deadlines':return await handleDeadlines(env, request);
        case '/api/filinglog': return await handleFilingLog(env, request);
        case '/api/filinglog/remove': return await handleFilingLogRemove(env, request);
        case '/api/footprint': return await handleFootprint(env, request);
        case '/api/watchlist':
          return request.method === 'POST' ? await handleWatchlistPost(env, request)
                                           : await handleWatchlistGet(env, request);
        case '/api/watchlist/seen': return await handleWatchlistSeen(env, request);
        case '/api/watchlist/remove': return await handleWatchlistRemove(env, request);
        case '/api/status': {
          const cron = JSON.parse((await env.WATCHLIST.get('cronStatus')) || 'null');
          return json(request, { ok: true, cron });
        }
        default:
          return json(request, { error: 'Not found' }, 404);
      }
    } catch (e) {
      return json(request, { error: e.message || 'Internal error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => { await refreshOpinionStream(env); await checkWatchedCases(env); })());
  },
};
