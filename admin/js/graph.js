// nodegraph integration. Owns the editor instance, syncs layout to the server,
// paints status colors, mirrors the dark theme, and reports node selection.
//
// Persistence: the library exposes no change event, and some actions (e.g.
// right-click "Add node here") mutate the model internally without going
// through the public API. So instead of wrapping mutators we observe the DOM
// the renderer rebuilds and persist whenever the serialized model actually
// differs from the last save. Status colors are stripped from the serialized
// model before diffing/saving — they are derived from monitoring state, not
// part of the layout, so painting never triggers a save.
import { createGraph, copySelection, pasteSnapshot, nodeWidth, nodeHeight } from '../vendor/nodegraph.js';
import { api } from './api.js';
import { attachPathLinks } from './nodeLinks.js';
import { toast } from './util.js';

let graph = null;
let containerEl = null;
let dirtyTimer = null;
let lastSaved = '';
let onFlushedCb = null;
const statusColors = new Map(); // nodeId -> color currently applied

// Drop status colours from a model, in place. The ONE colour-stripping rule:
// colours are derived from monitoring state, so painting never dirties the
// layout and nothing status-derived is ever stored or copied between instances.
export function stripLayoutColors(m) {
  for (const n of m.nodes || []) delete n.color;
  return m;
}

// The layout exactly as we persist it: exportJSON minus node status colors.
export function serializeLayout() {
  return JSON.stringify(stripLayoutColors(JSON.parse(graph.exportJSON())));
}
const canonical = serializeLayout;

function scheduleFlush() {
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(flushNow, 600);
}

// Persist the layout immediately if it changed. Exported so the panel can
// ensure a just-added node exists as a DB row before PATCHing it.
export async function flushNow() {
  clearTimeout(dirtyTimer);
  if (!graph) return;
  const json = canonical();
  if (json === lastSaved) return;
  try {
    await api.putGraph(JSON.parse(json));
    lastSaved = json;
    if (onFlushedCb) await onFlushedCb();
  } catch (e) { console.error('graph save failed', e); }
}

// Called after a successful layout save (to refresh nodes/table).
export function setOnFlushed(cb) { onFlushedCb = cb; }

export function initGraph(container, onSelect) {
  graph = createGraph(container);
  containerEl = container;
  attachPathLinks(container); // http(s) network paths become clickable labels

  // Cross-instance copy/paste (system clipboard + same-origin channel) — see
  // the clipboard section at the bottom of this file. Both keydown listeners run
  // in the capture phase so they act before the library's own window handlers;
  // the paste listener sits on document capture because Ctrl/Cmd+V is only
  // preventDefault-ed by the library when its internal buffer holds something.
  window.addEventListener('keydown', onCopyKeydown, true);
  window.addEventListener('keydown', onPasteKeydown, true);
  document.addEventListener('paste', onPasteEvent, true);

  // Persist whenever the rendered model changed (see note above).
  new MutationObserver(scheduleFlush).observe(container, { childList: true, subtree: true });

  // Mirror the graph's dark theme onto <html> so the whole page follows
  // (the library toggles `dark` on the container from its context menu), and
  // persist the choice to the global `theme` setting so it survives a reload.
  // `lastTheme` is seeded with the current state so the initial sync (and the
  // one-time `ng-graph` class add) never writes a redundant value.
  let lastTheme = container.classList.contains('dark') ? 'dark' : 'light';
  const syncTheme = () => {
    const dark = container.classList.contains('dark');
    document.documentElement.classList.toggle('dark', dark);
    const theme = dark ? 'dark' : 'light';
    if (theme !== lastTheme) {
      lastTheme = theme;
      api.putSettings({ theme }).catch((e) => console.error('theme save failed', e));
    }
  };
  new MutationObserver(syncTheme).observe(container, { attributes: true, attributeFilter: ['class'] });
  syncTheme();

  // Selection: capture-phase pointerdown fires BEFORE the library's own
  // pointerdown handler (which may re-render and detach the pressed element,
  // so by `click` time e.target is the SVG root and closest('[data-node]')
  // is null). Read the node here while the DOM is intact.
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;              // right button: context menu; middle: pan
    if (e.target.closest('.ng-menu')) return; // clicking a context-menu item keeps selection
    const nodeEl = e.target.closest('[data-node]');
    onSelect(nodeEl ? nodeEl.getAttribute('data-node') : null);
  }, true);

  return graph;
}

export function loadGraph(model) {
  graph.importJSON(model); // importJSON accepts an object directly
  lastSaved = canonical();
}

// --- system-clipboard mirror (cross-instance copy/paste) ---
// The library's own copy/paste buffer is per-tab (in-memory inside
// createGraph), so a selection can't travel between Uptracker instances.
// These helpers mirror Ctrl/Cmd+C selections into the system clipboard as a
// tagged JSON envelope, and turn a paste event carrying such an envelope (or a
// plain graph.json export) into an in-graph paste. The vendor library is never
// modified: everything reuses its exported pure helpers (copySelection /
// pasteSnapshot) and the public importJSON() for validation, history, and
// re-render.

const COPY_CLIPBOARD_KIND = 'uptracker-nodegraph-copy';

function serializeCopy(snapshot) {
  return JSON.stringify({ kind: COPY_CLIPBOARD_KIND, version: 1, snapshot });
}

// Parse clipboard/file text (or an already-parsed object): accepts the copy
// envelope or a full graph export ({ version, nodes, edges, groups }).
// Returns a { nodes, edges, groups } snapshot, or null when unrecognised.
export function parseCopy(text) {
  let doc;
  try { doc = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  if (!doc || typeof doc !== 'object') return null;
  const snap = doc.kind === COPY_CLIPBOARD_KIND ? doc.snapshot : doc;
  if (!snap || !Array.isArray(snap.nodes) || !Array.isArray(snap.edges)) return null;
  const groups = Array.isArray(snap.groups) ? snap.groups : [];
  // Light shape checks — pasteSnapshot() reads these fields directly. Deeper
  // validation happens in importJSON() before anything is committed.
  if (!snap.nodes.every((n) => n && n.id && Array.isArray(n.params))) return null;
  if (!groups.every((g) => g && Number.isFinite(Number(g.w)) && Number.isFinite(Number(g.h)))) return null;
  return { nodes: snap.nodes, edges: snap.edges, groups };
}

// Same-origin fallback channel. /admin, /dashboard and /designer are served by
// one app (same origin), so a localStorage entry reaches every instance with no
// permissions and works on plain-HTTP LAN / proxied URLs where the async system
// clipboard is unavailable. The system clipboard remains the primary leg (it can
// also cross browsers and machines); this one makes designer ⇄ admin transfers
// deterministic.
const CLIP_STORAGE_KEY = 'sm_graph_clipboard';

// Envelope this tab published most recently: recognises our own copy, so the
// library keeps handling same-tab paste and we only serve other instances.
let lastOwnEnvelope = null;

function writeLocalChannel(text) {
  try {
    localStorage.setItem(CLIP_STORAGE_KEY, JSON.stringify({ at: Date.now(), text }));
    return true;
  } catch (e) { // quota exceeded / storage disabled (private mode)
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

// Write the system clipboard; returns false when both paths fail (never throws —
// a blocked clipboard must not break the copy).
async function writeSystemClipboard(text) {
  try {
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    console.warn('graph copy: navigator.clipboard failed, trying execCommand', e);
  }
  // Fallback for non-secure contexts (plain-HTTP LAN) or denied permission.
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

const isTextField = (el) =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

// The selection is read from the rendered DOM: createGraph() does NOT expose
// getSelectedNodes()/getSelectedGroups() publicly (they live on its internal
// interactions object), so calling them throws — and an exception in a listener
// is swallowed by the browser, which is how cross-instance copy silently died
// while same-tab paste kept working. The `ng-selected` classes are what the
// dashboard already reads for the same reason.
function selectedIdsFromDom() {
  const nodeIds = new Set();
  const groupIds = new Set();
  if (containerEl) {
    containerEl.querySelectorAll('g.ng-node.ng-selected').forEach((el) => nodeIds.add(el.getAttribute('data-node')));
    containerEl.querySelectorAll('g.ng-group.ng-selected').forEach((el) => groupIds.add(el.getAttribute('data-group')));
  }
  return { nodeIds, groupIds };
}

// Publish the current selection on both channels. Success needs no toast: the
// library shows its own "Copied N nodes". A *degraded* copy is reported ~80 ms
// later so it lands after (and replaces) that message instead of being eaten by
// it — a silently dropped payload was the original cross-instance bug.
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
      setTimeout(() => toast(`Copied, but ${bits.join(' and ')}`, 'error'), 80);
    });
    return true;
  } catch (err) { // never let a publish failure look like a successful copy
    console.error('graph copy failed', err);
    setTimeout(() => toast(`Copy failed: ${err.message}`, 'error'), 80);
    return false;
  }
}

// Node status colours are derived from monitoring state, never copied over — so
// they are stripped from what comes IN (pasteSnapshot spreads each node, which
// would otherwise carry a stale status colour between instances).
const stripColors = (snapshot) => stripLayoutColors(snapshot);

// Graph-space translation that moves `snapshot`'s bounding box (nodes + groups)
// onto the centre of the visible canvas. { dx: 0, dy: 0 } when the snapshot is
// empty or the canvas isn't measurable.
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
  const svg = containerEl && containerEl.querySelector('.ng-svg');
  if (!Number.isFinite(x0) || !svg) return { dx: 0, dy: 0 };
  // Screen→graph by hand: the library's screenToGraph() is internal, but the
  // viewport transform it inverts ({ x, y, scale }) is public via graph.view —
  // identical math to the library's own paste centring.
  const r = svg.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return { dx: 0, dy: 0 }; // hidden/unlaid-out canvas
  const v = graph.view || { x: 0, y: 0, scale: 1 };
  const s = v.scale || 1;
  const cx = (r.width / 2 - v.x) / s;
  const cy = (r.height / 2 - v.y) / s;
  return { dx: cx - (x0 + x1) / 2, dy: cy - (y0 + y1) / 2 };
}

// Merge `snapshot` into `current` at (dx, dy) and return a NEW model object.
// Pure — no DOM, no I/O, no colour changes — so the real merge path is testable
// in Node. pasteSnapshot() mints fresh ids for everything that comes in and
// touches nothing that is already there; the caller strips colours from the
// INCOMING snapshot (stripColors) because pasteSnapshot spreads each node, which
// would otherwise carry a stale status colour across instances.
export function mergeSnapshot(current, snapshot, dx, dy) {
  const model = {
    nodes: [...(current.nodes || [])],
    edges: [...(current.edges || [])],
    groups: [...(current.groups || [])],
  };
  pasteSnapshot(model, snapshot, dx, dy);
  return model;
}

// Insert `snapshot` centred in the visible canvas, with fresh ids (pasteSnapshot
// mints them), committed through the public importJSON() so the library
// validates, records one undo step, and re-renders. Returns { nodes, edges }.
function pasteAtViewportCenter(snapshot) {
  stripColors(snapshot); // INCOMING nodes only: existing ones keep what they have
  const { dx, dy } = centerOffset(snapshot);
  const current = JSON.parse(graph.exportJSON());
  const model = mergeSnapshot(current, snapshot, dx, dy);
  graph.importJSON(JSON.stringify(model));
  return { nodes: snapshot.nodes.length, edges: model.edges.length - current.edges.length };
}

// Insert an envelope found in `text` at the view centre with fresh ids.
// Returns false when the text is not one of ours (foreign text is left alone).
function pasteEnvelope(text, from) {
  const snap = parseCopy(text);
  if (!snap) return false;
  try {
    const { nodes, edges } = pasteAtViewportCenter(snap);
    toast(`Pasted ${nodes} node${nodes === 1 ? '' : 's'}${edges ? ` + ${edges} edge${edges === 1 ? '' : 's'}` : ''} from ${from}`);
  } catch (err) {
    console.error('graph paste failed', err);
    toast(`Paste failed: ${err.message}`, 'error');
  }
  return true;
}

const onCopyKeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'c' && !isTextField(document.activeElement)) {
    // Claim the default action when we have a payload: otherwise the browser
    // runs its own copy of the (empty) document selection right after this
    // handler returns, and that lands on the clipboard instead of — or on top
    // of — our async write. Never stopPropagation: the library's own handler
    // still fills its internal buffer and shows its toast.
    if (copySelectionToSystem()) e.preventDefault();
  }
};

// Cross-instance paste, driven by keydown rather than by the paste event: some
// browsers/WM setups deliver neither reliably, and the shared channel needs no
// permission. Our OWN last copy is skipped so same-tab paste stays with the
// library (its buffer holds exactly that envelope, and it preventDefaults — so
// this handler sees nothing to do).
const onPasteKeydown = (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'v') return;
  if (isTextField(document.activeElement)) return;
  const text = readLocalChannel();
  if (!text || text === lastOwnEnvelope) return;
  e.preventDefault();   // also suppresses the browser's subsequent paste event
  e.stopPropagation();  // keep the library's own buffer paste from doubling up
  pasteEnvelope(text, 'another instance');
};

// System-clipboard paste: content copied by ANOTHER browser or app (our own
// copies are handled above via the shared channel, in-tab copies by the library).
// Document capture phase, because the library preventDefaults Ctrl/Cmd+V when its
// internal buffer is non-empty — which would otherwise cancel this event.
const onPasteEvent = (e) => {
  if (isTextField(e.target) || isTextField(document.activeElement)) return;
  if (!pasteEnvelope((e.clipboardData && e.clipboardData.getData('text')) || '', 'clipboard')) return;
  e.preventDefault();
};

// Paint a node's status color. Stripped from the persisted model, so this
// never marks the layout dirty.
//
// The vendor graph re-renders the whole canvas on every setNodeColor() call, so
// painting N changed nodes one-by-one is O(N^2) — the dominant cost when a
// snapshot arrives with many nodes whose status just changed. Without touching
// the vendor library, we coalesce a burst of color updates into a single
// animation frame: setNodeColor still runs per changed node (the model must
// stay consistent for exportJSON / selection), but all paints queued within one
// frame collapse into the browser's natural repaint batching, and unchanged
// colors are skipped entirely so a steady-state poll does zero work.
let colorFlushQueued = false;
const pendingColors = new Map(); // nodeId -> color, awaiting the next flush

const flushColors = () => {
  colorFlushQueued = false;
  if (!pendingColors.size) return;
  for (const [nodeId, color] of pendingColors) graph.setNodeColor(nodeId, color);
  pendingColors.clear();
};

const queueColor = (nodeId, color) => {
  if (statusColors.get(nodeId) === color) return false;
  statusColors.set(nodeId, color);
  pendingColors.set(nodeId, color);
  return true;
};

export function paintStatus(nodeId, color) {
  if (!queueColor(nodeId, color)) return;
  if (!colorFlushQueued) {
    colorFlushQueued = true;
    requestAnimationFrame(flushColors);
  }
}

// Batch form: `entries` is an iterable of [nodeId, color]. Identical to calling
// paintStatus() for each, but the whole batch lands in one frame.
export function paintStatuses(entries) {
  let any = false;
  for (const [nodeId, color] of entries) if (queueColor(nodeId, color)) any = true;
  if (any && !colorFlushQueued) {
    colorFlushQueued = true;
    requestAnimationFrame(flushColors);
  }
}

// NOTE: importJSON() rebuilds the live model, but a paste-built model carries the
// existing nodes' colours through untouched (exportJSON serialises them,
// importJSON keeps valid ones), so statusColors stays accurate and needs no
// invalidation. Replaying it here used to force every node back to its STATUS
// colour after a paste, wiping hand-picked colours — do not re-add.
