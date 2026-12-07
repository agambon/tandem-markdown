// Burst-coalesced ChangeSet undo/redo stack owned by the client host.
// src/panel/editor.ts leaves history out because VS Code owns document undo/redo;
// here we map pending inverse/forward change sets through incoming external merges.

import type { ChangeSet, Text } from '@codemirror/state';

const COALESCE_MS = 800;
const MAX_DEPTH = 200;

interface EditMeta {
  kind: 'insert' | 'delete' | 'other';
  /** Span in the post-edit document (for adjacency coalescing). */
  afterFrom: number;
  afterTo: number;
  /** Span in the pre-edit document (for adjacency coalescing). */
  beforeFrom: number;
  beforeTo: number;
}

interface StackEntry {
  step: ChangeSet;
  at: number;
  kind: 'insert' | 'delete' | 'other';
  cursorFrom: number;
  cursorTo: number;
}

function classify(cs: ChangeSet): EditMeta {
  let count = 0;
  let meta: EditMeta = { kind: 'other', afterFrom: 0, afterTo: 0, beforeFrom: 0, beforeTo: 0 };
  cs.iterChanges((fromA, toA, fromB, toB, inserted) => {
    count++;
    if (count > 1) {
      meta = { kind: 'other', afterFrom: 0, afterTo: 0, beforeFrom: 0, beforeTo: 0 };
      return;
    }
    const delLen = toA - fromA;
    const insText = inserted.toString();
    if (delLen === 0 && insText.length > 0 && insText.length <= 40 && !insText.includes('\n')) {
      meta = { kind: 'insert', afterFrom: fromB, afterTo: toB, beforeFrom: fromA, beforeTo: toA };
    } else if (insText.length === 0 && delLen > 0 && delLen <= 40) {
      meta = { kind: 'delete', afterFrom: fromB, afterTo: toB, beforeFrom: fromA, beforeTo: toA };
    } else {
      meta = { kind: 'other', afterFrom: fromB, afterTo: toB, beforeFrom: fromA, beforeTo: toA };
    }
  });
  return meta;
}

function isAdjacent(prev: StackEntry, next: EditMeta): boolean {
  if (next.kind === 'insert') {
    return next.beforeFrom === prev.cursorTo;
  }
  if (next.kind === 'delete') {
    // Backspace deletes directly before cursorFrom; forward Delete deletes starting at cursorFrom.
    return next.beforeTo === prev.cursorFrom || next.beforeFrom === prev.cursorFrom;
  }
  return false;
}

function mapStackThroughForeign(stack: StackEntry[], foreign: ChangeSet): StackEntry[] {
  if (stack.length === 0 || foreign.empty) return stack;
  const kept: StackEntry[] = [];
  let carried = foreign;
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i]!;
    if (entry.step.length !== carried.length) break;
    const mappedStep = entry.step.map(carried, true);
    const nextCarried = carried.map(entry.step, false);
    if (!mappedStep.empty) {
      kept.push({ step: mappedStep, at: entry.at, kind: 'other', cursorFrom: 0, cursorTo: 0 });
    }
    carried = nextCarried;
  }
  kept.reverse();
  return kept;
}

export class UndoStack {
  private undoEntries: StackEntry[] = [];
  private redoEntries: StackEntry[] = [];

  get canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  get canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  recordLocal(changes: ChangeSet, beforeDoc: Text, now: number, isolate = false): void {
    if (changes.empty) return;
    const inverse = changes.invert(beforeDoc);
    this.redoEntries = [];
    const meta = isolate
      ? { kind: 'other' as const, afterFrom: 0, afterTo: 0, beforeFrom: 0, beforeTo: 0 }
      : classify(changes);
    const top = this.undoEntries[this.undoEntries.length - 1];
    if (
      !isolate &&
      top &&
      meta.kind !== 'other' &&
      top.kind === meta.kind &&
      now - top.at <= COALESCE_MS &&
      isAdjacent(top, meta) &&
      inverse.newLength === top.step.length
    ) {
      top.step = inverse.compose(top.step);
      top.at = now;
      top.cursorFrom = meta.afterFrom;
      top.cursorTo = meta.afterTo;
      return;
    }
    this.undoEntries.push({
      step: inverse,
      at: now,
      kind: meta.kind,
      cursorFrom: meta.afterFrom,
      cursorTo: meta.afterTo,
    });
    if (this.undoEntries.length > MAX_DEPTH) this.undoEntries.shift();
  }

  onForeignChange(foreign: ChangeSet): void {
    if (foreign.empty) return;
    this.undoEntries = mapStackThroughForeign(this.undoEntries, foreign);
    this.redoEntries = mapStackThroughForeign(this.redoEntries, foreign);
  }

  popUndo(currentDoc: Text, now: number): ChangeSet | null {
    const entry = this.undoEntries.pop();
    if (!entry) return null;
    if (entry.step.length !== currentDoc.length) {
      this.undoEntries = [];
      return null;
    }
    const forward = entry.step.invert(currentDoc);
    this.redoEntries.push({ step: forward, at: now, kind: 'other', cursorFrom: 0, cursorTo: 0 });
    if (this.redoEntries.length > MAX_DEPTH) this.redoEntries.shift();
    return entry.step;
  }

  popRedo(currentDoc: Text, now: number): ChangeSet | null {
    const entry = this.redoEntries.pop();
    if (!entry) return null;
    if (entry.step.length !== currentDoc.length) {
      this.redoEntries = [];
      return null;
    }
    const inverse = entry.step.invert(currentDoc);
    this.undoEntries.push({ step: inverse, at: now, kind: 'other', cursorFrom: 0, cursorTo: 0 });
    if (this.undoEntries.length > MAX_DEPTH) this.undoEntries.shift();
    return entry.step;
  }

  clear(): void {
    this.undoEntries = [];
    this.redoEntries = [];
  }
}
