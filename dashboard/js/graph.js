// nodegraph integration — READ-ONLY variant.
//
// Differences from the admin bundle:
//   * No layout persistence: the admin version observes the rendered DOM and
//     PUTs the serialized model back whenever it changes. Here there is no
//     MutationObserver→flush→putGraph persistence, so the server's layout is
//     never written. (A separate observer only re-decorates the nodes — see
//     decorateNodes().)
//   * Edit gestures are swallowed before the library sees them: left-button
//     pointerdown (select/drag/resize/connect), contextmenu (edit menu),
//     dblclick (label edit / add node), and Delete/Backspace/undo shortcuts.
//     Middle-button pan and wheel zoom still work — they are navigation, not
//     editing.
//   * The library's per-node editor glyphs (+ add param, × delete node,
//     − delete param) are stripped after every render and replaced with a
//     single refresh glyph (⟳) that queues collection of the node's datasets.
//     The vendor library is never modified — this is a post-render DOM patch.
import { createGraph } from '../vendor/nodegraph.js';
import { attachPathLinks, isPathLinkEvent } from './nodeLinks.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HEADER_H = 30; // matches the library's exported HEADER_H

let graph = null;
let containerEl = null;
let refreshCb = null; // (nodeId) => void | Promise — set via onRefreshNode()
let decorateObserver = null;
const statusColors = new Map(); // nodeId -> color currently applied

// Selection + view-menu state.
let suppressDrag = false; // true while a node/group press is in flight (drag suppressed)
const selectionSubscribers = []; // callbacks set via onSelectionChanged()
let selectionRaf = null; // rAF debounce handle for the selection observer
let viewMenuEl = null; // the open view-menu element (or null)
let viewMenuDismiss = null; // cleanup fn for the view-menu's document listeners
let lastEffectiveSelection = new Set(); // last effective selection (change detection)
let lastSelectionKeyStr = ''; // stringified last reported selection (flush comparison)

// Left-drag panning (mouse only). The read-only dashboard has no use for the
// library's left-drag marquee select, so a press on empty canvas pans instead —
// via the public panBy() API, without touching the vendor library. Node/group
// presses keep selecting; middle-button pan and wheel zoom remain the library's
// own. Touch is deliberately excluded: the vendor library now handles all touch
// navigation natively (one-finger pan on empty canvas, two-finger pinch-zoom,
// tap-to-select), so no app-level touch logic is needed here.
let panning = null; // { lastX, lastY } while a left-drag pan is in flight
let panStartKey = ''; // effective-selection key when the current pan began
const touchPointers = new Map(); // pointerId -> { x, y } for active touch pointers
// Native touch tracking: iOS WebKit does not always report pointerType as
// 'touch' (the vendor library works around the same quirk internally, but its
// tracker is private). Touch events fire BEFORE pointer events, so a finger is
// registered here before its pointerdown arrives; touchend/touchcancel
// un-register it. isTouchLike() mirrors the vendor's semantics.
const nativeTouches = new Set();
const isTouchLike = (e) => e.pointerType === 'touch' || nativeTouches.size > 0;

const onPanMove = (e) => {
  if (!panning) return;
  graph.panBy(e.clientX - panning.lastX, e.clientY - panning.lastY);
  panning.lastX = e.clientX;
  panning.lastY = e.clientY;
};
const endPan = () => {
  if (!panning) return;
  panning = null;
  document.removeEventListener('pointermove', onPanMove, true);
  document.removeEventListener('pointerup', endPan, true);
  document.removeEventListener('pointercancel', endPan, true);
  containerEl?.querySelector('.ng-svg')?.classList.remove('ng-panning');
};
const startPan = (e) => {
  panning = { lastX: e.clientX, lastY: e.clientY };
  // Snapshot the selection before the library's background-pointerdown handler
  // runs (this capture-phase listener fires first), so flushSelectionChange can
  // tell "pan noise" from a real deselect during the gesture.
  panStartKey = selectionKey();
  // Vendor CSS already styles .ng-panning with a grabbing cursor.
  containerEl.querySelector('.ng-svg')?.classList.add('ng-panning');
  document.addEventListener('pointermove', onPanMove, true);
  document.addEventListener('pointerup', endPan, true);
  document.addEventListener('pointercancel', endPan, true);
};

let selectionKey = () => ''; // set by initGraph() — live-DOM selection snapshot

// Replace the library's editor glyphs on every node with a refresh button.
// Idempotent: safe to call after any re-render (status repaints rebuild the
// node DOM, which would otherwise bring the +/×/− glyphs back).
function decorateNodes() {
  if (!containerEl) return;
  for (const g of containerEl.querySelectorAll('g.ng-node')) {
    const header = g.querySelector('.ng-header');
    if (!header) continue;
    // Strip the editor-only glyphs (add param, delete node, delete param).
    g.querySelectorAll('text[data-role="add-param"], text[data-role="delete-node"], text[data-role="delete-param"]')
      .forEach((t) => t.remove());
    if (header.querySelector('text[data-role="refresh-node"]')) continue;
    const w = Number(g.querySelector('.ng-node-bg')?.getAttribute('width')) || 160;
    const t = document.createElementNS(SVG_NS, 'text');
    t.setAttribute('class', 'ng-btn ng-btn-refresh');
    t.setAttribute('data-role', 'refresh-node');
    t.setAttribute('x', String(w - 14));
    t.setAttribute('y', String(HEADER_H / 2 + 5));
    t.setAttribute('text-anchor', 'middle');
    t.textContent = '\u27F3'; // ⟳ clockwise gapped circle arrow
    header.appendChild(t);
  }
}

export function initGraph(container) {
  graph = createGraph(container);
  containerEl = container;

  // Feed the native-touch tracker above (see its comment). Container-level so
  // fingers landing anywhere on the canvas — including over nodes — count.
  const trackTouchStart = (e) => { for (const t of e.changedTouches) nativeTouches.add(t.identifier); };
  const trackTouchEnd = (e) => { for (const t of e.changedTouches) nativeTouches.delete(t.identifier); };
  container.addEventListener('touchstart', trackTouchStart);
  container.addEventListener('touchend', trackTouchEnd);
  container.addEventListener('touchcancel', trackTouchEnd);

  // Mirror the graph's dark theme onto <html> so the whole page follows
  // (the library toggles `dark` on the container from its context menu).
  const syncTheme = () =>
    document.documentElement.classList.toggle('dark', container.classList.contains('dark'));
  new MutationObserver(syncTheme).observe(container, { attributes: true, attributeFilter: ['class'] });
  syncTheme();

  // Re-decorate after every re-render. The library rebuilds the node DOM on
  // each render (e.g. when paintStatus changes a node's colour), which would
  // restore the +/×/− glyphs and drop ours. Disconnect while decorating so our
  // own mutations don't re-trigger the callback. Coalesce bursts of mutations
  // (a single render touches many nodes) into one decoration pass per frame.
  let decorateQueued = false;
  const scheduleDecorate = () => {
    if (decorateQueued) return;
    decorateQueued = true;
    requestAnimationFrame(() => {
      decorateQueued = false;
      decorateObserver.disconnect();
      decorateNodes();
      decorateObserver.observe(container, { childList: true, subtree: true });
    });
  };
  decorateObserver = new MutationObserver(scheduleDecorate);
  decorateObserver.observe(container, { childList: true, subtree: true });

  // Fire onSelectionChanged when the effective selection changes. Two triggers:
  //   1. A capture-phase pointerdown on the container (same trick as the admin
  //      view). It runs BEFORE the library's own pointerdown handler, which
  //      calls render() and detaches the pressed element — by the time any
  //      later listener (or a MutationObserver) sees the new ng-selected
  //      classes, the browser may already have painted the stale table. We
  //      annotate the click with the selection it is about to produce (a node
  //      adds that node id; a group adds all of its member ids, nested groups
  //      included — plain and Shift+click both covered) and fire the callback
  //      in a setTimeout(0), i.e. right after the library's handler finishes,
  //      still within the same task boundary as the click.
  //   2. A rAF-coalesced poll of the rendered selection as a catch-all for
  //      everything else: marquee drags, Escape / background clears, undo/redo
  //      and any programmatic change. One comparison per frame instead of one
  //      MutationObserver callback per node per frame (the previous observer
  //      fired hundreds of times per drag on wide graphs).
  const emitSelectionChange = () => {
    lastEffectiveSelection = getEffectiveSelectedNodeIds();
    for (const cb of selectionSubscribers) cb();
  };

  // The selection the next flush should report, precomputed from the click
  // annotation. null = nothing predicted; the flush compares against the
  // live DOM instead.
  let pendingKey = null;

  selectionKey = () => Array.from(getEffectiveSelectedNodeIds()).sort().join(',');

  const flushSelectionChange = () => {
    // While a left-drag pan is in flight, stay quiet about pan *noise* — but a
    // press on empty canvas is also a real deselect: the library clears the
    // selection on its background pointerdown, and that clear must reach the
    // table/dock (clicking blank space shows all nodes again). So compare the
    // live selection against the pre-pan snapshot: unchanged → swallow; any
    // difference → it's a deliberate deselect, emit it.
    // Touch pans are the vendor's own (no app-level panning here), so they are
    // reported normally by the rAF poll.
    if (panning) {
      pendingKey = null;
      const key = selectionKey();
      if (key === panStartKey) return; // nothing changed since the pan began
      if (key !== lastSelectionKeyStr) {
        lastSelectionKeyStr = key;
        emitSelectionChange();
      }
      return;
    }
    if (pendingKey !== null) {
      const key = pendingKey;
      pendingKey = null;
      if (key !== lastSelectionKeyStr) {
        lastSelectionKeyStr = key;
        emitSelectionChange();
      }
      return;
    }
    const key = selectionKey();
    if (key === lastSelectionKeyStr) return;
    lastSelectionKeyStr = key;
    emitSelectionChange();
  };

  // Capture-phase: runs before the library's pointerdown listener on the SVG.
  container.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const nodeEl = e.target.closest && e.target.closest('[data-node]');
    if (nodeEl && !e.shiftKey) {
      pendingKey = nodeEl.getAttribute('data-node');
      setTimeout(flushSelectionChange, 0);
      return;
    }
    const groupEl = e.target.closest && e.target.closest('[data-group]');
    if (groupEl && !e.shiftKey) {
      const gid = groupEl.getAttribute('data-group');
      // Match getEffectiveSelectedNodeIds(): a group selection surfaces its
      // direct geometric members.
      pendingKey = Array.from(graph.groupMembers(gid)).sort().join(',');
      setTimeout(flushSelectionChange, 0);
      return;
    }
    // marquee / background / shift-click: can't predict cheaply — let the
    // rAF poll notice the change on the next frame.
  }, true);

  // rAF catch-all poll: notices marquee / Escape / programmatic changes.
  const pollSelection = () => {
    selectionRaf = null;
    flushSelectionChange();
    scheduleSelectionPoll();
  };
  const scheduleSelectionPoll = () => {
    if (!selectionRaf) selectionRaf = requestAnimationFrame(pollSelection);
  };
  scheduleSelectionPoll();

  // Block editing. Capture-phase handlers on the container run before the
  // library's own listeners on the SVG it renders inside.
  const block = (e) => { e.preventDefault(); e.stopPropagation(); };
  const isRefresh = (e) => e.target.closest && e.target.closest('[data-role="refresh-node"]');
  container.addEventListener('contextmenu', openViewMenu, true);
  container.addEventListener('dblclick', block, true);
  // The library also mutates via `click` on its node header/param buttons
  // (× delete, + add param) — a click is dispatched independently of
  // pointerdown, so stopPropagation on pointerdown alone doesn't stop it.
  // Block all clicks EXCEPT our refresh glyph: for that, stop propagation so
  // the library's svg-level click delegation never sees it, then run the
  // registered callback (with a brief spin for feedback).
  container.addEventListener('click', (e) => {
    if (e.target.closest('.ng-menu')) return; // view-menu items handle their own clicks
    if (isPathLinkEvent(e)) return; // http(s) path links: nodeLinks.js opens them in a new tab
    const btn = isRefresh(e);
    if (!btn) { block(e); return; }
    e.preventDefault();
    e.stopPropagation();
    const nodeId = btn.closest('[data-node]')?.dataset.node;
    if (!nodeId || !refreshCb) return;
    btn.classList.add('ng-btn-spin');
    // Keep the spin visible for a beat even though the queue call is fast.
    const minSpin = new Promise((r) => setTimeout(r, 700));
    Promise.all([Promise.resolve(refreshCb(nodeId)), minSpin])
      .finally(() => btn.classList.remove('ng-btn-spin'));
  }, true);
  container.addEventListener('pointerdown', (e) => {
    if (isTouchLike(e)) touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.button !== 0) return; // middle (1) = pan, right (2) handled by contextmenu
    suppressDrag = false; // reset at the start of every gesture
    if (isPathLinkEvent(e)) return; // nodeLinks.js handles path-link presses itself
    if (isRefresh(e)) { e.stopPropagation(); return; } // don't drag/select, but keep default so click fires
    // Editing elements: block so the library never starts a connect / resize /
    // reorder / segment / label drag. Param rows are NOT blocked: blocking them
    // made presses on the (large) row area fail to select the node at all.
    // Instead the press falls into the node-body branch below — suppressDrag
    // kills the library's pointermove before its 3px threshold can promote a
    // maybe-paramrow gesture into a real reorder, and the library's pointerup
    // then selects the node (Shift toggles).
    if (e.target.closest('[data-port], [data-resize], [data-resize-group], [data-edgelabel], [data-seg], [data-gport]')) {
      block(e);
      return;
    }
    // Node or group body: let the library select it, but flag the gesture so
    // the drag is suppressed below (a read-only dashboard never moves things).
    // On touch this also blocks the vendor's second-touch move: tapping an
    // unselected item selects it, and dragging an already-selected one would
    // otherwise promote into a real node/group drag.
    if (e.target.closest('[data-node], [data-group]')) {
      suppressDrag = true;
      return;
    }
    // Empty canvas: a plain left press pans (instead of the library's marquee);
    // Shift+left still marquee-selects. Edges fall through to edge-select.
    // Touch is excluded (isTouchLike, not just pointerType — iOS may misreport
    // it): the vendor starts its own one-finger pan here.
    if (!isTouchLike(e) && !e.shiftKey && !e.target.closest('[data-edge]')) startPan(e);
  }, true);
  // Suppress the library's window-level pointermove while a node/group press is
  // in flight. Capture phase on document fires before the target and before the
  // window bubble listener, so stopImmediatePropagation() keeps things still —
  // for mouse drags AND for touch (blocking the vendor's maybe-node/maybe-group
  // promotion keeps already-selected items from being dragged on touch). The
  // exception: once a second finger is down it's a pinch gesture — never
  // interfere, so landing a finger on a selected node mid-pinch can't freeze it.
  document.addEventListener('pointermove', (e) => {
    if (!suppressDrag) return;
    if (isTouchLike(e) && touchPointers.size >= 2) return;
    e.stopImmediatePropagation();
  }, true);
  const endPointerGesture = (e) => {
    // Unconditional: by pointerup the finger's touchend may have already
    // drained nativeTouches (misreported pointerType would make isTouchLike
    // false here), and a leaked touchPointers entry would keep the pinch
    // exemption armed for the next gesture.
    touchPointers.delete(e.pointerId);
    suppressDrag = false;
  };
  document.addEventListener('pointerup', endPointerGesture, true);
  document.addEventListener('pointercancel', endPointerGesture, true);

  // The library binds its Delete/Backspace/undo shortcuts on window; block them
  // outright — the dashboard has no text inputs that need them.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Delete' || e.key === 'Backspace') block(e);
    if ((e.ctrlKey || e.metaKey) && ['z', 'y', 'Z', 'Y', 'a', 'A'].includes(e.key)) block(e);
    // Copy / paste are editing gestures too — the dashboard is read-only.
    if ((e.ctrlKey || e.metaKey) && ['c', 'v', 'C', 'V', 'x', 'X'].includes(e.key)) block(e);
  }, true);

  // http(s) network paths become clickable labels (opens in a new tab).
  attachPathLinks(container);

  return graph;
}

// --- theme ---
export function setDark(on) { graph.setDark(on); }
export function isDark() { return containerEl ? containerEl.classList.contains('dark') : false; }

// --- selection (read from the rendered ng-selected classes) ---
export function getSelectedNodeIds() {
  const s = new Set();
  if (containerEl) for (const g of containerEl.querySelectorAll('g.ng-node.ng-selected')) s.add(g.getAttribute('data-node'));
  return s;
}
export function getSelectedGroupIds() {
  const s = new Set();
  if (containerEl) for (const g of containerEl.querySelectorAll('g.ng-group.ng-selected')) s.add(g.getAttribute('data-group'));
  return s;
}
// Selected nodes plus every node inside a selected group (group membership is
// geometric, so a group selection surfaces its members).
export function getEffectiveSelectedNodeIds() {
  const ids = new Set(getSelectedNodeIds());
  const groups = getSelectedGroupIds();
  if (groups.size && graph) for (const gid of groups) for (const id of graph.groupMembers(gid)) ids.add(id);
  return ids;
}
// Register a callback fired whenever the effective selection changes. Multiple
// modules subscribe (app.js renders the table, dock.js renders the panel) —
// this is a list, not a single slot; last-writer-wins here once silently
// dropped the table's subscriber and the grid only updated on the 15s poll.
export function onSelectionChanged(cb) {
  if (!selectionSubscribers.includes(cb)) selectionSubscribers.push(cb);
}

// --- selection-aware PDF export ---
export function exportPdf() {
  const ids = getEffectiveSelectedNodeIds();
  try {
    const bytes = graph.exportPDF(ids.size ? [...ids] : null);
    savePdf(bytes);
  } catch (err) {
    console.error('PDF export failed', err);
  }
}
// The library's saveFile is private; replicate its pattern (File System Access
// API with a download-link fallback). A cancelled picker stays silent.
async function savePdf(bytes) {
  const name = 'graph.pdf';
  const mime = 'application/pdf';
  try {
    if (window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'PDF', accept: { [mime]: ['.pdf'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(bytes);
      await writable.close();
      return;
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    if (err && err.name === 'AbortError') return; // user cancelled
    console.error('PDF export failed', err);
  }
}

// --- filtered right-click view menu (theme / fit / reset / export PDF) ---
function closeViewMenu() {
  if (viewMenuDismiss) { viewMenuDismiss(); viewMenuDismiss = null; }
  if (viewMenuEl) { viewMenuEl.remove(); viewMenuEl = null; }
}
function openViewMenu(e) {
  e.preventDefault();
  e.stopPropagation();
  closeViewMenu();
  const cr = containerEl.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'ng-menu';
  const item = (label, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => { closeViewMenu(); action(); });
    el.appendChild(b);
  };
  item(isDark() ? 'Light theme' : 'Dark theme', () => {
    const dark = !isDark();
    setDark(dark);
    localStorage.setItem('sm_theme', dark ? 'dark' : 'light');
  });
  item('Fit view', () => fit());
  item('Reset view', () => graph.resetView());
  item('Export PDF', () => exportPdf());
  containerEl.appendChild(el);
  el.style.left = `${Math.max(0, Math.min(e.clientX - cr.left, cr.width - el.offsetWidth - 4))}px`;
  el.style.top = `${Math.max(0, Math.min(e.clientY - cr.top, cr.height - el.offsetHeight - 4))}px`;
  viewMenuEl = el;
  const onDown = (ev) => { if (!el.contains(ev.target)) closeViewMenu(); };
  // Escape closes the menu only (stopPropagation keeps the library's window
  // handler from also clearing the selection).
  const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); closeViewMenu(); } };
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  viewMenuDismiss = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
  };
}

// Register the handler invoked when a node's refresh glyph is clicked.
export function onRefreshNode(cb) { refreshCb = cb; }

export function loadGraph(model) {
  graph.importJSON(model); // importJSON accepts an object directly
  decorateNodes(); // decorate immediately (the observer also catches this)
}

// Paint a node's status color (derived from monitoring state, never persisted).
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

export function fit() { graph.fitView(); }
export function getGraph() { return graph; }
