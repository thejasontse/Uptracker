// Shared hover tooltip for truncated text (table cells, card readings).
// Any element with data-tip shows its full text in a floating box on hover.
// Delegation lives on `document`, so innerHTML repaints never need re-binding.
// The box stays open while the mouse is over either the cell or the box itself
// (so long values can be scrolled / text selected), and closes when the mouse
// leaves both, clicks elsewhere, or scrolls.

const TIP_ID = 'sm-tooltip';
const HIDE_DELAY = 150; // ms grace to let the mouse cross from cell into box

// Longest text that still fits without needing a hover; shorter values skip
// the tooltip entirely so ordinary cells stay quiet.
export const TIP_THRESHOLD = 40;

// Wrap *text* for table-cell rendering: ellipsized via .cell-val, with the
// full value attached as data-tip when it is long enough to be clipped.
// *esc* is the caller's HTML-escape helper (each app defines its own).
export function tipCell(text, esc) {
  const s = String(text ?? '');
  if (s.length > TIP_THRESHOLD || /[\r\n]/.test(s)) {
    return `<span class="cell-val" data-tip="${esc(s)}">${esc(s)}</span>`;
  }
  return esc(s);
}

function ensureTip() {
  let el = document.getElementById(TIP_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = TIP_ID;
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

function show(target) {
  const el = ensureTip();
  el.textContent = target.dataset.tip ?? '';
  el.hidden = false;
  void el.offsetWidth; // force layout so the box has real dimensions to measure
  // Anchor below-right of the target, flipping near the viewport edges so the
  // box stays fully visible (the table scrolls under a sticky header, and the
  // dock hugs the right edge).
  const r = target.getBoundingClientRect();
  const gap = 6;
  const maxW = Math.min(480, window.innerWidth * 0.6);
  el.style.maxWidth = `${maxW}px`;
  let x = r.left;
  let y = r.bottom + gap;
  const box = el.getBoundingClientRect();
  if (x + box.width > window.innerWidth - 8) x = Math.max(8, window.innerWidth - box.width - 8);
  if (y + box.height > window.innerHeight - 8) {
    y = r.top - box.height - gap;
    if (y < 8) y = 8;
  }
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

function hide() {
  const el = document.getElementById(TIP_ID);
  if (el) el.hidden = true;
}

export function initTooltip() {
  // mouseover/mouseout bubble, so one pair of listeners covers every [data-tip]
  // element present or future. Re-entering the same element is a no-op.
  let current = null;
  let hideTimer = null;

  const cancelHide = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };
  const closeNow = () => { cancelHide(); current = null; hide(); };
  // Delay the hide so the mouse can travel from the cell into the tooltip box
  // (they are separated by a small gap) without dismissing it.
  const scheduleHide = () => {
    cancelHide();
    current = null; // allow re-entering the same cell to re-show during the grace period
    hideTimer = setTimeout(closeNow, HIDE_DELAY);
  };

  document.addEventListener('mouseover', (e) => {
    if (e.target.closest?.(`#${TIP_ID}`)) { cancelHide(); return; } // hovering the box keeps it open
    const t = e.target.closest?.('[data-tip]');
    if (!t || t === current) return;
    cancelHide();
    current = t;
    show(t);
  });
  document.addEventListener('mouseout', (e) => {
    if (e.target.closest?.(`#${TIP_ID}`)) {
      if (!e.relatedTarget || !e.relatedTarget.closest?.(`#${TIP_ID}`)) scheduleHide();
      return;
    }
    const t = e.target.closest?.('[data-tip]');
    if (!t || t !== current) return;
    // Ignore moves within the same element (child text nodes, inner spans).
    if (e.relatedTarget && t.contains(e.relatedTarget)) return;
    if (e.relatedTarget && e.relatedTarget.closest?.(`#${TIP_ID}`)) return; // moving into the box
    scheduleHide();
  });
  // Clicking outside the tooltip closes it immediately; clicks inside don't.
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.(`#${TIP_ID}`)) closeNow();
  }, true);
  // Scrolling or resizing detaches the anchor from the box — drop it.
  // Scrolling inside the tooltip itself (it has its own scrollbar) must not close it.
  document.addEventListener('scroll', (e) => {
    if (e.target?.closest?.(`#${TIP_ID}`)) return;
    closeNow();
  }, true);
  window.addEventListener('resize', closeNow);
}
