// Claude Desktop (SEP-1865 MCP Apps) viewer entrypoint for Tandem Markdown.
// Reuses Tandem's panel, merge host, Raw Source editor, and comment queue over app-only server tools,
// adding inline sizing, fullscreen displayMode toggle, local relative images, and relative note links.

import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { errorMessage } from '../../../src/core/errors';
import type { ResolveImagesResult } from '../../../src/core/featureProtocol';
import type { HostToPanel, PanelToHost } from '../../../src/core/protocol';
import { bootPanel } from '../../../src/panel/boot';
import type { HostBridge } from '../../../src/panel/context';
import { COMMAND_KEYS } from '../../../src/panel/ui/keys';
import { copyTextToClipboard, installClipboardFallback } from '../../antigravity-app/src/clipboard';
import { base64ToBytes, bytesToBase64 } from '../../antigravity-app/src/codec';
import {
  CommentQueue,
  formatLineLabel,
  lineRangeForOffsets,
  type SelectionExcerpt,
} from '../../antigravity-app/src/comments';
import { AntigravityHost, type ActiveSurface, type HostStatus } from '../../antigravity-app/src/localHost';
import { HOST_KEYS, resolveHostShortcut, shortcutTitle } from '../../antigravity-app/src/shortcuts';
import { SourceEditor } from '../../antigravity-app/src/sourceEditor';

declare const __TANDEM_VERSION__: string | undefined;
const APP_VERSION = typeof __TANDEM_VERSION__ === 'string' ? __TANDEM_VERSION__ : '0.1.0';
const DEFAULT_INLINE_HEIGHT = 620;
const MIN_INLINE_HEIGHT = 320;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'class') node.className = value;
      else node.setAttribute(key, value);
    }
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function codicon(name: string): HTMLSpanElement {
  return el('span', { class: `codicon codicon-${name}`, 'aria-hidden': 'true' });
}

function applyThemeClass(theme: string | undefined): void {
  if (!theme) return;
  applyDocumentTheme(theme as 'light' | 'dark');
  const dark = theme === 'dark';
  document.body.classList.toggle('vscode-dark', dark);
  document.body.classList.toggle('vscode-light', !dark);
}

function isPlainInputFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function keepFocus(button: HTMLButtonElement): void {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}

function isRemoteUrl(src: string): boolean {
  try {
    const parsed = new URL(src.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function extractToolError(result: unknown): string {
  if (result && typeof result === 'object') {
    const content = (result as { content?: { type?: string; text?: string }[] }).content;
    const text = content?.find((item) => item?.type === 'text' && typeof item.text === 'string')?.text;
    if (text) return text;
  }
  return 'Server tool call failed.';
}

installClipboardFallback();

const app = new App({ name: 'Tandem Markdown', version: APP_VERSION }, {}, { autoResize: false });

// ---------------------------------------------------------------------------
// Build shell DOM

const shell = el('div', { id: 'ag-shell' });
const stage = el('div', { id: 'ag-stage' });
const tmRoot = el('div', { id: 'tm-root' });

const sourcePane = el('div', { id: 'ag-source-pane', class: 'ag-hidden' });
const srcUndoBtn = el(
  'button',
  { class: 'ag-btn ag-btn-icon', type: 'button', title: shortcutTitle('Undo', HOST_KEYS.undo) },
  codicon('discard'),
);
const srcRedoBtn = el(
  'button',
  { class: 'ag-btn ag-btn-icon', type: 'button', title: shortcutTitle('Redo', HOST_KEYS.redo) },
  codicon('redo'),
);
const srcFindBtn = el(
  'button',
  { class: 'ag-btn', type: 'button', title: shortcutTitle('Find', COMMAND_KEYS.find) },
  codicon('search'),
  'Find',
);
const srcModeSourceBtn = el(
  'button',
  { class: 'ag-btn', type: 'button', 'aria-pressed': 'true' },
  codicon('code'),
  'Source',
);
const srcModeViewBtn = el(
  'button',
  { class: 'ag-btn', type: 'button', 'aria-pressed': 'false' },
  codicon('eye'),
  'Rich view',
);
const srcModeEditBtn = el(
  'button',
  { class: 'ag-btn', type: 'button', 'aria-pressed': 'false' },
  codicon('edit'),
  'Rich editor',
);

for (const b of [srcUndoBtn, srcRedoBtn, srcFindBtn, srcModeSourceBtn, srcModeViewBtn, srcModeEditBtn]) {
  keepFocus(b);
}

const sourceBar = el(
  'div',
  { class: 'ag-source-bar', role: 'toolbar', 'aria-label': 'Source controls' },
  el('div', { class: 'ag-bar-group' }, srcUndoBtn, srcRedoBtn, srcFindBtn),
  el('div', { class: 'ag-bar-group' }, srcModeSourceBtn, srcModeViewBtn, srcModeEditBtn),
);

const sourceConflictText = el('span', {});
const srcResolveMarkersBtn = el(
  'button',
  { class: 'ag-btn ag-btn-primary', type: 'button' },
  'Insert conflict markers',
);
const srcResolveDiskBtn = el('button', { class: 'ag-btn ag-btn-subtle', type: 'button' }, 'Use disk version');
const srcResolveMineBtn = el('button', { class: 'ag-btn ag-btn-subtle', type: 'button' }, 'Keep mine');
const sourceConflictBanner = el(
  'div',
  { class: 'ag-source-conflict ag-hidden', role: 'alert' },
  sourceConflictText,
  el('div', { class: 'ag-bar-group' }, srcResolveMarkersBtn, srcResolveDiskBtn, srcResolveMineBtn),
);

const sourceEditorHost = el('div', { id: 'ag-source-editor' });
sourcePane.append(sourceBar, sourceConflictBanner, sourceEditorHost);

const stateTitle = el('strong', {}, 'Opening file...');
const stateDetail = el('span', {}, 'Waiting for local file details.');
const stateRetryBtn = el('button', { class: 'ag-btn ag-btn-subtle ag-hidden', type: 'button' }, 'Retry');
const stateView = el('div', { class: 'ag-state-view' }, stateTitle, stateDetail, stateRetryBtn);

stage.append(tmRoot, sourcePane, stateView);

// Bottom status bar (includes file name pill and optional Fullscreen button for Claude Desktop).
const fileNameTag = el('span', { class: 'ag-meta-tag ag-hidden', title: '' }, '');
const statusDot = el('span', { class: 'ag-dot', 'data-phase': 'loading' });
const statusText = el('span', { class: 'ag-status-text' }, 'Loading...');
const eolTag = el('span', { class: 'ag-meta-tag ag-hidden' }, '');
const encTag = el('span', { class: 'ag-meta-tag ag-hidden' }, '');

const autoSaveInput = el('input', { type: 'checkbox', id: 'ag-autosave' }) as HTMLInputElement;
autoSaveInput.checked = true;
const autoSaveLabel = el(
  'label',
  { class: 'ag-toggle', for: 'ag-autosave', title: 'Save automatically shortly after typing pauses' },
  autoSaveInput,
  'Auto-save',
);

const saveBtn = el(
  'button',
  { class: 'ag-btn ag-btn-subtle', type: 'button', title: shortcutTitle('Save now', HOST_KEYS.save) },
  'Save',
);
const checkDiskBtn = el(
  'button',
  { class: 'ag-btn ag-btn-icon', type: 'button', title: 'Check disk for external edits now' },
  codicon('refresh'),
);
const commentBadge = el('span', { class: 'ag-badge ag-hidden' }, '0');
const commentBtn = el(
  'button',
  {
    class: 'ag-btn ag-hidden',
    type: 'button',
    title: shortcutTitle('Attach selection or comment to chat', HOST_KEYS.comment),
  },
  codicon('comment'),
  el('span', { class: 'ag-comment-label' }, 'Comment'),
  commentBadge,
);
const expandIcon = codicon('screen-full');
const expandBtn = el(
  'button',
  { class: 'ag-btn ag-btn-icon ag-hidden', type: 'button', title: 'Toggle fullscreen editor' },
  expandIcon,
);
keepFocus(saveBtn);
keepFocus(checkDiskBtn);
keepFocus(commentBtn);
keepFocus(expandBtn);

// Comment drawer
const drawerTitle = el('strong', {}, 'Comment on selection');
const drawerCloseBtn = el('button', { class: 'ag-btn ag-btn-icon', type: 'button', title: 'Close' }, codicon('close'));
const drawerQuote = el('pre', { class: 'ag-drawer-quote' }, '');
const drawerInput = el('textarea', {
  class: 'ag-drawer-input',
  placeholder: 'Add feedback for Claude (optional; leave blank to quote the lines)...',
}) as HTMLTextAreaElement;
const drawerClearBtn = el('button', { class: 'ag-btn ag-hidden', type: 'button' }, 'Clear all');
const drawerAddBtn = el('button', { class: 'ag-btn ag-btn-primary', type: 'button' }, 'Attach to message');
const drawerList = el('div', { class: 'ag-comment-list ag-hidden' });
const drawerStatus = el('span', { class: 'ag-comment-meta' }, '');

const commentDrawer = el(
  'section',
  { id: 'ag-comment-drawer', class: 'ag-hidden', 'aria-label': 'Attach comment to chat' },
  el('div', { class: 'ag-drawer-head' }, drawerTitle, drawerCloseBtn),
  drawerQuote,
  drawerInput,
  el('div', { class: 'ag-drawer-actions' }, drawerStatus, drawerClearBtn, drawerAddBtn),
  drawerList,
);

const statusBar = el(
  'footer',
  { id: 'ag-status-bar' },
  el('div', { class: 'ag-status-left' }, statusDot, fileNameTag, statusText, eolTag, encTag),
  el('div', { class: 'ag-status-right' }, autoSaveLabel, saveBtn, checkDiskBtn, commentBtn, expandBtn),
  commentDrawer,
);

shell.append(stage, statusBar);
document.body.replaceChildren(shell);

// ---------------------------------------------------------------------------
// State and server-backed FileIo

interface OpenTarget {
  path: string;
  fileName: string;
  readOnly: boolean;
}

let currentTarget: OpenTarget | null = null;
let lastServerSha256: string | null = null;
let connected = false;
let canAttachContext = false;
let canOpenLinks = false;
let currentDisplayMode: 'inline' | 'fullscreen' | 'pip' = 'inline';
let supportsFullscreen = false;
let sourceEditor: SourceEditor | null = null;
let pendingExcerpt: SelectionExcerpt | null = null;
const comments = new CommentQueue();
const panelListeners = new Set<(message: HostToPanel) => void>();

function postDirectToPanel(message: HostToPanel): void {
  for (const listener of [...panelListeners]) listener(message);
}

function updateDisplayModeUi(): void {
  expandBtn.classList.toggle('ag-hidden', !supportsFullscreen);
  const full = currentDisplayMode === 'fullscreen';
  expandIcon.className = `codicon codicon-${full ? 'screen-normal' : 'screen-full'}`;
  expandBtn.title = full ? 'Exit fullscreen' : 'Expand to fullscreen';
}

function reportInlineHeight(maxHeight?: number): void {
  if (currentDisplayMode !== 'inline') return;
  const desired =
    typeof maxHeight === 'number' && maxHeight > 0
      ? Math.max(MIN_INLINE_HEIGHT, Math.min(DEFAULT_INLINE_HEIGHT, Math.floor(maxHeight)))
      : DEFAULT_INLINE_HEIGHT;
  void app.sendSizeChanged({ height: desired }).catch(() => undefined);
}

function ensureSourceEditor(): SourceEditor {
  if (!sourceEditor) {
    sourceEditor = new SourceEditor({
      parent: sourceEditorHost,
      readOnly: host.readOnly,
      onEdit: (changes, newText) => host.applySourceEdit(changes, newText),
      onUndo: () => void host.undo(),
      onRedo: () => void host.redo(),
      onSave: () => void host.saveNow(),
    });
    sourceEditor.syncText(host.text, null);
  }
  return sourceEditor;
}

function updateStatusBar(status: HostStatus): void {
  statusDot.setAttribute('data-phase', status.phase);
  statusText.textContent = status.detail;

  if (status.fileName) {
    fileNameTag.textContent = status.fileName;
    fileNameTag.title = currentTarget?.path ?? status.fileName;
    fileNameTag.classList.remove('ag-hidden');
  } else {
    fileNameTag.classList.add('ag-hidden');
  }

  if (status.phase === 'loading') {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = status.fileName ? `Opening ${status.fileName}...` : 'Opening file...';
    stateDetail.textContent = 'Reading local file through Tandem Markdown helper.';
    stateRetryBtn.classList.add('ag-hidden');
  } else if (status.phase === 'error' && status.lineCount === 0 && status.byteLength === 0) {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = 'Could not open file';
    stateDetail.textContent = status.errorMessage ?? 'Unknown read error.';
    stateRetryBtn.classList.remove('ag-hidden');
  } else {
    stateView.classList.add('ag-hidden');
  }

  eolTag.textContent = status.eol === '\r\n' ? 'CRLF' : 'LF';
  eolTag.classList.toggle('ag-hidden', status.eol === '\n');

  const encLabels: Record<HostStatus['encoding'], string> = {
    utf8: '',
    utf8bom: 'UTF-8 BOM',
    utf16le: 'UTF-16 LE',
    utf16be: 'UTF-16 BE',
  };
  const encLabel = encLabels[status.encoding];
  encTag.textContent = encLabel;
  encTag.classList.toggle('ag-hidden', !encLabel);

  autoSaveInput.checked = status.autoSave;
  autoSaveLabel.classList.toggle('ag-hidden', status.readOnly);
  saveBtn.classList.toggle('ag-hidden', status.readOnly);
  const canSaveNow = !status.readOnly && !status.hasConflict && status.phase !== 'saving' && host.dirty;
  saveBtn.disabled = !canSaveNow;
  saveBtn.className = canSaveNow ? 'ag-btn ag-btn-primary' : 'ag-btn ag-btn-subtle';
  saveBtn.textContent = status.phase === 'saving' ? 'Saving...' : 'Save';

  srcUndoBtn.disabled = !status.canUndo;
  srcRedoBtn.disabled = !status.canRedo;
  srcModeEditBtn.disabled = status.readOnly;
  sourceEditor?.setReadOnly(status.readOnly);

  if (status.hasConflict) {
    const noun = status.conflictCount === 1 ? '1 place' : `${status.conflictCount} places`;
    sourceConflictText.textContent = `File changed on disk in ${noun} where you edited. Auto-save paused.`;
    sourceConflictBanner.classList.remove('ag-hidden');
  } else {
    sourceConflictBanner.classList.add('ag-hidden');
  }
}

function handleSurfaceChange(surface: ActiveSurface, line: number): void {
  const isSource = surface === 'source';
  tmRoot.classList.toggle('ag-hidden', isSource);
  sourcePane.classList.toggle('ag-hidden', !isSource);
  if (isSource) {
    const editor = ensureSourceEditor();
    editor.setReadOnly(host.readOnly);
    editor.syncText(host.text, null);
    editor.scrollToLine(line);
    editor.focus();
  }
}

const host = new AntigravityHost({
  io: {
    readBytes: async (filePath) => {
      const res = await app.callServerTool({
        name: 'tandem_read_file',
        arguments: { path: filePath },
      });
      if (res.isError) throw new Error(extractToolError(res));
      const sc = res.structuredContent as { base64?: string; hash?: string; readOnly?: boolean } | undefined;
      if (!sc || typeof sc.base64 !== 'string') throw new Error('Server returned no file data.');
      if (typeof sc.hash === 'string') lastServerSha256 = sc.hash;
      if (typeof sc.readOnly === 'boolean' && currentTarget) {
        currentTarget = { ...currentTarget, readOnly: sc.readOnly };
      }
      return base64ToBytes(sc.base64);
    },
    writeFile: async (filePath, encoded) => {
      const base64 = bytesToBase64(encoded.bytes);
      const args: Record<string, unknown> = { path: filePath, base64 };
      if (lastServerSha256) args.expectedHash = lastServerSha256;
      const res = await app.callServerTool({
        name: 'tandem_write_file',
        arguments: args,
      });
      if (res.isError) throw new Error(extractToolError(res));
      const sc = res.structuredContent as
        { ok: true; hash: string } | { ok: false; conflict: true; currentHash: string } | undefined;
      if (sc && sc.ok === false && sc.conflict) {
        // Disk moved between pre-read and atomic rename: trigger merge immediately without clobbering.
        void host.pollDisk();
        throw new Error('File changed on disk right before write. Merging latest disk version.');
      }
      if (sc && sc.ok === true && typeof sc.hash === 'string') {
        lastServerSha256 = sc.hash;
      }
    },
    openExternalLink: async (url) => {
      if (!canOpenLinks) throw new Error('Host does not allow opening external links.');
      await app.openLink({ url });
    },
    copyText: copyTextToClipboard,
  },
  onStatus: updateStatusBar,
  onSurfaceChange: handleSurfaceChange,
  onSourceSync: (text, changes) => {
    sourceEditor?.syncText(text, changes);
  },
  onLog: (level, message, detail) => {
    if (level === 'error') console.error(`[tandem-markdown] ${message}`, detail ?? '');
    else if (level === 'warn') console.warn(`[tandem-markdown] ${message}`, detail ?? '');
  },
});

async function navigateToNote(next: OpenTarget): Promise<void> {
  if (host.activeConflict) {
    postDirectToPanel({
      type: 'notice',
      kind: 'warning',
      text: 'Resolve the active merge conflict before opening another file.',
    });
    return;
  }
  if (host.dirty && !host.readOnly) {
    const saved = await host.saveNow();
    if (!saved) {
      postDirectToPanel({
        type: 'notice',
        kind: 'warning',
        text: 'Could not save current edits before switching files.',
      });
      return;
    }
  }
  currentTarget = next;
  lastServerSha256 = null;
  comments.clear();
  renderCommentList();
  await host.openFile(next.fileName, next.path, !next.readOnly);
}

// Wrap AntigravityHost's bridge so relative images and relative .md links use the confined Node server.
const claudeBridge: HostBridge = {
  post(message: PanelToHost): void {
    if (message.type === 'resolveImages' && currentTarget) {
      const notePath = currentTarget.path;
      const reqId = message.requestId;
      void (async () => {
        const result: ResolveImagesResult = {};
        for (const src of message.sources) {
          if (/^data:image\//i.test(src.trim())) {
            result[src] = { uri: src };
            continue;
          }
          if (isRemoteUrl(src)) {
            result[src] = { reason: 'Remote images are disabled in Claude Desktop.' };
            continue;
          }
          try {
            const res = await app.callServerTool({
              name: 'tandem_read_image',
              arguments: { notePath, src },
            });
            if (res.isError) {
              result[src] = { reason: extractToolError(res) };
            } else {
              const sc = res.structuredContent as { dataUri?: string } | undefined;
              result[src] = sc?.dataUri ? { uri: sc.dataUri } : { reason: 'Image could not be read.' };
            }
          } catch (error) {
            result[src] = { reason: errorMessage(error) };
          }
        }
        if (reqId) postDirectToPanel({ type: 'reply', requestId: reqId, ok: true, result });
      })();
      return;
    }

    if (message.type === 'openLink' && message.kind === 'file' && currentTarget) {
      const notePath = currentTarget.path;
      const reqId = message.requestId;
      const readOnly = currentTarget.readOnly;
      void (async () => {
        try {
          const res = await app.callServerTool({
            name: 'tandem_resolve_relative_note',
            arguments: { notePath, href: message.href },
          });
          if (res.isError) {
            postDirectToPanel({ type: 'notice', kind: 'info', text: extractToolError(res) });
          } else {
            const sc = res.structuredContent as { path?: string; fileName?: string } | undefined;
            if (sc?.path && sc?.fileName) {
              await navigateToNote({ path: sc.path, fileName: sc.fileName, readOnly });
            }
          }
        } catch (error) {
          postDirectToPanel({ type: 'notice', kind: 'warning', text: errorMessage(error) });
        } finally {
          if (reqId) postDirectToPanel({ type: 'reply', requestId: reqId, ok: true, result: undefined });
        }
      })();
      return;
    }

    host.bridge.post(message);
  },
  onMessage(listener) {
    panelListeners.add(listener);
    const unsub = host.bridge.onMessage(listener);
    return () => {
      panelListeners.delete(listener);
      unsub();
    };
  },
  getState: <T>() => host.bridge.getState<T>(),
  setState: (state) => host.bridge.setState(state),
};

bootPanel(claudeBridge, tmRoot);

// ---------------------------------------------------------------------------
// Comment drawer

function renderCommentList(): void {
  const count = comments.count;
  commentBadge.textContent = String(count);
  commentBadge.classList.toggle('ag-hidden', count === 0);
  drawerClearBtn.classList.toggle('ag-hidden', count === 0);
  drawerList.classList.toggle('ag-hidden', count === 0);
  drawerList.replaceChildren();
  for (const item of comments.all) {
    const removeBtn = el(
      'button',
      { class: 'ag-btn ag-btn-icon', type: 'button', title: 'Remove comment' },
      codicon('trash'),
    );
    removeBtn.addEventListener('click', () => {
      comments.remove(item.id);
      renderCommentList();
      void pushCommentsToHost();
    });
    const body = el(
      'div',
      { class: 'ag-comment-body' },
      el('div', { class: 'ag-comment-meta' }, formatLineLabel(item.startLine, item.endLine)),
      el('div', {}, item.note || item.quote || '(empty selection)'),
    );
    drawerList.append(el('div', { class: 'ag-comment-item' }, body, removeBtn));
  }
}

async function pushCommentsToHost(): Promise<void> {
  if (!canAttachContext) return;
  try {
    if (comments.count === 0) {
      await app.updateModelContext({ content: [] });
      drawerStatus.textContent = 'Cleared from prompt.';
    } else {
      await app.updateModelContext({
        content: [{ type: 'text', text: comments.format(currentTarget?.path ?? host.currentFileName) }],
      });
      drawerStatus.textContent = `Attached (${comments.count}) until cleared.`;
    }
  } catch (error) {
    drawerStatus.textContent = `Attach failed: ${errorMessage(error)}`;
  }
}

function captureCurrentExcerpt(): SelectionExcerpt {
  const sel = host.currentSurface === 'source' && sourceEditor ? sourceEditor.selection() : host.currentSelection;
  return lineRangeForOffsets(host.text, sel.anchor, sel.head);
}

async function openCommentDrawer(): Promise<void> {
  if (!canAttachContext) return;
  await host.flushNow();
  pendingExcerpt = captureCurrentExcerpt();
  const label = formatLineLabel(pendingExcerpt.startLine, pendingExcerpt.endLine);
  drawerTitle.textContent = `Comment on ${host.currentFileName || 'file'} (${label})`;
  drawerQuote.textContent = pendingExcerpt.quote || '(blank line)';
  drawerStatus.textContent = comments.count > 0 ? `Attached (${comments.count}) until cleared.` : '';
  renderCommentList();
  commentDrawer.classList.remove('ag-hidden');
  drawerInput.focus();
}

function closeCommentDrawer(): void {
  commentDrawer.classList.add('ag-hidden');
}

commentBtn.addEventListener('click', () => {
  if (commentDrawer.classList.contains('ag-hidden')) void openCommentDrawer();
  else closeCommentDrawer();
});
drawerCloseBtn.addEventListener('click', closeCommentDrawer);
drawerAddBtn.addEventListener('click', () => {
  const excerpt = pendingExcerpt ?? captureCurrentExcerpt();
  comments.add(excerpt, drawerInput.value);
  drawerInput.value = '';
  renderCommentList();
  void pushCommentsToHost();
});
drawerClearBtn.addEventListener('click', () => {
  comments.clear();
  renderCommentList();
  void pushCommentsToHost();
});
drawerInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeCommentDrawer();
  } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    drawerAddBtn.click();
  }
});

// ---------------------------------------------------------------------------
// Button handlers and keyboard shortcuts

autoSaveInput.addEventListener('change', () => host.setAutoSave(autoSaveInput.checked));
saveBtn.addEventListener('click', () => void host.saveNow());
checkDiskBtn.addEventListener('click', () => void host.pollDisk());
stateRetryBtn.addEventListener('click', () => {
  if (currentTarget && connected) {
    void host.openFile(currentTarget.fileName, currentTarget.path, !currentTarget.readOnly);
  }
});

expandBtn.addEventListener('click', () => {
  const next = currentDisplayMode === 'fullscreen' ? 'inline' : 'fullscreen';
  void app
    .requestDisplayMode({ mode: next })
    .then((res) => {
      currentDisplayMode = res.mode;
      updateDisplayModeUi();
      if (res.mode === 'inline') reportInlineHeight();
    })
    .catch(() => undefined);
});

srcUndoBtn.addEventListener('click', () => void host.undo());
srcRedoBtn.addEventListener('click', () => void host.redo());
srcFindBtn.addEventListener('click', () => sourceEditor?.openFind());
srcModeViewBtn.addEventListener('click', () => void host.switchSurface('view', sourceEditor?.topLine() ?? 0));
srcModeEditBtn.addEventListener('click', () => void host.switchSurface('edit', sourceEditor?.topLine() ?? 0));
srcResolveMarkersBtn.addEventListener('click', () => void host.resolveConflict('insertMarkers'));
srcResolveDiskBtn.addEventListener('click', () => void host.resolveConflict('useDisk'));
srcResolveMineBtn.addEventListener('click', () => void host.resolveConflict('keepMine'));

window.addEventListener(
  'keydown',
  (event) => {
    const action = resolveHostShortcut(event, {
      inSource: host.currentSurface === 'source',
      inInput: commentDrawer.contains(event.target as Node | null) || isPlainInputFocused(event.target),
      inEditMode: host.currentSurface === 'edit',
      readOnly: host.readOnly,
      canComment: canAttachContext,
    });
    if (!action) return;
    event.preventDefault();
    switch (action.kind) {
      case 'save':
        void host.saveNow();
        return;
      case 'comment':
        void openCommentDrawer();
        return;
      case 'undo':
        void host.undo();
        return;
      case 'redo':
        void host.redo();
        return;
      case 'command':
        host.sendCommand(action.id);
        return;
    }
  },
  true,
);

function shouldAutoSaveOnLeave(): boolean {
  return host.dirty && !host.readOnly && !host.activeConflict && !host.hasPendingMarkers && host.getStatus().autoSave;
}

document.addEventListener('visibilitychange', () => {
  const visible = document.visibilityState === 'visible';
  if (!visible && shouldAutoSaveOnLeave()) {
    void host.saveNow();
  }
  host.setTabShown(visible);
});
window.addEventListener('blur', () => {
  if (shouldAutoSaveOnLeave()) {
    void host.saveNow();
  }
});
window.addEventListener('focus', () => {
  void host.pollDisk();
});

app.onteardown = async () => {
  if (shouldAutoSaveOnLeave()) {
    await host.saveNow().catch(() => false);
  }
  return {};
};

// ---------------------------------------------------------------------------
// MCP Apps handshake

function acceptOpenedTarget(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const obj = raw as { path?: unknown; fileName?: unknown; readOnly?: unknown };
  if (typeof obj.path !== 'string' || !obj.path.trim()) return;
  const targetPath = obj.path;
  const segments = targetPath.split(/[\\/]/);
  const fileName =
    typeof obj.fileName === 'string' && obj.fileName ? obj.fileName : (segments[segments.length - 1] ?? 'note.md');
  const readOnly = obj.readOnly === true;
  if (currentTarget && currentTarget.path === targetPath) return;
  currentTarget = { path: targetPath, fileName, readOnly };
  lastServerSha256 = null;
  if (connected) {
    void host.openFile(fileName, targetPath, !readOnly);
  }
}

app.ontoolinput = (params) => {
  const args = params?.arguments as { path?: unknown } | undefined;
  if (args?.path && typeof args.path === 'string' && !currentTarget) {
    stateTitle.textContent = `Opening ${args.path.split(/[\\/]/).pop() ?? 'file'}...`;
  }
};

app.ontoolresult = (result) => {
  if (result.isError) {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = 'Could not open file';
    stateDetail.textContent = extractToolError(result);
    stateRetryBtn.classList.add('ag-hidden');
    return;
  }
  acceptOpenedTarget(result.structuredContent);
};

app.onhostcontextchanged = (ctx) => {
  applyThemeClass(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.displayMode) currentDisplayMode = ctx.displayMode;
  if (Array.isArray(ctx.availableDisplayModes)) {
    supportsFullscreen = ctx.availableDisplayModes.includes('fullscreen');
  }
  updateDisplayModeUi();
  const dims = ctx.containerDimensions as { maxHeight?: number } | undefined;
  if (dims?.maxHeight !== undefined) reportInlineHeight(dims.maxHeight);
};

async function start(): Promise<void> {
  try {
    await app.connect();
    connected = true;
    const ctx = app.getHostContext();
    const caps = app.getHostCapabilities();
    applyThemeClass(ctx?.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    canAttachContext = Boolean(caps?.updateModelContext);
    canOpenLinks = Boolean(caps?.openLinks);
    commentBtn.classList.toggle('ag-hidden', !canAttachContext);
    if (ctx?.displayMode) currentDisplayMode = ctx.displayMode;
    if (Array.isArray(ctx?.availableDisplayModes)) {
      supportsFullscreen = ctx.availableDisplayModes.includes('fullscreen');
    }
    updateDisplayModeUi();
    const dims = ctx?.containerDimensions as { maxHeight?: number } | undefined;
    reportInlineHeight(dims?.maxHeight);
    host.setPollingActive(document.visibilityState === 'visible');
    if (currentTarget) {
      await host.openFile(currentTarget.fileName, currentTarget.path, !currentTarget.readOnly);
    }
  } catch (error) {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = 'Could not connect to Claude Desktop';
    stateDetail.textContent = errorMessage(error);
  }
}

void start();
