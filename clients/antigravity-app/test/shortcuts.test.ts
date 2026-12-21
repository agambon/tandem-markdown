import { describe, expect, it } from 'vitest';
import { HOST_KEYS, resolveHostShortcut, shortcutTitle, type ShortcutEvent } from '../src/shortcuts';

function press(overrides: Partial<ShortcutEvent> & { altGraph?: boolean }): ShortcutEvent {
  const { altGraph = false, ...rest } = overrides;
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    getModifierState: (mod: string) => mod === 'AltGraph' && altGraph,
    ...rest,
  };
}

const editCtx = {
  inSource: false,
  inInput: false,
  inEditMode: true,
  readOnly: false,
  canComment: true,
  mac: false,
};

describe('shortcuts', () => {
  it('ignores AltGr combinations (e.g. German keyboard AltGr+M)', () => {
    const action = resolveHostShortcut(
      press({ key: 'µ', code: 'KeyM', ctrlKey: true, altKey: true, altGraph: true }),
      editCtx,
    );
    expect(action).toBeNull();
  });

  it('ignores events during IME composition', () => {
    const action = resolveHostShortcut(press({ key: 's', code: 'KeyS', ctrlKey: true, isComposing: true }), editCtx);
    expect(action).toBeNull();
  });

  it('matches US Ctrl+Shift+] and Ctrl+Shift+[ via physical key code', () => {
    expect(
      resolveHostShortcut(press({ key: '}', code: 'BracketRight', ctrlKey: true, shiftKey: true }), editCtx),
    ).toEqual({ kind: 'command', id: 'headingUp' });
    expect(
      resolveHostShortcut(press({ key: '{', code: 'BracketLeft', ctrlKey: true, shiftKey: true }), editCtx),
    ).toEqual({ kind: 'command', id: 'headingDown' });
  });

  it('allows Save and Comment in Source mode while leaving undo/redo to CodeMirror', () => {
    const srcCtx = { ...editCtx, inSource: true };
    expect(resolveHostShortcut(press({ key: 's', code: 'KeyS', ctrlKey: true }), srcCtx)).toEqual({ kind: 'save' });
    expect(resolveHostShortcut(press({ key: 'm', code: 'KeyM', ctrlKey: true, altKey: true }), srcCtx)).toEqual({
      kind: 'comment',
    });
    expect(resolveHostShortcut(press({ key: 'z', code: 'KeyZ', ctrlKey: true }), srcCtx)).toBeNull();
  });

  it('blocks formatting and replace shortcuts in read-only mode', () => {
    const roCtx = { ...editCtx, readOnly: true };
    expect(resolveHostShortcut(press({ key: 'h', code: 'KeyH', ctrlKey: true }), roCtx)).toBeNull();
    expect(resolveHostShortcut(press({ key: 'b', code: 'KeyB', ctrlKey: true }), roCtx)).toBeNull();
    expect(resolveHostShortcut(press({ key: 'f', code: 'KeyF', ctrlKey: true }), roCtx)).toEqual({
      kind: 'command',
      id: 'find',
    });
  });

  it('routes Find and Replace even from inputs while leaving undo and formatting to the input', () => {
    const inputCtx = { ...editCtx, inInput: true };
    expect(resolveHostShortcut(press({ key: 'f', code: 'KeyF', ctrlKey: true }), inputCtx)).toEqual({
      kind: 'command',
      id: 'find',
    });
    expect(resolveHostShortcut(press({ key: 'h', code: 'KeyH', ctrlKey: true }), inputCtx)).toEqual({
      kind: 'command',
      id: 'replace',
    });
    expect(resolveHostShortcut(press({ key: 'z', code: 'KeyZ', ctrlKey: true }), inputCtx)).toBeNull();
    expect(resolveHostShortcut(press({ key: 'b', code: 'KeyB', ctrlKey: true }), inputCtx)).toBeNull();
  });

  it('formats platform-aware tooltip shortcut titles', () => {
    expect(shortcutTitle('Save now', HOST_KEYS.save, false)).toBe('Save now (Ctrl+S)');
    expect(shortcutTitle('Save now', HOST_KEYS.save, true)).toContain('⌘');
  });
});
