# Uptracker

A visual network-object status monitor: a node-graph editor (powered by
[`nodegraph`](admin/vendor/nodegraph.js)) plus a right-docked configuration panel, a
FastAPI backend, and a SQLite store. Nodes represent servers, VMs, DNS aliases,
and file shares. Each node's colour shows its status; ports and edges are fully
editable in the admin editor (and shown, read-only, on the dashboard).

## Concepts

- **Node** — a network object. Opt in with *Tracking*. If the network path starts
  with `http://` or `https://`, the label on the graph becomes a hyperlink (admin
  and dashboard) that opens the path in a new tab.
- **Dataset** — a retrieval job on a schedule (methods: `bash`, `cmd`,
  `powershell`). Runs server-side. Scheduling is opt-out: **Not scheduled**
  (`interval_s = 0`) makes an on-demand dataset the timer never runs — collect
  it with *Run*. A timeout of `0` disables the subprocess time limit entirely,
  for long-running on-demand scripts. Each dataset has an on/off toggle — only
  enabled datasets are scheduled and refreshed by the node's ⟳ button. Datasets
  can also be **hidden** from the dashboard (see Deployment paths).
- **Metric** — a named variable extracted from the dataset output via a regex
  capture group, with a type cast (`auto`/`int`/`float`/`str`/`bool`/`datetime`).
  A `datetime` cast parses timestamps (ISO 8601 and common formats) to epoch
  seconds so rules compare them chronologically.
- **Rule** — maps a metric value to a status level (`>`, `<`, `contains`,
  `missing`, …). The worst matching status wins. For `datetime` metrics, rule
  values accept absolute datetimes, the literal `now`, and relative offsets
  like `-1d` / `+2h` / `30m` (a bare offset means "in the past", so `lt -1d`
  matches timestamps older than a day). See
  [Datetime comparisons](#datetime-comparisons-gt--lt-and-friends) — the
  operator direction is counterintuitive for staleness rules.
- **Status** — fixed levels (good / warning / critical / unknown). A node's
  status is the worst across its visible, scheduled datasets.
- **Alert** — optional per-metric email when a non-default status is reached.
  Subject/body support `{{…}}` placeholders (`{{node.label}}`,
  `{{node.network_path}}`, `{{metric.name}}`, `{{status}}`, `{{value}}`) and
  fall back to configurable defaults. Per alert: recipient list, cooldown,
  *only on change*, a trigger count (N consecutive qualifying scheduled runs
  before emailing), and which status names qualify.
- **Template** — reusable dataset (with metrics/rules); apply to other nodes.
  Templates can be exported/imported as a portable `.json` file.
- **Credential** — encrypted at rest (Fernet keyfile). Secrets are write-only.
  Every test run, and every save that changes a dataset's script/method/credential,
  requires re-entering the secret: it is verified against the stored one and never
  overwritten from the editor. Rotate secrets with "Re-enter secret" in the
  Credentials tab.

Only the latest value per metric is stored — no historical time series. The UI
polls `/api/snapshot` on an interval. Datasets flagged **Hide on dashboard** in
the admin are omitted from the dashboard's snapshot entirely (graph dock, status
table, and node refresh); they still collect on schedule and contribute nothing
to the node status rollup. Admin and the bare API always see every dataset.

## Parameters and placeholders

Script text is a template. Two substitution mechanisms work in dataset scripts,
metric regexes, and rule values (and in template payloads when applied):

- **`{{mustache}}` placeholders** resolve from node fields —
  `{{node.label}}`, `{{node.network_path}}`, `{{node.id}}` (unknown paths
  become empty strings).
- **`[Square Bracket]` parameters** are named inputs. Three names auto-fill
  from the node — `label`, `id`, and `Network Path` (case-insensitive) — and
  every other bracketed token becomes a per-dataset parameter field the
  operator can fill in, regardless of case (`[Host]` and `[pubkey_path]`
  alike). Unfilled fields default to their literal `[Name]` text — the
  "keep the brackets" escape hatch for brackets that were never meant as
  parameters (awk/bash idioms, PowerShell casts like `[math]::Round`). Each
  field is annotated with where its token lives (script, dataset name, a
  metric's name/unit, or a rule value), and the editor auto-suggests names
  and pre-fills known ones after typing `[`. Metric regexes and `regex`-rule
  values are never scanned — their brackets are regex syntax (character
  classes like `[A-Za-z]`), not parameters. Tokens that don't start with a
  letter (`[1]`, `[0-9]`) or contain non-word characters (`[ -f x ]`,
  `[[ ]]`, `[id,name]`) never match and stay literal.

Alert subject/body strings use the same `{{…}}` substitution (see Concepts).

Reference implementation: `app/templates.py` (`render()`, `render_params()`,
`is_param_name()`), mirrored by `admin/js/params.js`.

## Requirements

- Python 3.10+
- A POSIX shell or WSL for running collection scripts (`bash`). On Windows, the
  `cmd` and `powershell` methods run natively.

## Setup

```bash
# 1. Create and activate a virtual environment
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate

# 2. Install dependencies
pip install -r requirements.txt

# 3. Run (serves on http://localhost:8090; override with PORT=xxxx)
./run.sh                           # Windows: uvicorn app.main:app --port 8090
```

First run creates `data/monitor.db` and `data/secret.key` (permissions `0600`).
Both live under `data/`, which is gitignored — never commit them.

## Deployment paths

The app serves self-contained static bundles from the same backend/API:

| Path         | What                                                                 |
|--------------|----------------------------------------------------------------------|
| `/dashboard` | **Read-only** view: node graph (editing disabled) + status table. No right panel. Each node has a refresh button (⟳) that queues all of its scheduled datasets for collection (hidden and on-demand datasets are skipped). A *views* dropdown switches the bottom table between all nodes and any **saved query** defined in admin. Touch-friendly on mobile. Root `/` redirects here. |
| `/admin`     | Full editor: graph editing, right dock (datasets/metrics/rules, templates, credentials, settings, import/export), an ad-hoc SQL query bar under the nodes table, and a fixed dock terminal at the bottom of the panel showing test-run output (timestamp + raw + parsed). |
| `/designer`  | Standalone [nodegraph.js](admin/vendor/nodegraph.js) playground: a fully editable empty canvas with no Uptracker data, API usage, or persistence. The library's context menu (double-click the canvas) is the only interface — it covers Export/Import JSON, PDF export, fit/reset view, and theming. Holds no data, so it needs no proxy protection. It does share the admin's graph clipboard (below). |

The application itself has **no built-in authentication** — lock down `/admin`
at the web server in front of it. Uptracker listens on `127.0.0.1:8090` (or
`0.0.0.0:8090` via `run.sh`); always terminate TLS and enforce access control at
the reverse proxy, not on the app port.

Both bundles call the API with relative URLs, so each also works under a path
prefix (`/admin/api/...`, `/designer/api/...`, `/dashboard/api/...`) — handy for
proxies and port forwarding. API responses are gzip-compressed above 1 KiB.

### Graph copy/paste (admin ↔ designer)

The admin editor and the designer share a graph clipboard: select nodes in one
instance and **Ctrl/Cmd+C**, then paste into the other with **Ctrl/Cmd+V** —
the selection lands at the centre of the current view with fresh ids. The
payload travels on two legs (system clipboard *and* a same-origin localStorage
channel) because the async clipboard API is blocked on plain-HTTP LAN and
proxied URLs; paste de-duplicates so nothing is inserted twice.

### Export / import

- **Whole instance** (admin → *Export*/*Import* tabs): a `.zip` of
  `monitor.db` (consistent snapshot via the SQLite backup API), `graph.json`,
  and a manifest. Importing **replaces all current data**; the running database
  is backed up server-side first. The credential keyfile is deliberately *not*
  in the archive, so credentials imported from another instance are flagged
  `needs_rekey` and their secrets must be re-entered in the Credentials tab.
- **Dataset templates**: portable `.json` export/import — share templates
  without moving nodes, credentials, or settings.

### nginx

```nginx
# Protect the admin editor with HTTP basic auth.
location /admin {
    auth_basic           "Uptracker admin";
    auth_basic_user_file /etc/nginx/.htpasswd;
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /dashboard {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

### Apache (mod_proxy)

Enable the modules once: `a2enmod proxy proxy_http headers auth_basic`.

```apache
# Protect the admin editor with HTTP basic auth.
<Location /admin>
    AuthType Basic
    AuthName "Uptracker admin"
    AuthUserFile /etc/apache2/.htpasswd
    Require valid-user
</Location>

ProxyPreserveHost On
ProxyPass /admin     http://127.0.0.1:8090/admin
ProxyPassReverse /admin http://127.0.0.1:8090/admin
ProxyPass /dashboard     http://127.0.0.1:8090/dashboard
ProxyPassReverse /dashboard http://127.0.0.1:8090/dashboard
```

### IIS (ARR + URL Rewrite)

Uptracker is a Python/uvicorn app, so on Windows it runs as a background process
and IIS fronts it as a reverse proxy. Prerequisites: install **URL Rewrite** and
**Application Request Routing (ARR)** (both via the Web Platform Installer).

1. Run Uptracker on the server (e.g. via NSSM or Task Scheduler so it starts at
   boot): `uvicorn app.main:app --host 127.0.0.1 --port 8090`.
2. **Enable the ARR proxy — this is required and off by default.** Select the
   *server* node (not the site) → **Application Request Routing Cache** →
   right-click → **Server Proxy Settings** → check **Enable proxy** → Apply.
   Without this, IIS has no handler for the path and returns **404** even though
   uvicorn answers fine on `localhost:8090`.
3. In IIS, add a **URL Rewrite** inbound rule per path to forward to the app.
   Forward the **full path** with `{R:1}` so `/admin/api/...` and
   `/dashboard/api/...` reach uvicorn intact (the app's prefix middleware and
   relative-URL `<base>` fixer depend on this):

```xml
<system.webServer>
  <rewrite>
    <rules>
      <rule name="Uptracker dashboard" stopProcessing="true">
        <match url="^dashboard(/.*)?$" />
        <action type="Rewrite" url="http://127.0.0.1:8090/dashboard{R:1}" />
      </rule>
      <rule name="Uptracker admin" stopProcessing="true">
        <match url="^admin(/.*)?$" />
        <action type="Rewrite" url="http://127.0.0.1:8090/admin{R:1}" />
      </rule>
    </rules>
  </rewrite>
  <!-- Protect /admin with IIS Basic Authentication (enable the feature and
       configure an authorization rule scoping to the /admin path). -->
</system.webServer>
```

4. Enable **Basic Authentication** for the site and add an *Authorization* rule
   restricting `/admin` to your users. Terminate TLS with an HTTPS binding.

#### Troubleshooting IIS 404s

If `localhost:8090` works directly but the proxied URL returns 404, the request
isn't reaching uvicorn — it's an ARR/rewrite config issue, not an app bug.
Isolate it by comparing direct vs. proxied responses:

```bash
# Backend directly (expect 200 / 307):
curl -i http://localhost:8090/dashboard/
curl -i http://localhost:8090/admin/api/snapshot
# Through IIS (site binding, e.g. port 80/443):
curl -i http://localhost/dashboard/
curl -i http://localhost/admin/api/snapshot
```

- Direct works, proxied **404** → ARR proxy not enabled (step 2) or the rewrite
  rule isn't matching. Confirm **Enable proxy** is checked and the rule is on
  the correct *site* (rules defined per-site only apply to that site).
- Proxied **500.x / "URL Rewrite Module Error"** → a server variable such as
  `HTTP_X_FORWARDED_HOST` isn't delegatable; add it under ARR → **Server
  Variables** with *Allowed = True*.
- Page loads but only `/admin/api/...` (or `/dashboard/api/...`) 404s → the rule
  is mangling the path; make sure `{R:1}` forwards the full remaining path.
- Proxying under a sub-path (e.g. `https://host/uptracker/`): match and strip the
  prefix, e.g. `<match url="^uptracker/(dashboard/.*)$" />` →
  `url="http://127.0.0.1:8090/{R:1}"`.

## Rule operators

A rule compares a metric's parsed value against its *rule value* and assigns a
status level when it matches. The worst matching status wins; no match → unknown.

| Op | UI label | Use case | Rule value example |
|----|----------|----------|--------------------|
| `gt` | `>` | Threshold exceeded — disk %, temperature, latency | `90` |
| `lt` | `<` | Value below a floor — free space, remaining days | `10` |
| `gte` | `≥` | Threshold reached (inclusive) | `80` |
| `lte` | `≤` | Within a ceiling (inclusive) | `80` |
| `eq` | `=` | Exact match — state strings or numbers; compares leading numbers when both sides are numeric (`"85 %"` = `85%`) | `85%` |
| `ne` | `≠` | Anything except a specific value | `DOWN` |
| `contains` | `contains` | Substring in free text — service state, OS caption | `Not Responding` |
| `regex` | `regex` | Full pattern match on the captured text | `^CRIT\|WARN$` |
| `missing` | `is missing` | Metric absent — script failed or key gone from output (no rule value) | — |
| `present` | `is present` | Metric collected at all, whatever the value (no rule value) | — |
| `is` | `is` | Boolean state — ping True/False, service Up/Down. Words `1/true/yes/on/up/ok` vs `0/false/no/off/down`; a non-zero number counts as true | `True` |
| `is_not` | `is not` | Negated boolean — "not up" | `False` |
| `between` | `between` | Warning band, e.g. 80–90 % before critical; accepts `min,max` or `min max` | `80,90` |

Notes:

- Numeric ops (`gt/lt/gte/lte/between`) fall back to the value's leading
  numeric prefix, so unit-suffixed text like `"85 %"` works without a `float` cast.
- Comparison errors (invalid regex, non-numeric threshold, malformed range) are
  reported per rule in the dock terminal when you press **Test rules**; during
  scheduled collection they count as no-match.
- Reference implementation: `app/rules.py` (`compare()` dispatch table), mirrored
  by `admin/js/rulesEngine.js`.

### Datetime comparisons (`gt` / `lt` and friends)

A `datetime` cast stores the timestamp as **epoch seconds**, and a datetime
rule value (`now`, `-1d`, `+2h`, `30m`, or an absolute datetime) is resolved
to an instant **at evaluation time**. The comparison is then a plain number
comparison of two instants — which inverts the usual reading of "greater/less":
**an *older* timestamp is a *smaller* number.**

So for staleness rules ("last seen", "last backup", "last boot"), the operator
you want is the one you'd least expect:

| Rule (evaluated at `now` = 2026-12-07 12:00) | Resolves to | Matches | Means |
|---|---|---|---|
| `lt -1d` | before Dec 6 12:00 | Dec 5, … | timestamp **older than** a day ago → *stale* |
| `gt -1d` | after Dec 6 12:00 | Dec 7 09:00 | timestamp **newer than** a day ago → *fresh* |
| `lt 30m` | before 11:30 (bare offset = past) | 11:10 | older than 30 minutes |
| `lt now` | before 12:00 | anything in the past | already happened |
| `gt now` | after 12:00 | 14:00 | in the **future** |
| `gt +2h` | after 14:00 | 18:00 | more than 2 h ahead of now |
| `between -7d, now` | Dec 1 12:00 … Dec 7 12:00 | Dec 4 | within the last 7 days |

Mnemonic: the rule value is a *deadline*, and `lt` asks "did it happen before
the deadline?" — so `lt -1d` = "last activity was before one day ago" =
stale. Use `gt -1d` when you want "recent activity" (the healthy case).

Two more subtleties:

- The sign is optional for past offsets: `1d`, `-1d` are identical (both mean
  "one day ago"). To mean the future you must write `+1d`.
- `now` and offsets are resolved when the rule is **evaluated** (at each
  collection / Test-rules press), not when the timestamp was captured — a
  `lt now` rule re-checks against the clock on every run.

Units: `s` / `m` / `h` / `d` / `w` / `y` (`m` is minutes; there is no month
unit — a year is 365 days).

> **Caveat:** an offset/`now` rule value is accepted for *any* metric whose
> value has a numeric component — not just `datetime`-cast ones. Typoing `-1d`
> on a numeric rule (e.g. disk %) compares the number against epoch seconds
> (~1.7×10⁹): `lt -1d` then silently matches everything and `gt -1d` nothing,
> with no error reported. Keep datetime rule values on `datetime`-cast metrics;
> use **Test rules** after editing to sanity-check.

## Queries

The admin's nodes table doubles as an ad-hoc SQL console. Queries run against a
temporary wide table, `nodes_wide` — one row per node, with node fields plus a
column per metric name (metric columns that aren't bare SQL identifiers are
inserted double-quoted by the editor's autocomplete). The query bar suggests
columns, the table name, and SQL keywords as you type. You can even omit the
`FROM` clause — `SELECT id WHERE status = 'critical'` gets `FROM nodes_wide`
spliced in automatically. Queries are strictly read-only: only SELECT-style
statements run, enforced by a SQLite authorizer that denies writes, ATTACH,
and anything else.

Queries can be **saved** under a name; saved queries appear in the dashboard's
*views* dropdown and replace the bottom status table with their result set
(re-run on every snapshot poll).

## Layout

```
app/        backend (db, crypto, parser, rules, executor, collector, scheduler,
            mailer, templates, query, main)
admin/      full frontend bundle (index.html, app.css, js/*, vendor/nodegraph.js)
dashboard/  read-only frontend bundle (graph + table, saved-view queries, no editor modules)
designer/   standalone nodegraph playground (no API usage, no persistence; shares the admin clipboard)
data/       SQLite db + keyfile (gitignored — never commit)
```

Each frontend bundle is self-contained and carries its own copy of the
`nodegraph` library under `vendor/`. The three vendor copies are kept identical —
if you change the library, apply the change to `admin/vendor/nodegraph.js`,
`dashboard/vendor/nodegraph.js`, and `designer/vendor/nodegraph.js`. The
frontends only touch the library's public `createGraph()` return surface.

## Notes

- Scripts execute locally on the server host; credentials are injected into the
  child process env (`SM_USER`, `SM_SECRET`) and never logged.
- SMTP is configured in Settings; without a host, alerts are logged instead of
  sent. The SMTP password is write-only — the API never returns it (it comes
  back masked as `***`, which the backend ignores on save).
- The graph layout is the source of truth for node positions/labels; removing a
  node from the canvas deletes its datasets.
- Long table values and card readings get a hover tooltip (scrollable/selectable,
  so long output can be read in full); columns are user-resizable.
- The scheduler can be paused at runtime with the **Scheduler enabled** toggle
  in Settings, independent of per-dataset intervals.
- Environment variables: `SM_DATA_DIR` (data directory),
  `SM_DISABLE_SCHEDULER=1` (start without the background scheduler),
  `SM_ADMIN_DIR` / `SM_DASHBOARD_DIR` / `SM_DESIGNER_DIR` (override the static
  bundle directories). `PORT` is read by `run.sh`, not by the app — without it,
  pass `--port` to uvicorn directly.