# History

## 2026-12-18 — Pacemaker

Pacemaker is a companion for a PACER account: case search through the PACER Case Locator, a watchlist, deadlines, a fee log, and a Rule 6 deadline calculator, Texas holidays counted.

PACER's APIs send no CORS headers, so the calls cannot live in the browser. A small Cloudflare Worker stands between the page and PACER, and what the app keeps – watchlist, deadlines, fees – is stored server-side, keyed to the signed-in account. The page itself is plain files on GitHub Pages. It supersedes a short-lived dashboard experiment.

- [robertmcatee.net/pacemaker](https://robertmcatee.net/pacemaker/)
- [Source](https://github.com/robertmcatee/pacemaker)
