import { ChangeSet, Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { UndoStack } from '../src/undoStack';

describe('UndoStack', () => {
  it('coalesces rapid adjacent single-line typing into one undo step', () => {
    const stack = new UndoStack();
    let doc = Text.of(['hello']);

    const c1 = ChangeSet.of({ from: 5, insert: ' ' }, doc.length);
    stack.recordLocal(c1, doc, 100);
    doc = c1.apply(doc);

    const c2 = ChangeSet.of({ from: 6, insert: 'world' }, doc.length);
    stack.recordLocal(c2, doc, 300);
    doc = c2.apply(doc);

    expect(doc.toString()).toBe('hello world');
    const u1 = stack.popUndo(doc, 1000);
    expect(u1).not.toBeNull();
    doc = u1!.apply(doc);
    expect(doc.toString()).toBe('hello');
    expect(stack.canUndo).toBe(false);

    const r1 = stack.popRedo(doc, 1100);
    expect(r1).not.toBeNull();
    doc = r1!.apply(doc);
    expect(doc.toString()).toBe('hello world');
  });

  it('does NOT coalesce rapid typing at non-adjacent offsets', () => {
    const stack = new UndoStack();
    let doc = Text.of(['alpha beta gamma']);

    const c1 = ChangeSet.of({ from: 0, insert: '1' }, doc.length);
    stack.recordLocal(c1, doc, 100);
    doc = c1.apply(doc);

    // Jump cursor far ahead inside the coalesce window.
    const c2 = ChangeSet.of({ from: doc.length, insert: '2' }, doc.length);
    stack.recordLocal(c2, doc, 200);
    doc = c2.apply(doc);

    expect(doc.toString()).toBe('1alpha beta gamma2');
    doc = stack.popUndo(doc, 300)!.apply(doc);
    expect(doc.toString()).toBe('1alpha beta gamma');
    doc = stack.popUndo(doc, 400)!.apply(doc);
    expect(doc.toString()).toBe('alpha beta gamma');
  });

  it('coalesces adjacent backspaces and forward deletes separately from distant deletes', () => {
    const stack = new UndoStack();
    let doc = Text.of(['abcdef']);

    // Backspace 'f', then 'e'.
    const d1 = ChangeSet.of({ from: 5, to: 6 }, doc.length);
    stack.recordLocal(d1, doc, 100);
    doc = d1.apply(doc);

    const d2 = ChangeSet.of({ from: 4, to: 5 }, doc.length);
    stack.recordLocal(d2, doc, 250);
    doc = d2.apply(doc);

    expect(doc.toString()).toBe('abcd');

    // Distant delete of 'a' starts a new entry.
    const d3 = ChangeSet.of({ from: 0, to: 1 }, doc.length);
    stack.recordLocal(d3, doc, 300);
    doc = d3.apply(doc);

    // Forward delete of 'b' at offset 0 coalesces with d3.
    const d4 = ChangeSet.of({ from: 0, to: 1 }, doc.length);
    stack.recordLocal(d4, doc, 400);
    doc = d4.apply(doc);

    expect(doc.toString()).toBe('cd');
    doc = stack.popUndo(doc, 500)!.apply(doc);
    expect(doc.toString()).toBe('abcd');
    doc = stack.popUndo(doc, 600)!.apply(doc);
    expect(doc.toString()).toBe('abcdef');
  });

  it('separates typing after the coalesce gap', () => {
    const stack = new UndoStack();
    let doc = Text.of(['a']);

    const c1 = ChangeSet.of({ from: 1, insert: 'b' }, doc.length);
    stack.recordLocal(c1, doc, 0);
    doc = c1.apply(doc);

    const c2 = ChangeSet.of({ from: 2, insert: 'c' }, doc.length);
    stack.recordLocal(c2, doc, 2000);
    doc = c2.apply(doc);

    doc = stack.popUndo(doc, 2100)!.apply(doc);
    expect(doc.toString()).toBe('ab');
    doc = stack.popUndo(doc, 2200)!.apply(doc);
    expect(doc.toString()).toBe('a');
  });

  it('maps multi-entry undo and redo stacks cleanly across non-overlapping foreign edits', () => {
    const stack = new UndoStack();
    let doc = Text.of(['alpha', 'beta', 'gamma']);

    const e1 = ChangeSet.of({ from: doc.length, insert: '1' }, doc.length);
    stack.recordLocal(e1, doc, 100);
    doc = e1.apply(doc);

    const e2 = ChangeSet.of({ from: doc.length, insert: '2' }, doc.length);
    stack.recordLocal(e2, doc, 1500);
    doc = e2.apply(doc);

    const e3 = ChangeSet.of({ from: doc.length, insert: '3' }, doc.length);
    stack.recordLocal(e3, doc, 3000);
    doc = e3.apply(doc);
    expect(doc.toString()).toBe('alpha\nbeta\ngamma123');

    // Undo '3' so redo holds one entry and undo holds two.
    doc = stack.popUndo(doc, 3100)!.apply(doc);
    expect(doc.toString()).toBe('alpha\nbeta\ngamma12');

    // Foreign header insertion shifts both undo and redo positions.
    const foreign = ChangeSet.of({ from: 0, insert: '# Header\n' }, doc.length);
    doc = foreign.apply(doc);
    stack.onForeignChange(foreign);

    doc = stack.popRedo(doc, 3200)!.apply(doc);
    expect(doc.toString()).toBe('# Header\nalpha\nbeta\ngamma123');

    doc = stack.popUndo(doc, 3300)!.apply(doc);
    expect(doc.toString()).toBe('# Header\nalpha\nbeta\ngamma12');
    doc = stack.popUndo(doc, 3400)!.apply(doc);
    expect(doc.toString()).toBe('# Header\nalpha\nbeta\ngamma1');
    doc = stack.popUndo(doc, 3500)!.apply(doc);
    expect(doc.toString()).toBe('# Header\nalpha\nbeta\ngamma');
  });

  it('drops undo entries that map to empty after a foreign deletion removes the inserted span', () => {
    const stack = new UndoStack();
    let doc = Text.of(['hello']);

    const ins = ChangeSet.of({ from: 5, insert: ' world' }, doc.length);
    stack.recordLocal(ins, doc, 100);
    doc = ins.apply(doc);

    // Foreign edit removes the exact ' world' text that our undo would have deleted.
    const foreignDel = ChangeSet.of({ from: 5, to: 11 }, doc.length);
    doc = foreignDel.apply(doc);
    stack.onForeignChange(foreignDel);

    expect(stack.canUndo).toBe(false);
    expect(stack.popUndo(doc, 200)).toBeNull();
  });

  it('handles overlapping agent deletions without throwing or corrupting lengths', () => {
    const stack = new UndoStack();
    let doc = Text.of(['start middle end']);

    const userEdit = ChangeSet.of({ from: 6, to: 12, insert: 'MIDDLE' }, doc.length);
    stack.recordLocal(userEdit, doc, 100);
    doc = userEdit.apply(doc);

    const agentWipe = ChangeSet.of({ from: 0, to: doc.length, insert: 'fresh' }, doc.length);
    doc = agentWipe.apply(doc);
    stack.onForeignChange(agentWipe);

    const undo = stack.popUndo(doc, 200);
    if (undo) {
      expect(undo.length).toBe(doc.length);
      doc = undo.apply(doc);
    }
    expect(typeof doc.toString()).toBe('string');
  });
});
