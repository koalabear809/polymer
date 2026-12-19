// Snapshot-based undo/redo history for draw-mode, independent of text-buffer undo.
// Supports batch transactions (so drags, resizes, and freehand strokes are each one undo step)
// and optional coalescing (for rapid keyboard nudges or repeated style clicks).

import { cloneData } from './schema.js';

export class DrawHistory {
  constructor(maxEntries = 150) {
    this.maxEntries = maxEntries;
    this.undoStack = [];
    this.redoStack = [];
    this._batchBase = null;
    this._lastCoalesceKey = null;
    this._lastCoalesceAt = 0;
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  clear() {
    this.undoStack = [];
    this.redoStack = [];
    this._batchBase = null;
    this._lastCoalesceKey = null;
  }

  /** Capture a snapshot of `{ elements, selection }`. */
  snapshot(elements, selection) {
    return {
      elements: cloneData(elements),
      selection: [...selection],
    };
  }

  /**
   * Record `beforeState` onto the undo stack before applying a discrete mutation.
   * If `coalesceKey` matches the previous push within `coalesceMs`, keep the original base.
   */
  record(elements, selection, { coalesceKey = null, coalesceMs = 600 } = {}) {
    const now = Date.now();
    if (coalesceKey && coalesceKey === this._lastCoalesceKey && now - this._lastCoalesceAt < coalesceMs && this.undoStack.length > 0) {
      this._lastCoalesceAt = now;
      this.redoStack = [];
      return;
    }
    this.undoStack.push(this.snapshot(elements, selection));
    if (this.undoStack.length > this.maxEntries) this.undoStack.shift();
    this.redoStack = [];
    this._lastCoalesceKey = coalesceKey;
    this._lastCoalesceAt = now;
  }

  /** Begin an interactive batch (drag/resize/draw). Call commitBatch() if state changed. */
  beginBatch(elements, selection) {
    if (!this._batchBase) {
      this._batchBase = this.snapshot(elements, selection);
    }
  }

  /** Commit an active batch if `changed` is true; otherwise discard the snapshot. */
  commitBatch(changed = true) {
    if (!this._batchBase) return;
    const base = this._batchBase;
    this._batchBase = null;
    if (!changed) return;
    this.undoStack.push(base);
    if (this.undoStack.length > this.maxEntries) this.undoStack.shift();
    this.redoStack = [];
    this._lastCoalesceKey = null;
  }

  /** Discard an active batch without recording it. */
  cancelBatch() {
    this._batchBase = null;
  }

  /** Undo: push current state to redoStack and return the previous snapshot (or null). */
  undo(currentElements, currentSelection) {
    this._batchBase = null;
    this._lastCoalesceKey = null;
    if (!this.undoStack.length) return null;
    const prev = this.undoStack.pop();
    this.redoStack.push(this.snapshot(currentElements, currentSelection));
    return cloneData(prev);
  }

  /** Redo: push current state to undoStack and return the next snapshot (or null). */
  redo(currentElements, currentSelection) {
    this._batchBase = null;
    this._lastCoalesceKey = null;
    if (!this.redoStack.length) return null;
    const next = this.redoStack.pop();
    this.undoStack.push(this.snapshot(currentElements, currentSelection));
    return cloneData(next);
  }
}
