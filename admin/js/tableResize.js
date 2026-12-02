// Drag-to-resize the bottom nodes table. A grip strip is injected along the
// top edge of #tableWrap; dragging it sets the footer height between the
// default (180px) and one third of the viewport. The chosen height persists in
// localStorage (sm_table_h) and is re-clamped on load/resize so a shrunken
// window never leaves an oversized table. Double-clicking the grip resets to
// the default. The inline height also mirrors onto the --table-h custom
// property so dependent CSS (e.g. the dashboard toast offset) tracks it.

export const TABLE_H_KEY = 'sm_table_h';
const DEFAULT_H = 180;

function maxH() {
  return Math.max(DEFAULT_H, Math.floor(window.innerHeight / 3));
}

function clamp(h) {
  return Math.min(Math.max(h, DEFAULT_H), maxH());
}

function applyHeight(wrap, h) {
  wrap.style.height = h + 'px';
  wrap.style.setProperty('--table-h', h + 'px');
}

export function initTableResize() {
  const wrap = document.getElementById('tableWrap');
  if (!wrap || document.getElementById('tableResizer')) return;

  const grip = document.createElement('div');
  grip.id = 'tableResizer';
  grip.title = 'Drag to resize table (double-click resets)';
  wrap.insertBefore(grip, wrap.firstChild);

  const stored = parseInt(localStorage.getItem(TABLE_H_KEY) || '', 10);
  if (Number.isFinite(stored) && stored > 0) applyHeight(wrap, clamp(stored));

  let dragging = false;
  grip.addEventListener('pointerdown', (e) => {
    if (wrap.classList.contains('collapsed') || wrap.classList.contains('maximized')) return;
    dragging = true;
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    applyHeight(wrap, clamp(window.innerHeight - e.clientY));
  });
  const stop = (e) => {
    if (!dragging) return;
    dragging = false;
    try { grip.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    localStorage.setItem(TABLE_H_KEY, wrap.style.height.replace('px', '') || String(DEFAULT_H));
  };
  grip.addEventListener('pointerup', stop);
  grip.addEventListener('pointercancel', stop);

  grip.addEventListener('dblclick', () => {
    wrap.style.removeProperty('height');
    wrap.style.setProperty('--table-h', DEFAULT_H + 'px');
    localStorage.removeItem(TABLE_H_KEY);
  });

  window.addEventListener('resize', () => {
    if (wrap.style.height) applyHeight(wrap, clamp(parseInt(wrap.style.height, 10)));
  });
}
