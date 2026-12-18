# Pacemaker — PACER Dashboard

A personal dashboard for Robert McAtee's PACER account, at
`robertmcatee.net/pacemaker/`: sign in with PACER once, then search every
federal court at once, keep a watchlist that badges what changed, track
deadlines, and watch the quarterly fee meter — instead of working through
the PACER website court by court.

Working name: **Pacemaker**. (Not affiliated with the Administrative Office
of the U.S. Courts.)

## Architecture

```
You ──► robertmcatee.net/pacemaker     (GitHub Pages — static page, this repo)
              │  login, searches, clicks
              ▼
        Cloudflare Worker "pacemaker"  (free tier — the only backend)
              │  holds the PACER token server-side, adds the CORS
              │  headers PACER won't send, keeps watchlist/fees in KV
              ▼
        PACER Authentication API + Case Locator (PCL) API
              │  case links
              ▼
        Each court's CM/ECF            (docket sheets and documents)
```

Why a Worker at all: PACER's APIs send no CORS permission headers, so a
browser page cannot call them directly (verified by preflight test,
2026-12-18). The Worker is the smallest possible server-side intermediary.
It stores **only the PACER session token** (in KV, keyed by a random session
id, handed to the browser as an HttpOnly cookie). The PACER password passes
through memory once at login and is never stored or logged.

A cron trigger re-checks watched cases every 6 hours **while a stored token
is still valid**. PACER tokens expire and cannot be refreshed without the
password plus a fresh one-time passcode, so when the token lapses the checks
pause until the next sign-in. No credentials are ever stored to re-login
automatically.

Costs: GitHub Pages $0; Worker + KV inside Cloudflare's free tier at this
volume; the only meter running is PACER's own ($0.10/page through
2026-12-31, $0.12 from 2027-01-01; fees waived at $30/quarter or less,
$40 from 2027-01-01). PCL searches bill per page **even on no match** —
the fee meter exists to keep that visible.

## Layout

- `index.html` — the dashboard page (canonical copy in `site/index.html`).
  Plain HTML/CSS/JS, no build step. Open `index.html?demo=1` to see every
  panel rendered with sample data and no backend.
- `worker/worker.js` — the Cloudflare Worker (login, search, watchlist,
  deadlines, fees, opinions, cron re-checks).
- `worker/wrangler.toml` — Worker config: name `pacemaker`, KV binding
  `WATCHLIST`, cron `0 */6 * * *`.

## Remaining deploy steps

Everything below takes a few minutes once a Cloudflare API token exists.

### 1. Cloudflare: API token + KV namespace

1. In the Cloudflare dashboard (account `xaltepec`): My Profile → API
   Tokens → Create Token → use the **Edit Cloudflare Workers** template.
2. From `worker/`:
   ```sh
   npm install -g wrangler        # if wrangler is not already installed
   export CLOUDFLARE_API_TOKEN=<the token>
   wrangler kv namespace create WATCHLIST
   ```
3. Paste the returned namespace `id` into `worker/wrangler.toml`
   (replacing `REPLACE_WITH_KV_NAMESPACE_ID`).

### 2. Deploy the Worker

```sh
cd worker
wrangler deploy
```

Note the deployed URL (e.g. `https://pacemaker.<subdomain>.workers.dev`).
Optionally bind a route instead — `robertmcatee.net/pacemaker-api/*` — so
the session cookie is same-site; if you do, the Worker code needs no change
except that the cookie could drop `SameSite=None`.

### 3. Point the page at the Worker

Edit `WORKER_BASE` at the top of the script in `site/index.html` (and the
root `index.html` copy) to the deployed Worker URL, then commit and push.

### 4. GitHub Pages (already enabled for this repo)

The repo root serves the page: `index.html` at the root is the site.
If Pages ever needs re-enabling: repo Settings → Pages → Deploy from
branch `main`, folder `/ (root)`.

### 5. First live check

1. Open `https://robertmcatee.net/pacemaker/?demo=1` and eyeball the panels.
2. Open it without `?demo=1`, sign in with the PACER username, password,
   and authenticator code. A failed MFA login most likely means the OTP
   field name in `pacerAuthenticate()` (worker.js, ADAPTER section) needs
   adjusting against the current Authentication API guide.
3. Run one party search and confirm the fee meter moves by $0.10.
4. Verify the PCL criteria/response shapes against the current PCL API
   user guide — they are isolated in `buildCaseCriteria()`,
   `buildPartyCriteria()`, and `normalizePclResults()` in worker.js for
   exactly this fix-up.
