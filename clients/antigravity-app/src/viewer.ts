// Antigravity App MCP App entrypoint for Tandem Markdown.
// Connects to the host via @modelcontextprotocol/ext-apps, maps host theme variables,
// wires keyboard shortcuts and Raw Source toggle, and attaches comments via updateModelContext.

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type StandardSchemaV1,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { errorMessage } from '../../../src/core/errors';
import { bootPanel } from '../../../src/panel/boot';
import { COMMAND_KEYS } from '../../../src/panel/ui/keys';
import { copyTextToClipboard, installClipboardFallback } from './clipboard';
import { base64ToBytes } from './codec';
import { CommentQueue, formatLineLabel, lineRangeForOffsets, type SelectionExcerpt } from './comments';
import { AntigravityHost, type ActiveSurface, type HostStatus } from './localHost';
import { HOST_KEYS, resolveHostShortcut, shortcutTitle } from './shortcuts';
import { SourceEditor } from './sourceEditor';

declare const __TANDEM_VERSION__: string | undefined;
const APP_VERSION = typeof __TANDEM_VERSION__ === 'string' ? __TANDEM_VERSION__ : '0.1.0';
const WAIT_TIMEOUT_MS = 8000;

const WriteResultSchema: StandardSchemaV1<unknown, Record<string, unknown>> = {
  '~standard': {
    version: 1,
    vendor: 'tandem-markdown',
    validate: (value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'Expected an object result from resources/write.' }] };
      }
      const record = value as Record<string, unknown>;
      if (record.isError === true) {
        return { issues: [{ message: 'Host reported isError from resources/write.' }] };
      }
      return { value: record };
    },
  },
};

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

/**
 * Antigravity advertises write permission as an object (`{ write: {} }`), not boolean `true`.
 * Treat any present, non-false value as writable.
 */
function hasWriteCapability(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== 'object') return false;
  const resources = (ctx as Record<string, unknown>)['com.google.antigravity/resources'];
  if (!resources || typeof resources !== 'object') return false;
  const write = (resources as Record<string, unknown>).write;
  return write !== undefined && write !== null && write !== false;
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
const stateDetail = el('span', {}, 'Waiting for Antigravity file handle.');
const stateRetryBtn = el('button', { class: 'ag-btn ag-btn-subtle ag-hidden', type: 'button' }, 'Retry');
const stateView = el('div', { class: 'ag-state-view' }, stateTitle, stateDetail, stateRetryBtn);

stage.append(tmRoot, sourcePane, stateView);

// Bottom status bar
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
keepFocus(saveBtn);
keepFocus(checkDiskBtn);
keepFocus(commentBtn);

// Comment drawer (opens upward from status bar)
const drawerTitle = el('strong', {}, 'Comment on selection');
const drawerCloseBtn = el('button', { class: 'ag-btn ag-btn-icon', type: 'button', title: 'Close' }, codicon('close'));
const drawerQuote = el('pre', { class: 'ag-drawer-quote' }, '');
const drawerInput = el('textarea', {
  class: 'ag-drawer-input',
  placeholder: 'Add feedback for the agent (optional; leave blank to quote the lines)...',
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
  el('div', { class: 'ag-status-left' }, statusDot, statusText, eolTag, encTag),
  el('div', { class: 'ag-status-right' }, autoSaveLabel, saveBtn, checkDiskBtn, commentBtn),
  commentDrawer,
);

shell.append(stage, statusBar);
document.body.replaceChildren(shell);

// ---------------------------------------------------------------------------
// Wire host, editors, and comment queue

let currentFile: { name: string; uri: string } | null = null;
let connected = false;
let canAttachContext = false;
let sourceEditor: SourceEditor | null = null;
let pendingExcerpt: SelectionExcerpt | null = null;
let waitTimer: ReturnType<typeof setTimeout> | null = null;
const comments = new CommentQueue();

function clearWaitTimer(): void {
  if (waitTimer !== null) {
    clearTimeout(waitTimer);
    waitTimer = null;
  }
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

  if (status.phase === 'loading') {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = status.fileName ? `Opening ${status.fileName}...` : 'Opening file...';
    stateDetail.textContent = 'Reading bytes from Antigravity.';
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
  verifyWriteByReadback: true,
  io: {
    readBytes: async (uri) => {
      const result = await app.readServerResource({ uri });
      const entry = result?.contents?.[0];
      if (!entry) throw new Error('Host returned no file contents.');
      if ('blob' in entry && typeof entry.blob === 'string') {
        return { bytes: base64ToBytes(entry.blob), hostDecoded: false };
      }
      if ('text' in entry && typeof entry.text === 'string') {
        return { bytes: new TextEncoder().encode(entry.text), hostDecoded: true };
      }
      throw new Error('Host returned an unsupported resource payload.');
    },
    writeFile: async (uri, encoded) => {
      await app.request(
        {
          method: 'com.google.antigravity/resources/write',
          params: { uri, ...encoded.params },
        },
        WriteResultSchema,
      );
    },
    openExternalLink: async (url) => {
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

bootPanel(host.bridge, tmRoot);

// ---------------------------------------------------------------------------
// Comment drawer logic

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
        content: [{ type: 'text', text: comments.format(host.currentFileName) }],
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
  drawerStatus.textContent = '';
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
// Wire buttons

autoSaveInput.addEventListener('change', () => host.setAutoSave(autoSaveInput.checked));
saveBtn.addEventListener('click', () => void host.saveNow());
checkDiskBtn.addEventListener('click', () => void host.pollDisk());
stateRetryBtn.addEventListener('click', () => {
  if (currentFile && connected) {
    void host.openFile(currentFile.name, currentFile.uri, hasWriteCapability(app.getHostContext()));
  }
});

srcUndoBtn.addEventListener('click', () => void host.undo());
srcRedoBtn.addEventListener('click', () => void host.redo());
srcFindBtn.addEventListener('click', () => sourceEditor?.openFind());
srcModeViewBtn.addEventListener('click', () => void host.switchSurface('view', sourceEditor?.topLine() ?? 0));
srcModeEditBtn.addEventListener('click', () => void host.switchSurface('edit', sourceEditor?.topLine() ?? 0));
srcResolveMarkersBtn.addEventListener('click', () => void host.resolveConflict('insertMarkers'));
srcResolveDiskBtn.addEventListener('click', () => void host.resolveConflict('useDisk'));
srcResolveMineBtn.addEventListener('click', () => void host.resolveConflict('keepMine'));

// ---------------------------------------------------------------------------
// Keyboard shortcut routing for Rich mode (replaces VS Code keybindings)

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

// Flush pending auto-saves on hide/blur/teardown, pause polling while hidden, and re-check on focus.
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

function acceptFileArguments(args: unknown): void {
  if (!args || typeof args !== 'object') return;
  const file = (args as { file?: { name?: unknown; resourceUri?: unknown } }).file;
  if (!file || typeof file !== 'object') return;
  const uri = typeof file.resourceUri === 'string' ? file.resourceUri : '';
  const name = typeof file.name === 'string' ? file.name : 'document.md';
  if (!uri) return;
  if (!uri.startsWith('antigravity-file://')) {
    clearWaitTimer();
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = 'Unsupported file URI';
    stateDetail.textContent = 'Expected an antigravity-file:// resource URI from Antigravity.';
    stateRetryBtn.classList.add('ag-hidden');
    return;
  }
  if (currentFile && currentFile.uri === uri) return;
  clearWaitTimer();
  currentFile = { name, uri };
  if (connected) {
    void host.openFile(name, uri, hasWriteCapability(app.getHostContext()));
  }
}

app.ontoolinput = (params) => {
  acceptFileArguments(params?.arguments);
};

app.ontoolresult = (result) => {
  const sc = (result as { structuredContent?: { file?: unknown } })?.structuredContent;
  if (sc?.file) acceptFileArguments({ file: sc.file });
};

app.onhostcontextchanged = (ctx) => {
  applyThemeClass(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if ('com.google.antigravity/resources' in (ctx as Record<string, unknown>)) {
    host.setWritable(hasWriteCapability(ctx));
  }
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
    commentBtn.classList.toggle('ag-hidden', !canAttachContext);
    host.setPollingActive(document.visibilityState === 'visible');
    if (currentFile) {
      await host.openFile(currentFile.name, currentFile.uri, hasWriteCapability(ctx));
    } else {
      waitTimer = setTimeout(() => {
        waitTimer = null;
        if (!currentFile) {
          stateView.classList.remove('ag-hidden');
          stateTitle.textContent = 'No file received';
          stateDetail.textContent = 'Antigravity did not pass a file handle. Close and reopen the Markdown file.';
          stateRetryBtn.classList.add('ag-hidden');
        }
      }, WAIT_TIMEOUT_MS);
    }
  } catch (error) {
    stateView.classList.remove('ag-hidden');
    stateTitle.textContent = 'Could not connect to Antigravity';
    stateDetail.textContent = errorMessage(error);
  }
}

void start();
