// Shared keyboard shortcut matcher for MCP App viewers (replaces VS Code keybindings).
// Guards IME composition and AltGr (which Windows reports as Ctrl+Alt) and matches
// shifted bracket bindings by physical key code so Ctrl+Shift+] / [ work on US layouts.

import { COMMAND_KEYS, keyMatches, keyName, type KeyBinding, type KeyPress } from '../../../src/panel/ui/keys';

export const HOST_KEYS = {
  replace: { key: 'ctrl+h', mac: 'cmd+alt+f' },
  undo: { key: 'ctrl+z', mac: 'cmd+z' },
  redo: { key: 'ctrl+y', mac: 'cmd+shift+z' },
  redoAlt: { key: 'ctrl+shift+z' },
  save: { key: 'ctrl+s', mac: 'cmd+s' },
  comment: { key: 'ctrl+alt+m', mac: 'cmd+alt+m' },
  toggleCode: { key: 'ctrl+e', mac: 'cmd+e' },
} satisfies Record<string, KeyBinding>;

export type ShortcutEvent = KeyPress & {
  isComposing?: boolean;
  getModifierState(key: string): boolean;
};

export type ResolvedAction =
  { kind: 'save' } | { kind: 'comment' } | { kind: 'undo' } | { kind: 'redo' } | { kind: 'command'; id: string };

export function shortcutTitle(label: string, binding: KeyBinding, mac?: boolean): string {
  return `${label} (${keyName(binding, mac)})`;
}

function matchesShiftedBracket(event: KeyPress, code: 'BracketLeft' | 'BracketRight'): boolean {
  return event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.code === code;
}

export function resolveHostShortcut(
  event: ShortcutEvent,
  context: {
    inSource: boolean;
    inInput: boolean;
    inEditMode: boolean;
    readOnly: boolean;
    canComment: boolean;
    mac?: boolean;
  },
): ResolvedAction | null {
  if (event.isComposing || event.getModifierState('AltGraph')) return null;

  if (keyMatches(event, HOST_KEYS.save, context.mac)) return { kind: 'save' };
  if (context.canComment && keyMatches(event, HOST_KEYS.comment, context.mac)) return { kind: 'comment' };
  if (context.inSource) return null;

  if (keyMatches(event, COMMAND_KEYS.find, context.mac)) return { kind: 'command', id: 'find' };
  if (context.inEditMode && !context.readOnly && keyMatches(event, HOST_KEYS.replace, context.mac)) {
    return { kind: 'command', id: 'replace' };
  }
  if (context.inInput) return null;

  if (keyMatches(event, HOST_KEYS.undo, context.mac)) return { kind: 'undo' };
  if (keyMatches(event, HOST_KEYS.redo, context.mac) || keyMatches(event, HOST_KEYS.redoAlt, context.mac)) {
    return { kind: 'redo' };
  }
  if (!context.inEditMode || context.readOnly) return null;

  if (matchesShiftedBracket(event, 'BracketRight') || keyMatches(event, COMMAND_KEYS.headingUp, context.mac)) {
    return { kind: 'command', id: 'headingUp' };
  }
  if (matchesShiftedBracket(event, 'BracketLeft') || keyMatches(event, COMMAND_KEYS.headingDown, context.mac)) {
    return { kind: 'command', id: 'headingDown' };
  }

  const formatting: [KeyBinding, string][] = [
    [COMMAND_KEYS.toggleBold, 'toggleBold'],
    [COMMAND_KEYS.toggleItalic, 'toggleItalic'],
    [COMMAND_KEYS.toggleStrikethrough, 'toggleStrikethrough'],
    [COMMAND_KEYS.insertLink, 'insertLink'],
    [HOST_KEYS.toggleCode, 'toggleCode'],
  ];
  for (const [binding, id] of formatting) {
    if (keyMatches(event, binding, context.mac)) return { kind: 'command', id };
  }
  return null;
}
