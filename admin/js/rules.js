// Rules page — the third dock page (Dataset → Metrics → Rules). Edits one
// metric's rules and email alert. A rule compares the parsed value and assigns
// one of the fixed statuses: good / warning / critical. When no rule matches,
// the metric is "unknown". Rules have no PATCH endpoint, so saving replaces the
// metric's rule set wholesale (delete + recreate) and upserts/deletes the alert.
import { api } from './api.js';
import { state } from './state.js';
import { breadcrumb, esc, toast, RULE_STATUSES } from './util.js';
import {
  scanParams, datasetParamTexts, paramValueMap, missingParams,
  attachParamAutocomplete,
} from './params.js';
import { showTestResult, setRuleLines } from './dockTerminal.js';
import { compare as compareRule } from './rulesEngine.js';

const OPS = [
  ['gt', '>'], ['lt', '<'], ['gte', '≥'], ['lte', '≤'], ['eq', '='], ['ne', '≠'],
  ['contains', 'contains'], ['regex', 'regex'], ['missing', 'is missing'], ['present', 'is present'],
  ['is', 'is'], ['is_not', 'is not'], ['between', 'between'],
];

let draft = null;        // working copy: { rules: [...], alert }
let metric = null;       // the metric row from the snapshot
let dataset = null;      // the dataset row (script/method for test run)
let nodeRef = null;      // the owning node (for [Param] auto-fill)
let ctx = null;          // { go, onSaved } from the panel router
let paramValues = {};    // user-entered [Param] values, keyed by display name

// Decode a stored default trigger_statuses JSON string (from Settings) into an
// array, falling back to ["warning","critical"] when unset or malformed.
function _parseStatusDefault(raw) {
  if (!raw) return ['warning', 'critical'];
  try {
    const p = JSON.parse(raw);
    if (Array.isArray(p) && p.length) return p.map(String);
  } catch { /* fall through */ }
  return ['warning', 'critical'];
}
let lastTest = null;     // parsed value entry from the most recent test run

// All [Param] names in the whole dataset — name, script, every metric's
// name/unit and every non-regex rule value (this metric's draft rules
// included) — mirroring the backend scan and the other dock pages, so
// validation here covers exactly the tokens collection will resolve.
// Metric regexes are excluded (their brackets are regex syntax).
function testParamNames() {
  const all = (dataset && dataset.metrics && dataset.metrics.length) ? dataset.metrics : [metric];
  const metrics = all.map((m) => (m.id === metric.id ? { ...m, rules: draft.rules } : m));
  return scanParams(datasetParamTexts({
    name: dataset && dataset.name, script: dataset && dataset.script, metrics,
  }));
}

// The three assignable statuses (unknown is the fallback, never chosen here).
// Sorted by rank so "warning" — not whichever row happens to come first in the
// snapshot (which is ordered by rank too, but unknown sits at rank 0) — is the
// first option and the preselect for new rules. With the seeded ids that puts
// critical(3), warning(2), good(1): a stray submit lands on warning instead of
// silently flipping every rule to "good".
function assignableLevels() {
  return state.snapshot.status_levels
    .filter((l) => RULE_STATUSES.has(l.name))
    .sort((a, b) => b.rank - a.rank);
}

export function renderRulesView(body, node, ds, metricRow, navCtx) {
  dataset = ds;
  metric = metricRow;
  nodeRef = node;
  ctx = navCtx;
  draft = {
    rules: JSON.parse(JSON.stringify(metric.rules)),
    alert: metric.alert ? JSON.parse(JSON.stringify(metric.alert)) : null,
  };
  paramValues = ds && ds.param_values ? { ...ds.param_values } : {};
  lastTest = null;

  body.innerHTML = `
  <div class="section">
    <h2 class="page-title">${esc(node.label)}</h2>
    ${breadcrumb([
      { label: 'Datasets', nav: `data-nav="node" data-id="${node.id}"` },
      { label: ds.name, nav: `data-nav="dataset" data-ds="${ds.id}"` },
      { label: 'Metrics', nav: `data-nav="metrics" data-ds="${ds.id}"` },
      { label: 'Rules' },
    ])}
    <p class="muted">A rule sets the metric's status when its value matches. Highest priority wins;
      ties go to the worse status. No matching rule → <b>unknown</b>.</p>
    <div class="row"><button id="btnAddRule" class="small">+ Rule</button>
      <button id="btnTestRules" class="small">Test rules</button></div>
    <div class="rule-grid rule-head"><span>When</span><span>Value</span><span></span><span>Status</span><span></span></div>
    <div id="ruleList"></div>
    <div id="alertBox"></div>
    <div class="row" style="margin-top:12px">
      <span style="flex:1"></span>
      <button id="btnSave" class="primary small">Save</button>
    </div>
  </div>`;

  renderRules();
  renderAlert();
  body.querySelector('#btnAddRule').onclick = () => {
    draft.rules.push({ id: null, op: 'gt', value: '', status_level_id: assignableLevels()[0]?.id ?? 1, priority: 0 });
    renderRules();
  };
  body.querySelector('#btnTestRules').onclick = () => testRules();
  body.querySelector('#btnSave').onclick = () => save();
}

function ruleRow(r, i) {
  const levels = assignableLevels();
  const noValue = r.op === 'missing' || r.op === 'present';
  // One line per rule: fixed-column grid (see .rule-grid in app.css) so the
  // selects fill their column instead of wrapping like the old flex row did.
  // missing/present need no operand, so the value cell renders as an empty
  // placeholder span — the field is removed but the grid column (and thus the
  // alignment of every other rule row) is preserved. "between" takes two
  // numbers, hinted via its placeholder.
  const ph = r.op === 'between' ? 'min, max' : 'value';
  return `
  <div class="rule-grid">
    <select data-ri="${i}" data-rulefield="op">${OPS.map(([v, l]) => `<option value="${v}" ${r.op === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
    ${noValue ? '<span></span>' : `<span><input data-ri="${i}" data-rulefield="value" value="${esc(r.value)}" placeholder="${ph}"></span>`}
    <span class="muted">→</span>
    <select data-ri="${i}" data-rulefield="status_level_id">${levels.map((l) => `<option value="${esc(String(l.id))}" ${Number(r.status_level_id) === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
    <button class="small danger" data-ri="${i}" data-delrule>×</button>
  </div>`;
}

function renderRules() {
  const list = document.getElementById('ruleList');
  if (!list) return;
  list.innerHTML = draft.rules.map(ruleRow).join('') || '<p class="muted">No rules. This metric stays unknown.</p>';
  list.querySelectorAll('[data-rulefield]').forEach((el) => {
    el.onchange = () => {
      const r = draft.rules[Number(el.dataset.ri)];
      const field = el.dataset.rulefield;
      // The status select's DOM value is a string; store it as a number so the
      // row re-renders with the right option selected and save() PATCHes an int.
      r[field] = (field === 'status_level_id' || el.type === 'number') ? Number(el.value) : el.value;
      // Changing the operator can toggle the value field (missing/present) or
      // reveal the between hint, so repaint the row list.
      if (el.dataset.rulefield === 'op') { renderRules(); }
    };
  });
  // A rule's threshold can be a [Param] token, resolved at collection time.
  list.querySelectorAll('[data-rulefield="value"]').forEach((el) => attachParamAutocomplete(el, () => {}));
  list.querySelectorAll('[data-delrule]').forEach((el) => {
    el.onclick = () => { draft.rules.splice(Number(el.dataset.ri), 1); renderRules(); };
  });
}

function renderAlert() {
  const box = document.getElementById('alertBox');
  if (!box) return;
  if (!draft.alert) {
    box.innerHTML = `<div class="row" style="margin-top:12px"><button id="btnAddAlert" class="small">+ Email alert</button></div>`;
    box.querySelector('#btnAddAlert').onclick = async () => {
      // Pre-fill from the global defaults (Settings → Email alert defaults) so
      // subject/body arrive as generated name/status templates, still editable.
      let d = {};
      try { d = await api.settings(); } catch { /* fall back to built-ins */ }
      draft.alert = {
        enabled: true,
        recipients: d.alert_default_recipients || '',
        subject: d.alert_default_subject || '{{status}}: {{node.label}} / {{metric.name}}',
        body: d.alert_default_body || '{{node.label}} — metric {{metric.name}} is {{status}} (value={{value}}).',
        cooldown_s: Number(d.alert_default_cooldown_s || 3600),
        only_on_change: true,
        trigger_count: Number(d.alert_default_trigger_count || 1),
        trigger_statuses: _parseStatusDefault(d.alert_default_trigger_statuses),
      };
      renderAlert();
    };
    return;
  }
  const a = draft.alert;
  // All status levels (including unknown) are selectable as streak-qualifying
  // statuses; the stored set decides which are pre-selected.
  const allStatuses = (state.snapshot?.status_levels || []).map((l) => l.name);
  const selStatuses = Array.isArray(a.trigger_statuses) && a.trigger_statuses.length ? a.trigger_statuses : ['warning', 'critical'];
  box.innerHTML = `
    <div class="card" style="margin-top:12px">
      <div class="head"><span class="t">Email alert</span>
        <label class="toggle"><input data-alertfield="enabled" type="checkbox" ${a.enabled ? 'checked' : ''}> enabled</label>
        <label class="toggle"><input data-alertfield="only_on_change" type="checkbox" ${a.only_on_change ? 'checked' : ''}> on change</label>
        <button class="small danger" id="btnDelAlert">Remove</button></div>
      <div class="row"><div style="flex:1"><label class="f">Fire after (runs)</label><input data-alertfield="trigger_count" type="number" min="1" value="${a.trigger_count ?? 1}"></div>
        <div style="flex:2"><label class="f">Qualifying statuses (Ctrl/Cmd-click for multiple)</label>
          <select data-alertfield="trigger_statuses" multiple size="4">${allStatuses.map((s) => `<option value="${esc(s)}" ${selStatuses.includes(s) ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div></div>
      <div class="row"><div style="flex:3"><label class="f">Recipients (comma separated)</label>
        <input data-alertfield="recipients" value="${esc(a.recipients)}"></div>
        <div style="flex:1"><label class="f">Cooldown (s)</label><input data-alertfield="cooldown_s" type="number" value="${a.cooldown_s}"></div></div>
      <label class="f">Subject</label><input data-alertfield="subject" value="${esc(a.subject)}">
      <label class="f">Body</label><textarea data-alertfield="body" style="min-height:48px">${esc(a.body)}</textarea>
    </div>`;
  box.querySelectorAll('[data-alertfield]').forEach((el) => {
    el.onchange = () => {
      if (el.multiple) draft.alert[el.dataset.alertfield] = [...el.selectedOptions].map((o) => o.value);
      else draft.alert[el.dataset.alertfield] = el.type === 'number' ? Number(el.value) : (el.type === 'checkbox' ? el.checked : el.value);
    };
  });
  box.querySelector('#btnDelAlert').onclick = () => { draft.alert = null; renderAlert(); };
}

async function save() {
  try {
    // Rules have no PATCH — replace the whole set for this metric.
    for (const r of metric.rules) await api.deleteRule(r.id);
    for (const r of draft.rules) {
      const saved = await api.createRule(metric.id, { op: r.op, value: r.value, status_level_id: r.status_level_id, priority: r.priority });
      r.id = saved.id;   // keep ids so a second save doesn't orphan/duplicate
    }
    if (draft.alert) await api.upsertAlert(metric.id, draft.alert);
    else if (metric.alert) await api.deleteAlert(metric.id);
    // Reflect the persisted set back into the snapshot's metric so a subsequent
    // test/save starts from saved state. Stay on the rules view (no redirect).
    metric.rules = JSON.parse(JSON.stringify(draft.rules));
    metric.alert = draft.alert ? JSON.parse(JSON.stringify(draft.alert)) : null;
    await ctx.onSaved();
    toast('Saved.');
  } catch (e) { toast(e.message, 'error'); }
}

// Run the dataset script once and evaluate every draft rule against the parsed
// value, showing each rule's result in the bottom terminal. Reuses /api/test/run
// with the raw regex + [Param] values so it matches what collection would do.
async function testRules() {
  // Block the dry-run when any [Param] token is blank — otherwise the server
  // substitutes an empty string and the command runs with a missing value.
  const missing = missingParams(testParamNames(), nodeRef, paramValues);
  if (missing.length) {
    toast('Fill parameter' + (missing.length > 1 ? 's' : '') + ': ' + missing.join(', '), 'error');
    return;
  }
  // A test run proves possession: with a credential attached the secret must
  // be re-entered (the server verifies it matches the stored one).
  let secret = null;
  if (dataset.credential) {
    secret = window.prompt(`Re-enter the secret for credential "${dataset.credential.name}":`);
    if (!secret) { toast('Secret re-entry is required for a test run.', 'error'); return; }
  }
  try {
    const pvals = paramValueMap(nodeRef, paramValues);
    const res = await api.testRun({
      method: dataset.method || 'local',
      credential_id: dataset.credential ? dataset.credential.id : null, secret,
      script: dataset.script,
      metrics: [{ name: metric.name, regex: metric.regex || '', group_index: metric.group_index || 1, cast: metric.cast || 'auto' }],
      node_id: nodeRef ? nodeRef.id : state.selectedId,
      param_values: pvals,
    });
    lastTest = res;
    const entry = (res.parsed || [])[0] || {};
    if (entry.error) { showTestResult(res, 'rules editor'); return; }
    // Evaluate each rule and report which fire, plus the resulting status.
    // Rules that fail to evaluate (bad regex, non-numeric threshold, ...) are
    // listed with their error reason in the terminal's rules block.
    const fired = [];
    const lines = [];
    draft.rules.forEach((r, i) => {
      const { match, error } = compareRule(r.op, r.value, entry);
      if (error) { lines.push(`rule ${i + 1} [${r.op} "${r.value}"] — ${error}`); return; }
      if (!match) return;
      const lvl = state.snapshot.status_levels.find((l) => l.id === Number(r.status_level_id));
      fired.push(lvl ? lvl.name : '?');
    });
    // Worst status among the firing rules (ties → worse), mirroring evaluate_metric.
    let result = 'unknown';
    const order = { unknown: 0, good: 1, warning: 2, critical: 3 };
    for (const f of fired) if ((order[f] ?? 0) > (order[result] ?? 0)) result = f;
    lines.push(`${fired.length ? 'matched ' + fired.join(', ') : 'no rule matched'} · status: ${result}`);
    setRuleLines(lines);
    showTestResult({ ...res, error: res.ok ? null : res.error }, 'rules editor');
  } catch (e) {
    setRuleLines([]);
    showTestResult({ ok: false, error: e.message, raw: '', parsed: [] }, 'rules editor');
  }
}
