// SPDX-License-Identifier: AGPL-3.0-only
// Keep the same explorer node across rendering and width changes.
const MODALITY_KEYS = new Set(['Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','Escape']);
export function bindInputModality(target) {
  const doc = target?.ownerDocument;
  if (!target || !doc) return () => {};
  const onPointer = () => { target.setAttribute('data-lh-input', 'pointer'); };
  const onKey = event => {
    if (MODALITY_KEYS.has(event.key)) { target.removeAttribute('data-lh-input'); return; }
    if ((event.key === 'Enter' || event.key === ' ') && !event.target?.matches?.('textarea, input:not([type="range"]):not([type="checkbox"]):not([type="radio"])')) {
      target.removeAttribute('data-lh-input');
    }
  };
  target.addEventListener('pointerdown', onPointer, { passive: true });
  target.addEventListener('mousedown', onPointer, { passive: true });
  doc.addEventListener('keydown', onKey, { passive: true });
  return () => {
    target.removeEventListener('pointerdown', onPointer);
    target.removeEventListener('mousedown', onPointer);
    doc.removeEventListener('keydown', onKey);
  };
}
export function lessonResponseArea(dock, {exploration,workbench}) {
  if (!exploration) return dock;
  exploration.hidden = false;
  if (!workbench) {
    dock.append(exploration);
    return dock;
  }
  const grid = dock.ownerDocument.createElement('div');
  grid.className = 'lh-workbench';
  const response = dock.ownerDocument.createElement('div');
  response.className = 'lh-workbench-response';
  grid.append(exploration, response);
  dock.append(grid);
  return response;
}
