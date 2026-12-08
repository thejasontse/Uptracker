// nodegraph designer — a standalone playground for the nodegraph.js library.
//
// This bundle carries an UNMODIFIED copy of vendor/nodegraph.js and boots it on
// an empty canvas with every editing feature enabled: create/drag/resize/delete
// nodes, connect ports, groups, params, edge labels, undo/redo, theming, and
// the library's own context menu. There is no Uptracker data, no API usage, and
// no server persistence — work stays in the browser tab. The context menu is
// the whole interface: double-click the canvas for Export/Import JSON (and PDF),
// fit/reset view, and theming.
//
// In addition, Ctrl/Cmd+C and Ctrl/Cmd+V mirror the selection into the SYSTEM
// clipboard (tagged JSON envelope), so a selection can travel between
// Uptracker instances (designer ⇄ admin). The library's own per-tab copy buffer
// and key handling are untouched — see the admin/js/graph.js clipboard section
// for the shared rationale; the vendor library is never modified.
import { createGraph, copySelection, pasteSnapshot, nodeWidth, nodeHeight } from '../vendor/nodegraph.js';

const EMPTY_MODEL = { version: 1, nodes: [], edges: [], groups: [] };

const canvas = document.getElementById('canvas');
const graph = createGraph(canvas);
canvas.dataset.ready = '1';
graph.importJSON(EMPTY_MODEL);

// --- cross-instance copy/paste ---
// Kept byte-compatible with the admin clipboard (admin/js/graph.js): same
// envelope kind/version and same localStorage key, so a selection copied in one
// instance pastes in the other. See that file for the full rationale.

const COPY_CLIPBOARD_KIND = 'uptracker-nodegraph-copy';
const CLIP_STORAGE_KEY = 'sm_graph_clipboard';

// Envelope this tab published most recently: recognises our own copy, so the
// library keeps handling same-tab paste and we only serve other instances.
let lastOwnEnvelope = null;

const serializeCopy = (snapshot) =>
  JSON.stringify({ kind: COPY_CLIPBOARD_KIND, version: 1, snapshot });

const isTextField = (el) =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

// Same-origin fallback channel (works with no permissions, on plain-HTTP LAN /
// proxied URLs where the async system clipboard is unavailable).
function writeLocalChannel(text) {
  try {
    localStorage.setItem(CLIP_STORAGE_KEY, JSON.stringify({ at: Date.now(), text }));
    return true;
  } catch (e) {
    console.warn('graph copy: local channel write failed', e);
    return false;
  }
}

function readLocalChannel() {
  try {
    const raw = localStorage.getItem(CLIP_STORAGE_KEY);
    if (!raw) return '';
    const rec = JSON.parse(raw);
    return rec && typeof rec.text === 'string' ? rec.text : '';
  } catch (e) {
    console.warn('graph copy: local channel read failed', e);
    return '';
  }
}

// Write the system clipboard; returns false when both paths fail (never throws).
async function writeSystemClipboard(text) {
  try {
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    console.warn('graph copy: navigator.clipboard failed, trying execCommand', e);
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { console.warn('graph copy: execCommand failed', e); }
  ta.remove();
  return ok;
}

// Publish the current selection on both channels. The library's own "Copied N
// nodes" toast covers success; a degraded copy is reported ~80 ms later so it
// lands after that message instead of being silently swallowed with it.
// Selection is read from the rendered DOM — createGraph() does not expose
// getSelectedNodes()/getSelectedGroups() publicly (they are internal), so
// calling them throws and the browser swallows it. Same trick the dashboard uses.
function selectedIdsFromDom() {
  const nodeIds = new Set();
  const groupIds = new Set();
  canvas.querySelectorAll('g.ng-node.ng-selected').forEach((el) => nodeIds.add(el.getAttribute('data-node')));
  canvas.querySelectorAll('g.ng-group.ng-selected').forEach((el) => groupIds.add(el.getAttribute('data-group')));
  return { nodeIds, groupIds };
}

function copySelectionToSystem() {
  const { nodeIds, groupIds } = selectedIdsFromDom();
  if (!nodeIds.size && !groupIds.size) return false; // matches the library's own guard
  try {
    const model = { nodes: graph.getNodes(), edges: graph.getEdges(), groups: graph.getGroups() };
    const envelope = serializeCopy(copySelection(model, nodeIds, groupIds));
    lastOwnEnvelope = envelope;
    const localOk = writeLocalChannel(envelope);
    writeSystemClipboard(envelope).then((sysOk) => {
      if (sysOk && localOk) return;
      const bits = [];
      if (!sysOk) bits.push('system clipboard unavailable');
      if (!localOk) bits.push('local channel unavailable');
      setTimeout(() => toast(`Copied, but ${bits.join(' and ')}`), 80);
    });
    return true;
  } catch (err) { // never let a publish failure look like a successful copy
    console.error('graph copy failed', err);
    setTimeout(() => toast(`Copy failed: ${err.message}`), 80);
    return false;
  }
}

// Minimal toast (the designer bundle has no shared util module).
let toastEl = null;
let toastTimer = null;
function toast(msg) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
      'background:#222;color:#fff;padding:6px 14px;border-radius:6px;' +
      'font:13px system-ui;opacity:0;transition:opacity .2s;pointer-events:none;z-index:10';
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 2000);
}

// Graph-space translation moving `snapshot`'s bounding box onto the centre of
// the visible canvas; { dx: 0, dy: 0 } when empty or unmeasurable.
function centerOffset(snapshot) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  const grow = (x, y) => { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; };
  for (const n of snapshot.nodes) {
    grow(n.x || 0, n.y || 0);
    grow((n.x || 0) + nodeWidth(n), (n.y || 0) + nodeHeight(n));
  }
  for (const g of snapshot.groups) {
    grow(Number(g.x) || 0, Number(g.y) || 0);
    grow((Number(g.x) || 0) + Number(g.w), (Number(g.y) || 0) + Number(g.h));
  }
  const svg = canvas.querySelector('.ng-svg');
  if (!Number.isFinite(x0) || !svg) return { dx: 0, dy: 0 };
  // Screen→graph by hand (the library's screenToGraph is internal; the viewport
  // transform it inverts is public via graph.view).
  const r = svg.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return { dx: 0, dy: 0 }; // hidden/unlaid-out canvas
  const v = graph.view || { x: 0, y: 0, scale: 1 };
  const s = v.scale || 1;
  const cx = (r.width / 2 - v.x) / s;
  const cy = (r.height / 2 - v.y) / s;
  return { dx: cx - (x0 + x1) / 2, dy: cy - (y0 + y1) / 2 };
}

// Insert `snapshot` centred in the visible canvas, with fresh ids (pasteSnapshot
// mints them), committed through the public importJSON() so the library
// validates, records one undo step, and re-renders.
function pasteAtViewportCenter(snapshot) {
  for (const n of snapshot.nodes) delete n.color; // status colours never travel
  const { dx, dy } = centerOffset(snapshot);
  const model = JSON.parse(graph.exportJSON());
  const edgesBefore = model.edges.length;
  pasteSnapshot(model, snapshot, dx, dy);
  graph.importJSON(JSON.stringify(model));
  return { nodes: snapshot.nodes.length, edges: model.edges.length - edgesBefore };
}

// Insert an envelope found in `text` at the view centre with fresh ids.
// Returns false when the text is not one of ours (foreign text is left alone).
function pasteEnvelope(text, from) {
  const snap = readSnapshot(text);
  if (!snap) return false;
  try {
    const { nodes, edges } = pasteAtViewportCenter(snap);
    toast(`Pasted ${nodes} node${nodes === 1 ? '' : 's'}${edges ? ` + ${edges} edge${edges === 1 ? '' : 's'}` : ''} from ${from}`);
  } catch (err) {
    console.error('graph paste failed', err);
    toast(`Paste failed: ${err.message}`);
  }
  return true;
}

// Validate envelope text into a paste snapshot (null when unrecognised).
function readSnapshot(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  const snap = doc && doc.kind === COPY_CLIPBOARD_KIND ? doc.snapshot : null;
  if (!snap || !Array.isArray(snap.nodes) || !Array.isArray(snap.edges) ||
      !snap.nodes.every((n) => n && n.id && Array.isArray(n.params))) return null;
  return { nodes: snap.nodes, edges: snap.edges, groups: Array.isArray(snap.groups) ? snap.groups : [] };
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'c' && !isTextField(document.activeElement)) {
    // Claim the default action when we have a payload, so the browser's own copy
    // of the empty document selection can't land on the clipboard instead of our
    // async write. Never stopPropagation: the library's handler still runs.
    if (copySelectionToSystem()) e.preventDefault();
  }
}, true);

// Cross-instance paste, driven by keydown rather than the paste event: some
// browsers/WM setups deliver neither reliably, and the shared channel needs no
// permission. Capture phase beats the library's bubble-phase window handler;
// our OWN last copy is skipped so same-tab paste stays with the library.
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'v') return;
  if (isTextField(document.activeElement)) return;
  const text = readLocalChannel();
  if (!text || text === lastOwnEnvelope) return;
  e.preventDefault();   // also suppresses the browser's subsequent paste event
  e.stopPropagation();  // keep the library's own buffer paste from doubling up
  pasteEnvelope(text, 'another instance');
}, true);

// System-clipboard paste: content copied by ANOTHER browser or app (our own
// copies arrive via the shared channel above; in-tab copies stay with the library).
document.addEventListener('paste', (e) => {
  if (isTextField(e.target) || isTextField(document.activeElement)) return;
  if (!pasteEnvelope((e.clipboardData && e.clipboardData.getData('text')) || '', 'clipboard')) return;
  e.preventDefault();
}, true);