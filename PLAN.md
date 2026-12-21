# Plan: Parameter fields for every bracketed token + kill stale/missing param fields

## Goal & Scope
- **Objective**: Every `[token]` in a dataset's script/name/metrics/rules reliably
  generates a parameter field (auto-populated with the literal `[token]` default, as
  today), fields disappear when their source text is removed, and the scan scope is
  identical across the Dataset/Metrics/Rules pages and the backend so persisted
  `param_values` never drift.
- **Branch**: `fix/param-token-fields`
- **Root causes (verified by probe)**:
  1. `isParamName` (admin/js/params.js) / `is_param_name` (app/templates.py) reject
     lower-case single words — `[pubkey_path]`, `[pubkeypath]` produce no field while
     `[Pubkey Path]` does. This is the "inconsistent field" symptom.
  2. The dataset editor's Parameters section scans hidden sources (template-provided
     metric name/regex/unit, rule values, dataset name) that are not visible on the
     page — clearing the script leaves fields whose tokens live there, which reads as
     a "stale field for code that no longer exists".
  3. Scan scopes diverge per page: `editor.js draftParamNames()` = name+script+all
     metrics+rules (matches backend `_dataset_param_texts`); `metrics.js
     draftParamNames()` = script+metric fields only (**no rule values**); `rules.js
     testParamNames()` = script+this metric's regex+rule values only. Saving on the
     Metrics page therefore drops `param_values` entries for rule-only tokens.
- **Out of Scope**:
  - Adding parameter *inputs* to the Metrics/Rules pages (they validate via
    `missingParams` and the Dataset editor renders the inputs for all tokens —
    including rule tokens — so filling happens there).
  - Token-regex changes: `[1]`, `[ -f x ]`, `[[ ]]`, `[0-9]` stay literal (the regex
    requires a leading letter + word-ish chars; bash/regex idioms must not become
    parameters).
  - `{{node.*}}` mustache rendering, credential guard, schedule UI.
  - `*/vendor/*` files.

## Codebase Context
- **Key Files**:
  - `admin/js/params.js` — shared param helpers: `PARAM_RE_SRC`, `isParamName`,
    `scanParams`, `paramDefault`, `paintParamFields`, `customParamValues`,
    `missingParams`. Primary change site (relax the name gate; add a shared
    whole-dataset scan helper).
  - `app/templates.py` — backend mirror: `_PARAM`, `is_param_name`, `extract_params`,
    `render_params`, `_dataset_param_texts`, `apply_dataset_template` (its
    "missing parameters" ValueError becomes stricter once the gate is relaxed — see
    Risks).
  - `admin/js/editor.js` — `draftParamNames()`, `refreshParams()`,
    `paramValuesPayload()`, `saveAsTemplate()`. Annotate field sources (Phase 2).
  - `admin/js/metrics.js` — `draftParamNames()` (missing rule values), save path
    persists `param_values` filtered by that narrower list.
  - `admin/js/rules.js` — `testParamNames()` (missing metric name/unit + sibling
    metrics); does not persist `param_values` (server preserves when omitted —
    `app/main.py:599-605` — so no change needed there).
  - `app/collector.py` — `_param_values` / `render_params` at execution time;
    unknown tokens are left untouched, so the relaxation is execution-safe.
- **Patterns & Constraints**:
  - Every behavior in `params.js` has a Python mirror in `templates.py` ("mirrors
    app/templates.py" — keep them in lockstep, comments included).
  - Literal `[Name]` default = "not a real parameter, keep the brackets" (awk/bash
    and PowerShell idioms); `customParamValues`/`strip_self_referential` already
    treat self-referential values deliberately.
  - No test suite in repo (removed in `d765577`); verification is `node --check`,
    Python probe snippets, and the manual checklist below.

## Implementation Phases

### Phase 1: Recognize every bracketed token (JS + Python mirrors)
- [x] **Task 1.1**: Relax `isParamName` in `admin/js/params.js` to accept every
      token matched by `PARAM_RE_SRC` (leading letter, word-ish chars incl. `_`).
      Keep `KNOWN_PARAM_KEYS` semantics untouched (the "(from node)" tag, live
      resolution, and persistence skip). Update the module comments that claim
      lower-case single words stay literal.
- [x] **Task 1.2**: Mirror in `app/templates.py`: `is_param_name` → accept all
      `_PARAM` matches; update `extract_params` / `render_params` /
      `is_param_name` docstrings (they currently promise `[a-z]`-style skipping).
      *(Depends on 1.1 — same semantic change, land together.)*
- [x] **Task 1.3**: Backend regression guard for `apply_dataset_template`: with the
      relaxed gate, bundled templates like WinOS Disks (`[math]::Round`) now count
      `[math]` as a required parameter and the endpoint would raise "missing
      parameters: math". Change the missing-parameter policy to fill the literal
      `[Name]` default (matching the admin UI's documented default) instead of
      raising, OR keep the raise but pre-seed literals — decide in implementation,
      prefer literal-fill for UI/API parity. Add a probe proving
      `apply_dataset_template` succeeds on the seeded WinOS templates.
      *(Depends on 1.2.)*
- **Milestone Commit**: `fix(params): treat every bracketed token as a parameter field`

### Phase 2: Fields track their real sources (no phantom "stale" fields)
- [x] **Task 2.1**: Reproduce precisely: save a template whose token lives only in
      (a) the script, (b) the dataset name, (c) a metric regex, (d) a rule value;
      apply each; clear the script; record which fields persist. Expected: (a)
      disappears, (b/c/d) persist because their source is off-page. This confirms
      the mechanism before changing anything.
- [x] **Task 2.2**: In `admin/js/params.js` `paintParamFields`, annotate each field
      with the source(s) of its token — e.g. a muted suffix `in script`,
      `in dataset name`, `in metric "Disk (C) Used"`, `in rule value` — computed by
      a new `paramSources(names, draft)` helper in `editor.js` (or params.js if
      shared). A field whose token exists nowhere is never rendered (already true —
      keep it that way). This turns "stale field" into "field with a visible
      source", and deleting the source still removes the field on the next
      `refreshParams()`.
- [x] **Task 2.3**: Verify the persist side stays clean: after removing a token's
      last source and saving, `customParamValues` (filtered by current names) drops
      the entry from `param_values` — probe via the editor Save → re-open cycle.
      *(Depends on 2.1, 2.2.)*
- **Milestone Commit**: `fix(admin): show parameter field sources; no phantom fields`

### Phase 3: One scan scope everywhere
- [x] **Task 3.1**: Add a shared `datasetParamTexts({ name, script, metrics })`
      helper in `admin/js/params.js` that mirrors backend
      `templates._dataset_param_texts` exactly (name, script, every metric
      name/regex/unit, every rule value).
- [x] **Task 3.2**: Switch `editor.js draftParamNames()`, `metrics.js
      draftParamNames()`, and `rules.js testParamNames()` to the shared helper
      (rules.js scans the whole dataset, not just the current metric — matching
      what collection will resolve). `[Parallelizable]` with 3.3.
- [x] **Task 3.3**: Metrics-page save now persists `param_values` for rule-only
      tokens too (the filter list widened) — confirm no entries are lost when
      saving from Metrics after entering values on the Dataset page, and that the
      Rules page still never clobbers `param_values` (it omits the field; server
      preserves). *(Depends on 3.1, 3.2.)*
- **Milestone Commit**: `fix(admin): unify [Param] scan scope across editor pages`

### Phase 4: Verification & cleanup
- [x] **Task 4.1**: `node --check` all touched JS; Python probe:
      `extract_params("[pubkey_path] [Pubkey Path] [math]::Round [1] [ -f x ] [[ ]]")`
      → first two + `math`; literals untouched. `render_params` identity-check for
      literal-default values.
- [x] **Task 4.2**: Manual checklist (below) + update README's parameter section if
      it documents the Title-Case rule (grep first).
- **Milestone Commit**: none expected (verification only)

## Risks & Edge Cases
- **Risk**: PowerShell/regex idioms (`[math]`, `[abc]+`) now render parameter
  fields. → **Mitigation**: accepted by the user — the literal `[math]` default is
  an identity substitution, so saved scripts and collection are unchanged; the
  source annotation (Phase 2) makes the noise self-explanatory.
- **Risk**: `apply_dataset_template` API starts raising "missing parameters" for
  previously-literal tokens. → **Mitigation**: Task 1.3 (literal-fill policy) +
  probe against seeded bundled templates.
- **Risk**: A script genuinely means `[abc]` as a regex class AND the user once
  typed a real value for `abc` — substitution would now hit it. → **Mitigation**:
  values are only persisted for tokens present in the draft, and the field is
  visible/annotated; worst case is user-correctable. Documented in the field
  placeholder ("leave as [Name] if not a parameter").
- **Risk**: JS/Python mirrors drift again. → **Mitigation**: both relaxed in the
  same milestone with matching comment updates; probe in Task 4.1 covers both.
- **Risk**: `paramValues` in-memory seeding (`paintParamFields` writes literals
  into it) persists tokens the user never touched. → **Mitigation**: already
  filtered by `customParamValues` on save; Task 2.3 proves the remove-token path.

## Verification Checklist
- [x] `node --check admin/js/params.js admin/js/editor.js admin/js/metrics.js admin/js/rules.js`
- [x] Python probe: `[pubkey_path]`, `[pubkeypath]`, `[Pubkey Path]` → fields;
      `[1]`, `[ -f x ]`, `[[ ]]`, `[0-9]` → never fields (JS `scanParams` and Py
      `extract_params` agree — both probe suites pass, 10/10 cases each).
- [ ] Apply a template with a script-only token → clear script → its field
      disappears immediately (no re-render needed).
- [ ] Apply a template with a token in a metric regex / rule value → field shows
      its source annotation; removing that text (via Metrics/Rules pages) removes
      the field on return to the Dataset page.
- [x] Enter a value for a rule-only token on the Dataset page → Save on the Metrics
      page → value survives in `param_values` (regression: previously dropped) —
      proven by old-vs-new scope probe: old `{}` (dropped), new `{"Threshold":"80"}`.
- [ ] Bundled WinOS Disks template: apply → `[math]` field present with literal
      default → save succeeds → collected script still contains `[math]::Round`
      verbatim; `ping -4 -n 1 [label]` still prefills from the node label.
- [x] `git diff --stat` shows no vendor/designer changes.
- [ ] Remaining: one real-browser smoke pass (apply a template, clear the
      script, watch the annotated fields disappear) — logic proven by probes,
      UI not driven headlessly.

## PR Summary Draft
- **Title**: `fix(params): field for every bracketed token; source-annotated, drift-free param fields`
- **Summary**:
  - Lower-case tokens like `[pubkey_path]` now generate parameter fields (previously
    only Title Case / multi-word / known keys did) — client and backend mirrors
    changed in lockstep, with the template-apply missing-param policy aligned to the
    literal-default UX.
  - Parameter fields now show where each token lives (script / name / metric / rule),
    so fields sourced from template-provided metrics or rules no longer look stale
    when the script is cleared.
  - Dataset/Metrics/Rules pages share one scan scope mirroring the backend, fixing
    `param_values` entries being dropped when saving from the Metrics page.
