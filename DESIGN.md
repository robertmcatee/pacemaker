# Pacemaker — Design Specification

Live: https://robertmcatee.net/pacemaker/ · Source: `index.html` (repo root; `site/index.html` is byte-identical, read 2027-01-01; live HTML byte-identical to both).

## Register

Civic / USWDS. A PACER dashboard: sign-in panel, then two-column panels — Needs you, CM/ECF doors, Court doors, Fee meter, case search, Your cases, Deadline calculator (FRCP 6), Redaction pre-flight (Rule 5.2), Watched cases, Deadlines, Written opinions, Filing log.

## What the code actually implements — USWDS values under a Solarized name

- **No USWDS framework is loaded.** No `uswds` stylesheet/script and no `usa-*` classes. Like Funding, this is hand-written CSS on USWDS-derived values with Public Sans.
- **Contradiction, stated plainly:** the palette block is commented `/* Solarized-inspired palette, matching robertmcatee.net/funding */`, and its variables are named for Solarized (`--base3…--base03`, `--yellow/--orange/--red/--magenta/--violet/--blue/--cyan/--green`) — but **the values are not Solarized**. They are the USWDS greys and accents, identical in value to Funding's tokens: `--base3:#f0f0f0` (USWDS base-lightest; Solarized base3 is `#fdf6e3`), `--base2:#dfe1e2`, `--base1:#aeb0b5`, `--base0:#71767a`, `--base00:#565c65`, `--base01:#454540`, `--base02:#1b1b1b` (USWDS ink), `--base03:#162e51` (USWDS primary-darker, used as the header ground). Accents: `--yellow:#ffbe2e; --orange:#f8843c; --red:#b50909; --magenta:#d72d79; --violet:#54278f; --blue:#005ea2` (primary); `--cyan:#009ec1; --green:#008817`. So the register story "Civic/USWDS" is what the values implement; "Solarized" survives only as the variable naming and the comment — a naming remnant, not a colour remnant. The one off-palette value found is the demo banner ground `#faf3d1` with a `--yellow` left rule.
- **Type.** Public Sans (Google Fonts, 400/700 + italic 400), fallback `-apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`; used for body, labels, table heads, badges and opinion metadata alike.

## Load-bearing layout rules (from the code)

- Measure: `main` and `footer` `max-width:1080px`, centred. Main is a two-column grid (`1fr 1fr`, gap 1.25rem, padding `1.25rem 1rem 3rem`), collapsing to one column at 820px; `.wide` panels span both columns.
- Header: `--base03` band, `h1` `clamp(1.3rem,5.6vw,1.7rem)` with the accent word in `--cyan`; session bar beneath.
- Panels: white, `1px solid --base2`, radius 6px, shadow `0 1px 3px rgba(7,54,66,.08)`; panel `h2` 1.15rem in `--base03`, sub-labels `.8rem --base00`.
- Controls: inputs/selects/textarea white, `1px solid --base1`, radius 4px; primary buttons `--blue`, hover `--cyan`, radius 4px; ghost buttons transparent with `--blue` border; links-as-buttons `a.btn` `--blue`, `.alt` `--base2` ground with `--base03` text.
- Data furniture: tables with `--base2` row rules and 0.75rem uppercase heads in `--base00`; badges pill radius 9px, `--orange` default, `--base0` closed, `--red` new; fee meter 16px track `--base2`, fill `--cyan`; hit highlighting `.hit` in `--red` bold.
- Form grids: `.formgrid-search` 160px/1fr/auto, `.formgrid-watch` 110px/170px/1fr/auto, `.formgrid-calc` auto-fit minmax(170px,1fr); at 640px search goes single-column and watch goes two-column.

## Estate kit status

- Compliant as coded. The page links `https://robertmcatee.net/assets/estate/estate.css` and `estate.js` (defer) — confirmed in repo code (both copies) and in the live HTML — and carries `<div data-estate-ribbon data-font="georgia"></div>` before the header: the kit ribbon in Georgia, per STANDARDS-QC for the USWDS pages.
- No local copy of any shared block: no local `@font-face`, no local ribbon markup/CSS, no local `.mc`, no footer-map block, and no `data-estate-footer` placeholder — the grouped footer does not stand on this page, per STANDARDS-QC; the page's own `<footer>` is its local note line.
- Repo note: the page exists twice — root `index.html` and `site/index.html`, byte-identical at this read. Any design change must land in both, or one will drift.

## Dark mode

None. No `prefers-color-scheme` query and no dark token set; the single light palette above renders at all hours, despite the Solarized variable names (Solarized's dark half is not implemented).

Design changes are made in this file first, then in code.
