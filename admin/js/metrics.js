// Metrics page — the second dock page (Dataset → Metrics → Rules). Lists the
// dataset's metrics as editable cards. Each metric can jump to its own Rules
// page. "Test run" re-runs the dataset's script and shows each metric's parsed
// value inline. Saving diff-syncs metric fields via the per-metric API.
import { api } from './api.js';
import { state } from './state.js';
import { breadcrumb, esc, toast } from './util.js';
import {
  scanParams, datasetParamTexts, missingParams, customParamValues,
  attachParamAutocomplete,
} from './params.js';
import { showTestResult } from './dockTerminal.js';

let draft = null;        // working copy of the dataset's metrics
let original = null;     // snapshot metrics at load (for the diff)
let dataset = null;      // the dataset row (script/method for test run)
let nodeRef = null;      // the owning node (for [Param] auto-fill)
let ctx = null;          // { go, onSaved } from the panel router
let lastTest = null;     // { [metricName]: parsedEntry } from the most recent test run
let paramValues = {};    // user-entered [Param] values, keyed by display name

// All [Param] names referenced across the dataset: name + script plus every
// metric name/unit AND non-regex rule value — the same scope the backend scans
// (templates._dataset_param_texts) and the dataset editor uses, so saving here
// can't drop param_values for rule-only tokens. Metric regexes are excluded
// (their brackets are regex syntax). The draft metrics carry any unsaved
// edits (including their rules) into the scan.
function draftParamNames() {
  return scanParams(datasetParamTexts({
    name: dataset && dataset.name, script: dataset && dataset.script, metrics: draft,
  }));
}

export function renderMetricsView(body, node, ds, navCtx) {
  dataset = ds;
  nodeRef = node;
  ctx = navCtx;
  original = JSON.parse(JSON.stringify(ds.metrics));
  draft = JSON.parse(JSON.stringify(ds.metrics));
  lastTest = null;
  paramValues = ds && ds.param_values ? { ...ds.param_values } : {};

  body.innerHTML = `
  <div class="section">
    <h2 class="page-title">${esc(node.label)}</h2>
    ${breadcrumb([
      { label: 'Datasets', nav: `data-nav="node" data-id="${node.id}"` },
      { label: ds.name, nav: `data-nav="dataset" data-ds="${ds.id}"` },
      { label: 'Metrics' },
    ])}
    <p class="muted">Each metric mines the dataset's raw output with a regex capture group.
      Add rules to a metric to turn its value into a status.</p>
    <div class="row"><button id="btnNewMetric" class="small">+ Metric</button>
      <button id="btnTest" class="small solid-grey">Test run</button></div>
    <div id="metricList"></div>
    <div class="row" style="margin-top:12px">
      <span style="flex:1"></span>
      <button id="btnSave" class="primary small">Save</button>
    </div>
  </div>`;

  renderMetrics();
  body.querySelector('#btnNewMetric').onclick = () => {
    draft.push({ id: null, name: 'metric', regex: 'value=(\\d+)', group_index: 1, cast: 'auto', unit: '', rules: [], alert: null });
    renderMetrics();
  };
  body.querySelector('#btnTest').onclick = () => testRun();
  body.querySelector('#btnSave').onclick = async () => {
    try {
      // Saving also PATCHes the dataset, and a credential-bound dataset
      // requires the secret on every save (server-verified, never overwritten).
      // Prompt before touching anything so a cancel saves nothing.
      let saveSecret = null;
      if (dataset.credential) {
        saveSecret = window.prompt(`Re-enter the secret for credential "${dataset.credential.name}" to save:`);
        if (!saveSecret) { toast('Secret re-entry is required to save.', 'error'); return; }
      }
      await save();
      // Persist the [Param] values alongside the metrics so they survive a
      // reload and are used by scheduled collection. Only custom tokens are
      // stored — node-derived params ([label], etc.) resolve live from the node
      // at execution time, so saving them would shadow the current node value.
      // Send the full dataset fields (patch replaces them) with param_values added.
      const persistParams = customParamValues(draftParamNames(), paramValues);
      await api.patchDataset(dataset.id, {
        name: dataset.name, method: dataset.method, script: dataset.script,
        timeout_s: dataset.timeout_s, interval_s: dataset.interval_s,
        enabled: dataset.enabled, credential_id: dataset.credential ? dataset.credential.id : null,
        param_values: persistParams, secret: saveSecret,
      });
      dataset.param_values = { ...persistParams };
      await ctx.onSaved(); toast('Saved.');
    }
    catch (e) { toast(e.message, 'error'); }
  };
}

function metricCard(m, i) {
  const t = lastTest && lastTest[m.name];
  const testVal = t
    ? (t.error ? `<span class="err">${esc(t.error)}</span>` : `<b>${esc(t.txt ?? t.num ?? '—')}</b>${esc(m.unit || '')}`)
    : '';
  const testLine = t ? `<div class="kv kv-left"><span class="k">Test result = </span><span>${testVal}</span></div>` : '';
  const ruleCount = m.rules.length;
  return `
  <div class="card">
    <div class="head"><span class="t">${esc(m.name)}</span>
      <span class="muted">${ruleCount ? ruleCount + ' rule' + (ruleCount > 1 ? 's' : '') : 'no rules'}</span>
      <button class="small" data-mi="${i}" data-rules>Add Rules →</button>
      <button class="small danger" data-mi="${i}" data-del>×</button></div>
    <div class="row" style="align-items:flex-start">
      <div style="flex:2"><label class="f">Name</label><input data-mi="${i}" data-field="name" value="${esc(m.name)}" placeholder="name"></div>
      <div style="flex:3"><label class="f">Regex</label><input data-mi="${i}" data-field="regex" value="${esc(m.regex)}" placeholder="regex"></div>
      <div style="width:80px"><label class="f">Cast</label><select data-mi="${i}" data-field="cast">${['auto', 'int', 'float', 'str', 'bool', 'datetime'].map((c) => `<option ${m.cast === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
      <div style="width:70px"><label class="f">Unit</label><input data-mi="${i}" data-field="unit" value="${esc(m.unit)}" placeholder="unit"></div>
    </div>
    ${testLine}
  </div>`;
}

function renderMetrics() {
  const list = document.getElementById('metricList');
  if (!list) return;
  list.innerHTML = draft.map(metricCard).join('') || '<p class="muted">No metrics yet. Add one.</p>';
  list.querySelectorAll('[data-field]').forEach((el) => {
    el.onchange = () => { draft[Number(el.dataset.mi)][el.dataset.field] = el.type === 'number' ? Number(el.value) : el.value; };
  });
  // [Param] autocomplete on the free-text fields; picking a token inserts it.
  list.querySelectorAll('[data-field="name"], [data-field="regex"], [data-field="unit"]').forEach((el) => {
    attachParamAutocomplete(el, () => {});
  });
  list.querySelectorAll('[data-del]').forEach((el) => { el.onclick = () => { draft.splice(Number(el.dataset.mi), 1); renderMetrics(); }; });
  list.querySelectorAll('[data-rules]').forEach((el) => {
    el.onclick = async () => {
      const mi = Number(el.dataset.mi);
      try {
        await save();          // persist the metric (and any edits) so it has an id
        const mid = draft[mi].id;
        await ctx.onSaved();   // refresh the snapshot so the rules route can find it
        ctx.go({ view: 'rules', dsId: dataset.id, metricId: mid, nodeId: state.selectedId });
      } catch (e) { toast(e.message, 'error'); }
    };
  });
}

async function testRun() {
  // Block a dry-run when any [Param] token is blank — otherwise the server
  // substitutes an empty string and the command runs with a missing value.
  const missing = missingParams(draftParamNames(), nodeRef, paramValues);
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
  // The dry-run endpoint resolves [Param] tokens server-side (node-derived
  // params + the values entered here), so send the raw script/regex as stored.
  // Results go to the fixed terminal at the bottom of the dock.
  try {
    const res = await api.testRun({
      method: dataset.method, script: dataset.script, timeout_s: dataset.timeout_s,
      credential_id: dataset.credential ? dataset.credential.id : null, secret,
      node_id: nodeRef ? nodeRef.id : state.selectedId, param_values: paramValues,
      metrics: draft.map((m) => ({ name: m.name, regex: m.regex, group_index: m.group_index, cast: m.cast })),
    });
    lastTest = {};
    for (const p of (res.parsed || [])) lastTest[p.name] = p;
    renderMetrics();
    showTestResult(res, 'metrics editor');
  } catch (e) {
    showTestResult({ ok: false, error: e.message, raw: '', parsed: [] }, 'metrics editor');
  }
}

// Diff-sync metric fields between the snapshot and the draft. Rules/alerts are
// owned by the Rules page and are left untouched here. On success, `original`
// is refreshed to the persisted draft so a later save diffs against real ids.
async function save() {
  for (const m of original) {
    if (!draft.some((x) => x.id === m.id)) await api.deleteMetric(m.id);
  }
  for (const m of draft) {
    const body = { name: m.name, regex: m.regex, group_index: m.group_index, cast: m.cast, unit: m.unit };
    if (!m.id) m.id = (await api.createMetric(dataset.id, body)).id;
    else await api.patchMetric(m.id, body);
  }
  original = JSON.parse(JSON.stringify(draft));
}
