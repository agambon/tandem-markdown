// Browser-side HostBridge controller for MCP App file editors (Antigravity App and Claude Desktop).
// Drives Tandem's unmodified PanelSync (via SyncSession) and 3-way external edit merging
// (via safeMerge) over serialized read/write operations with conflict-safe auto-save.

import { ChangeSet } from '@codemirror/state';
import { errorMessage } from '../../../src/core/errors';
import type {
  EmbedNotesResult,
  FeatureRequest,
  ResolveImagesResult,
  ResolveLinksResult,
  StripMessage,
} from '../../../src/core/featureProtocol';
import { sameStamp } from '../../../src/core/hash';
import type { MergeConflict } from '../../../src/core/merge3';
import {
  FLUSH_WAIT_MS,
  PROTOCOL,
  SETTING_DEFAULTS,
  systemSchedule,
  type CheckMessage,
  type DocInfo,
  type HostToPanel,
  type InitMessage,
  type LogLevel,
  type Mode,
  type PanelSettings,
  type PanelToHost,
  type PushMessage,
  type Schedule,
  type UpdateReason,
  type ViewState,
} from '../../../src/core/protocol';
import { safeMerge } from '../../../src/core/safeMerge';
import { SyncSession, toWire, type LogEntry } from '../../../src/core/session';
import type { HostBridge } from '../../../src/panel/context';
import { readConflict } from '../../../src/panel/markdown/conflictMarkers';
import {
  bytesEqual,
  decodeFileBytes,
  encodeFilePayload,
  type EncodedWrite,
  type Eol,
  type FileEncoding,
} from './codec';
import { UndoStack } from './undoStack';

export type ActiveSurface = 'edit' | 'view' | 'source';

export type SavePhase = 'loading' | 'saved' | 'dirty' | 'saving' | 'merged' | 'conflict' | 'readonly' | 'error';

export interface HostStatus {
  phase: SavePhase;
  detail: string;
  fileName: string;
  surface: ActiveSurface;
  readOnly: boolean;
  encoding: FileEncoding;
  eol: Eol;
  hostDecoded: boolean;
  autoSave: boolean;
  canUndo: boolean;
  canRedo: boolean;
  hasConflict: boolean;
  conflictCount: number;
  markersPending: boolean;
  lastSavedAt: string | null;
  lastMergedAt: string | null;
  lineCount: number;
  byteLength: number;
  errorMessage: string | null;
}

export interface ReadFilePayload {
  bytes: Uint8Array;
  /** True when the host pre-decoded the file as text rather than returning raw bytes. */
  hostDecoded?: boolean;
}

export interface FileIo {
  readBytes(uri: string): Promise<Uint8Array | ReadFilePayload>;
  writeFile(uri: string, encoded: EncodedWrite): Promise<void>;
  openExternalLink(url: string): Promise<void>;
  copyText(text: string): Promise<boolean>;
}

export interface ConflictState {
  diskLf: string;
  diskBytes: Uint8Array;
  diskEncoding: FileEncoding;
  diskEol: Eol;
  diskHostDecoded: boolean;
  conflictCount: number;
}

export interface AntigravityHostOptions {
  io: FileIo;
  schedule?: Schedule;
  autoSaveDelayMs?: number;
  pollIntervalMs?: number;
  /** Maximum idle poll interval after consecutive unchanged polls. */
  maxPollIntervalMs?: number;
  /** When true, re-read after writeFile inside the same I/O task to verify bytes landed intact. */
  verifyWriteByReadback?: boolean;
  onStatus?: (status: HostStatus) => void;
  onSurfaceChange?: (surface: ActiveSurface, line: number) => void;
  onSourceSync?: (text: string, changes: ChangeSet | null, reason?: UpdateReason) => void;
  onLog?: (level: LogLevel, message: string, detail?: unknown) => void;
}

const DEFAULT_AUTOSAVE_DELAY_MS = 350;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_POLL_INTERVAL_MS = 5000;
const RETRY_BACKOFF_MS = [1000, 2000, 5000] as const;
const MERGED_BADGE_MS = 3000;
const MAX_SAFE_WRITE_BYTES = 10 * 1024 * 1024;
const CONFLICT_MSG_ID = 'ag-disk-conflict';
const MARKER_OPENER_RE = /^<{7,} Yours$/m;

function defaultPanelSettings(): PanelSettings {
  return {
    ...SETTING_DEFAULTS,
    // Block remote images by default to prevent unintended network requests.
    imagesAllowRemote: false,
    // Mermaid's nested sandboxed iframe is blocked by default MCP App CSP and excluded from single-file builds.
    syntax: {
      mermaid: false,
      embeds: false,
    },
    workspaceTrusted: false,
  };
}

function normalizeReadPayload(raw: Uint8Array | ReadFilePayload): { bytes: Uint8Array; hostDecoded: boolean } {
  if (raw instanceof Uint8Array) return { bytes: raw, hostDecoded: false };
  return { bytes: raw.bytes, hostDecoded: raw.hostDecoded === true };
}

function splitSideLines(raw: string): string[] {
  if (raw === '') return [];
  const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  return trimmed.split('\n');
}

function longestMarkerRun(lines: readonly string[]): number {
  let max = 0;
  for (const line of lines) {
    const match = /^(<{7,}|={7,}|>{7,}|\|{7,})/.exec(line);
    if (match?.[1] && match[1].length > max) max = match[1].length;
  }
  return max;
}

export type BuildMarkersResult = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Replaces each conflict region in `mergedText` (where `ours` sits at `[from, to]`)
 * with whole-line git conflict markers and verifies every block through Tandem's own
 * `readConflict` parser so empty sides produce zero blank lines and embedded opener lines
 * never insert broken, unparseable markers.
 */
export function buildConflictMarkerText(mergedText: string, conflicts: readonly MergeConflict[]): BuildMarkersResult {
  if (conflicts.length === 0) return { ok: true, text: mergedText };
  const sorted = [...conflicts].sort((a, b) => a.from - b.from || a.to - b.to);

  const expand = (c: MergeConflict): { lineStart: number; blockEnd: number; trailingNl: boolean } => {
    const safeFrom = Math.max(0, Math.min(c.from, mergedText.length));
    const safeTo = Math.max(safeFrom, Math.min(c.to, mergedText.length));
    const prevNl = mergedText.lastIndexOf('\n', Math.max(0, safeFrom - 1));
    const lineStart = safeFrom === 0 || prevNl === -1 ? 0 : prevNl + 1;
    const endProbe = safeTo > safeFrom && mergedText.charCodeAt(safeTo - 1) === 10 ? safeTo - 1 : safeTo;
    const nextNl = mergedText.indexOf('\n', endProbe);
    if (nextNl === -1) {
      return { lineStart, blockEnd: mergedText.length, trailingNl: false };
    }
    return { lineStart, blockEnd: nextNl + 1, trailingNl: true };
  };

  // Merge conflicts whose expanded line ranges touch or overlap into one marker block.
  const groups: { lineStart: number; blockEnd: number; trailingNl: boolean; items: MergeConflict[] }[] = [];
  for (const c of sorted) {
    const box = expand(c);
    const prev = groups[groups.length - 1];
    if (prev && box.lineStart <= prev.blockEnd) {
      if (box.blockEnd >= prev.blockEnd) {
        prev.blockEnd = box.blockEnd;
        prev.trailingNl = box.trailingNl;
      }
      prev.items.push(c);
    } else {
      groups.push({ lineStart: box.lineStart, blockEnd: box.blockEnd, trailingNl: box.trailingNl, items: [c] });
    }
  }

  interface EmittedSpan {
    lineStart: number;
    blockEnd: number;
    trailingNl: boolean;
    oursLines: string[];
    theirsLines: string[];
  }

  const spans: EmittedSpan[] = groups.map((g) => {
    const oursRaw = mergedText.slice(g.lineStart, g.blockEnd);
    let theirsRaw = '';
    let cursor = g.lineStart;
    for (const item of g.items) {
      const safeFrom = Math.max(cursor, Math.min(item.from, g.blockEnd));
      const safeTo = Math.max(safeFrom, Math.min(item.to, g.blockEnd));
      theirsRaw += mergedText.slice(cursor, safeFrom) + item.theirs;
      cursor = safeTo;
    }
    theirsRaw += mergedText.slice(cursor, g.blockEnd);
    return {
      lineStart: g.lineStart,
      blockEnd: g.blockEnd,
      trailingNl: g.trailingNl,
      oursLines: splitSideLines(oursRaw),
      theirsLines: splitSideLines(theirsRaw),
    };
  });

  let maxRun = 6;
  for (const s of spans) {
    maxRun = Math.max(maxRun, longestMarkerRun(s.oursLines), longestMarkerRun(s.theirsLines));
  }
  const size = Math.max(7, maxRun + 1);
  const open = `${'<'.repeat(size)} Yours`;
  const mid = '='.repeat(size);
  const close = `${'>'.repeat(size)} Disk`;

  let out = mergedText;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]!;
    const body = [open, ...s.oursLines, mid, ...s.theirsLines, close].join('\n');
    if (!readConflict(body)) {
      return {
        ok: false,
        reason:
          'Conflict markers could not be inserted safely because a conflicting line already contains git conflict marker text. Choose Use disk version, Keep mine, or Copy disk text instead.',
      };
    }
    const replacement = s.trailingNl ? `${body}\n` : body;
    out = out.slice(0, s.lineStart) + replacement + out.slice(s.blockEnd);
  }
  return { ok: true, text: out };
}

function formatClock(nowMs: number): string {
  const d = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function isAllowedRemoteImage(src: string): boolean {
  const trimmed = src.trim();
  if (/^data:image\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isHttpUrl(href: string): boolean {
  try {
    const parsed = new URL(href.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export class AntigravityHost {
  private readonly io: FileIo;
  private readonly schedule: Schedule;
  private readonly autoSaveDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly verifyWriteByReadback: boolean;
  private readonly listeners = new Set<(message: HostToPanel) => void>();
  private readonly undoStack = new UndoStack();
  private readonly flushWaiters = new Map<string, (clean: boolean) => void>();

  private panelReady = false;
  private fileLoaded = false;
  private disposed = false;
  private panelState: unknown = undefined;

  private resourceUri = '';
  private fileName = '';
  private hostWritable = false;
  private decodeReadOnly = false;
  private hostDecoded = false;
  private encoding: FileEncoding = 'utf8';
  private eol: Eol = '\n';
  private settings: PanelSettings = defaultPanelSettings();

  private session: SyncSession | null = null;
  private clientId = 'ag-panel-1';
  private clientCounter = 1;
  private flushCounter = 0;
  private lastViewState: ViewState = { selection: { anchor: 0, head: 0 }, topLine: 0, topOffsetPx: 0, mode: 'edit' };
  private lastRichMode: Mode = 'edit';
  private surface: ActiveSurface = 'edit';
  private lastAnnouncedVersion = 0;

  private baseLf = '';
  private lastDiskBytes: Uint8Array = new Uint8Array(0);
  private pendingBadBytes: Uint8Array | null = null;
  private lastByteLength = 0;
  private conflict: ConflictState | null = null;
  private markersPending = false;
  private autoSave = true;
  private saving = false;
  private retryAttempt = 0;
  private unchangedPollStreak = 0;
  private lastSavedAt: string | null = null;
  private lastMergedAt: string | null = null;
  private mergedBadgeActive = false;
  private lastError: string | null = null;

  private ioChain: Promise<void> = Promise.resolve();
  private saveTimer: unknown = null;
  private pollTimer: unknown = null;
  private mergedTimer: unknown = null;
  private pollingEnabled = false;
  private saveQueuedAfterIo = false;

  readonly bridge: HostBridge;

  constructor(private readonly options: AntigravityHostOptions) {
    this.io = options.io;
    this.schedule = options.schedule ?? systemSchedule;
    this.autoSaveDelayMs = options.autoSaveDelayMs ?? DEFAULT_AUTOSAVE_DELAY_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxPollIntervalMs = Math.max(this.pollIntervalMs, options.maxPollIntervalMs ?? DEFAULT_MAX_POLL_INTERVAL_MS);
    this.verifyWriteByReadback = options.verifyWriteByReadback === true;

    this.bridge = {
      post: (message) => this.handlePanelMessage(message),
      onMessage: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      getState: <T>() => this.panelState as T | undefined,
      setState: (next) => {
        this.panelState = next;
      },
    };
  }

  get text(): string {
    return this.session?.text ?? '';
  }

  get readOnly(): boolean {
    return !this.hostWritable || this.decodeReadOnly;
  }

  get dirty(): boolean {
    return this.session !== null && this.session.text !== this.baseLf;
  }

  get currentSurface(): ActiveSurface {
    return this.surface;
  }

  get currentSelection(): { anchor: number; head: number } {
    return this.lastViewState.selection;
  }

  get currentFileName(): string {
    return this.fileName;
  }

  get activeConflict(): ConflictState | null {
    return this.conflict;
  }

  get hasPendingMarkers(): boolean {
    return this.isMarkersSavePaused();
  }

  getStatus(): HostStatus {
    const readOnly = this.readOnly;
    const markersPaused = this.isMarkersSavePaused();
    let phase: SavePhase;
    let detail: string;
    if (!this.fileLoaded) {
      phase = this.lastError ? 'error' : 'loading';
      detail = this.lastError ?? 'Loading file...';
    } else if (this.lastError) {
      phase = 'error';
      detail = this.lastError;
    } else if (this.conflict) {
      phase = 'conflict';
      detail = `Conflict (${this.conflict.conflictCount}): auto-save paused`;
    } else if (markersPaused) {
      phase = 'conflict';
      detail = 'Conflict markers pending: auto-save paused';
    } else if (readOnly) {
      phase = 'readonly';
      detail = this.decodeReadOnly ? 'Read-only (encoding)' : 'Read-only';
    } else if (this.saving) {
      phase = 'saving';
      detail = 'Saving...';
    } else if (this.dirty) {
      phase = 'dirty';
      detail = 'Unsaved edits';
    } else if (this.mergedBadgeActive) {
      phase = 'merged';
      detail = 'Merged external edit';
    } else {
      phase = 'saved';
      detail = this.lastSavedAt ? `Saved ${this.lastSavedAt}` : 'Saved';
    }

    return {
      phase,
      detail,
      fileName: this.fileName,
      surface: this.surface,
      readOnly,
      encoding: this.encoding,
      eol: this.eol,
      hostDecoded: this.hostDecoded,
      autoSave: this.autoSave,
      canUndo: this.undoStack.canUndo && !readOnly,
      canRedo: this.undoStack.canRedo && !readOnly,
      hasConflict: this.conflict !== null,
      conflictCount: this.conflict?.conflictCount ?? 0,
      markersPending: markersPaused,
      lastSavedAt: this.lastSavedAt,
      lastMergedAt: this.lastMergedAt,
      lineCount: this.session ? this.session.doc.lines : 0,
      byteLength: this.lastByteLength,
      errorMessage: this.lastError,
    };
  }

  setWritable(writable: boolean): void {
    if (this.hostWritable === writable) return;
    this.hostWritable = writable;
    if (this.fileLoaded && this.panelReady) {
      if (this.readOnly && this.surface === 'edit') {
        this.surface = 'view';
        this.lastRichMode = 'view';
        this.options.onSurfaceChange?.('view', this.lastViewState.topLine);
      }
      this.sendInit('resync');
    }
    this.emitStatus();
  }

  setAutoSave(enabled: boolean): void {
    this.autoSave = enabled;
    if (!enabled) {
      this.clearSaveTimer();
    } else if (this.dirty && !this.conflict && !this.isMarkersSavePaused() && !this.readOnly) {
      this.scheduleSave();
    }
    this.emitStatus();
  }

  setPollingActive(active: boolean): void {
    this.pollingEnabled = active;
    if (this.pollTimer !== null) {
      this.schedule.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (active && !this.disposed && this.fileLoaded && this.pollIntervalMs > 0) {
      this.unchangedPollStreak = 0;
      this.armPollTimer();
    }
  }

  setTabShown(shown: boolean): void {
    if (this.panelReady) {
      this.emitToPanel({ type: 'tabShown', shown });
    }
    this.setPollingActive(shown);
    if (shown && this.fileLoaded) {
      this.unchangedPollStreak = 0;
      void this.pollDisk();
    }
  }

  flushNow(): Promise<boolean> {
    if (this.surface === 'source' || !this.panelReady) return Promise.resolve(true);
    return this.flushPanel();
  }

  /**
   * Opens `resourceUri` inside the serialized I/O chain so any queued save or poll
   * for an earlier file always finishes against that earlier file's URI first.
   */
  openFile(fileName: string, resourceUri: string, writable: boolean): Promise<void> {
    return this.enqueueIo(async () => {
      // Flush and best-effort save the previous file if the host reuses this frame for another URI.
      if (
        this.fileLoaded &&
        this.session &&
        this.resourceUri &&
        this.resourceUri !== resourceUri &&
        !this.readOnly &&
        !this.conflict &&
        !this.isMarkersSavePaused()
      ) {
        this.clearSaveTimer();
        if (this.surface !== 'source' && this.panelReady) {
          await this.flushPanel();
        }
        if (this.dirty) {
          await this.performSave(this.resourceUri, { forceOverwriteConflict: false });
        }
      }

      this.clearSaveTimer();
      this.fileName = fileName;
      this.resourceUri = resourceUri;
      this.hostWritable = writable;
      this.lastError = null;
      this.conflict = null;
      this.markersPending = false;
      this.pendingBadBytes = null;
      this.retryAttempt = 0;
      this.unchangedPollStreak = 0;
      this.saveQueuedAfterIo = false;
      this.fileLoaded = false;
      this.emitStatus();

      try {
        const raw = normalizeReadPayload(await this.io.readBytes(resourceUri));
        const decoded = decodeFileBytes(raw.bytes, raw.hostDecoded);
        this.lastDiskBytes = raw.bytes;
        this.lastByteLength = raw.bytes.length;
        this.hostDecoded = raw.hostDecoded;
        this.undoStack.clear();

        if (decoded.ok) {
          this.decodeReadOnly = false;
          this.encoding = decoded.encoding;
          this.eol = decoded.eol;
          this.baseLf = decoded.lfText;
          this.session = new SyncSession(decoded.lfText, 0);
        } else {
          this.decodeReadOnly = true;
          this.encoding = 'utf8';
          this.eol = '\n';
          this.baseLf = decoded.fallbackLfText;
          this.session = new SyncSession(decoded.fallbackLfText, 0);
          this.log('warn', decoded.reason);
        }

        this.lastAnnouncedVersion = 0;
        this.fileLoaded = true;
        this.lastRichMode = this.readOnly ? 'view' : 'edit';
        this.surface = this.lastRichMode;
        this.lastViewState = { selection: { anchor: 0, head: 0 }, topLine: 0, topOffsetPx: 0, mode: this.lastRichMode };

        if (this.panelReady) {
          this.sendInit('open');
          if (!decoded.ok) {
            this.emitToPanel({ type: 'notice', kind: 'warning', text: decoded.reason, sticky: true });
          }
        }
        this.options.onSurfaceChange?.(this.surface, 0);
        this.options.onSourceSync?.(this.session.text, null);
        if (this.pollingEnabled) this.armPollTimer();
      } catch (error) {
        this.lastError = `Could not read ${fileName}: ${errorMessage(error)}`;
        this.log('error', this.lastError, error);
      }
      this.emitStatus();
    });
  }

  async switchSurface(target: ActiveSurface, currentLine?: number): Promise<void> {
    if (!this.fileLoaded || !this.session) return;
    const effective: ActiveSurface = target === 'edit' && this.readOnly ? 'view' : target;
    if (effective === this.surface) return;

    if (this.surface !== 'source' && effective === 'source' && this.panelReady) {
      await this.flushPanel();
    }

    const line = currentLine ?? this.lastViewState.topLine;
    this.surface = effective;
    if (effective === 'edit' || effective === 'view') {
      this.lastRichMode = effective;
      this.lastViewState = { ...this.lastViewState, topLine: line, mode: effective };
      if (this.panelReady) {
        this.emitToPanel({ type: 'setMode', mode: effective });
        this.emitToPanel({ type: 'scrollTo', line });
      }
    } else {
      this.options.onSourceSync?.(this.session.text, null);
    }

    this.options.onSurfaceChange?.(effective, line);
    this.emitStatus();
  }

  sendCommand(id: string, args?: unknown): void {
    if (!this.panelReady || !this.fileLoaded) return;
    const msg: HostToPanel = args === undefined ? { type: 'command', id } : { type: 'command', id, args };
    this.emitToPanel(msg);
  }

  /** Applies an edit produced by the Raw Source CodeMirror editor. */
  applySourceEdit(changes: ChangeSet, newLf: string): void {
    if (!this.session || this.readOnly || changes.empty) return;
    if (changes.length !== this.session.doc.length) {
      this.options.onSourceSync?.(this.session.text, null);
      return;
    }
    const beforeDoc = this.session.doc;
    const fromVersion = this.session.version;
    const result = this.session.acceptForeign(newLf, null);
    if (!result) return;
    // Record the Source editor's exact ChangeSet (not the word-aligned diff) so typing coalesces naturally.
    this.undoStack.recordLocal(changes, beforeDoc, this.schedule.now());
    this.broadcastEntries(fromVersion, [result.entry]);
    this.onLocalMutation();
  }

  async undo(): Promise<boolean> {
    if (!this.session || this.readOnly) return false;
    if (this.surface !== 'source' && this.panelReady) {
      await this.flushPanel();
    }
    const step = this.undoStack.popUndo(this.session.doc, this.schedule.now());
    if (!step) return false;
    this.applyHistoryStep(step, 'undo');
    return true;
  }

  async redo(): Promise<boolean> {
    if (!this.session || this.readOnly) return false;
    if (this.surface !== 'source' && this.panelReady) {
      await this.flushPanel();
    }
    const step = this.undoStack.popRedo(this.session.doc, this.schedule.now());
    if (!step) return false;
    this.applyHistoryStep(step, 'redo');
    return true;
  }

  async saveNow(): Promise<boolean> {
    if (!this.fileLoaded || !this.session || this.readOnly) return false;
    const targetUri = this.resourceUri;
    this.clearSaveTimer();
    this.retryAttempt = 0;
    if (this.surface !== 'source' && this.panelReady) {
      await this.flushPanel();
    }
    let wrote = false;
    await this.enqueueIo(async () => {
      if (this.resourceUri !== targetUri) return;
      wrote = await this.performSave(targetUri, { forceOverwriteConflict: false });
      if (wrote && this.markersPending) {
        this.markersPending = false;
        this.emitStatus();
      }
    });
    return wrote;
  }

  pollDisk(): Promise<void> {
    if (!this.fileLoaded || !this.session || !this.resourceUri || this.disposed) {
      return Promise.resolve();
    }
    const targetUri = this.resourceUri;
    return this.enqueueIo(async () => {
      if (this.resourceUri !== targetUri) return;
      await this.checkDiskAndMerge(targetUri);
    });
  }

  async resolveConflict(choice: 'keepMine' | 'useDisk' | 'insertMarkers' | 'copyDisk'): Promise<void> {
    if (!this.conflict || !this.session) return;
    const targetUri = this.resourceUri;

    if (choice === 'copyDisk') {
      const ok = await this.io.copyText(this.conflict.diskLf);
      this.emitToPanel({
        type: 'notice',
        kind: ok ? 'info' : 'warning',
        text: ok
          ? 'Copied the disk version to the clipboard.'
          : 'Could not copy automatically. Choose Use disk version or Insert conflict markers.',
      });
      return;
    }

    if (this.surface !== 'source' && this.panelReady) {
      await this.flushPanel();
    }

    await this.enqueueIo(async () => {
      if (this.resourceUri !== targetUri || !this.session) return;
      // Re-read this.conflict after flushPanel so we never act on a stale conflict replaced by a poll.
      const active = this.conflict;
      if (!active) return;

      if (choice === 'keepMine') {
        const current = normalizeReadPayload(await this.io.readBytes(targetUri));
        if (!bytesEqual(current.bytes, active.diskBytes)) {
          this.reconcileDiskBytes(current.bytes, current.hostDecoded);
          return;
        }
        this.baseLf = active.diskLf;
        this.lastDiskBytes = active.diskBytes;
        this.lastByteLength = active.diskBytes.length;
        this.encoding = active.diskEncoding;
        this.eol = active.diskEol;
        this.hostDecoded = active.diskHostDecoded;
        this.conflict = null;
        this.markersPending = false;
        this.clearConflictStrip();
        await this.performSave(targetUri, { forceOverwriteConflict: true });
        return;
      }

      if (choice === 'useDisk') {
        const beforeDoc = this.session.doc;
        const fromVersion = this.session.version;
        const res = this.session.acceptForeign(active.diskLf, null, 'press');
        if (res) {
          this.undoStack.recordLocal(res.entry.changes, beforeDoc, this.schedule.now(), true);
          this.broadcastEntries(fromVersion, [res.entry]);
          this.options.onSourceSync?.(this.session.text, res.entry.changes, 'press');
        }
        this.baseLf = active.diskLf;
        this.lastDiskBytes = active.diskBytes;
        this.lastByteLength = active.diskBytes.length;
        this.encoding = active.diskEncoding;
        this.eol = active.diskEol;
        this.hostDecoded = active.diskHostDecoded;
        this.conflict = null;
        this.markersPending = false;
        this.lastError = null;
        this.clearConflictStrip();
        this.emitToPanel({
          type: 'notice',
          kind: 'info',
          text: 'Loaded the version from disk. Press Undo if you want your previous text back.',
        });
        this.emitStatus();
        return;
      }

      if (choice === 'insertMarkers') {
        // Recompute merge against the LATEST session text so edits typed after conflict detection survive.
        const fresh = safeMerge(
          this.baseLf,
          this.session.text,
          active.diskLf,
          'ours',
          { log: (level, message) => this.log(level, message) },
          { exactBase: true },
        );

        if (fresh.conflicts.length === 0) {
          const beforeDoc = this.session.doc;
          const fromVersion = this.session.version;
          const res = this.session.acceptForeign(fresh.text, null, 'merge');
          if (res) {
            this.undoStack.recordLocal(res.entry.changes, beforeDoc, this.schedule.now(), true);
            this.broadcastEntries(fromVersion, [res.entry]);
            this.options.onSourceSync?.(this.session.text, res.entry.changes, 'merge');
          }
          this.baseLf = active.diskLf;
          this.lastDiskBytes = active.diskBytes;
          this.lastByteLength = active.diskBytes.length;
          this.encoding = active.diskEncoding;
          this.eol = active.diskEol;
          this.hostDecoded = active.diskHostDecoded;
          this.conflict = null;
          this.clearConflictStrip();
          if (this.autoSave && !this.readOnly && this.session.text !== active.diskLf) {
            this.scheduleSave();
          }
          this.emitStatus();
          return;
        }

        const built = buildConflictMarkerText(fresh.text, fresh.conflicts);
        if (!built.ok) {
          this.emitToPanel({ type: 'notice', kind: 'warning', text: built.reason, sticky: true });
          this.emitStatus();
          return;
        }

        const beforeDoc = this.session.doc;
        const fromVersion = this.session.version;
        const res = this.session.acceptForeign(built.text, null, 'press');
        if (res) {
          this.undoStack.recordLocal(res.entry.changes, beforeDoc, this.schedule.now(), true);
          this.broadcastEntries(fromVersion, [res.entry]);
          this.options.onSourceSync?.(this.session.text, res.entry.changes, 'press');
        }
        this.baseLf = active.diskLf;
        this.lastDiskBytes = active.diskBytes;
        this.lastByteLength = active.diskBytes.length;
        this.encoding = active.diskEncoding;
        this.eol = active.diskEol;
        this.hostDecoded = active.diskHostDecoded;
        this.conflict = null;
        this.markersPending = true;
        this.clearSaveTimer();
        this.clearConflictStrip();
        this.emitToPanel({
          type: 'notice',
          kind: 'info',
          text: 'Inserted conflict markers. Auto-save stays paused until all conflict blocks are resolved or you click Save.',
        });
        this.emitStatus();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearSaveTimer();
    this.setPollingActive(false);
    if (this.mergedTimer !== null) {
      this.schedule.clearTimeout(this.mergedTimer);
      this.mergedTimer = null;
    }
    for (const resolve of this.flushWaiters.values()) resolve(false);
    this.flushWaiters.clear();
    this.listeners.clear();
  }

  private isMarkersSavePaused(): boolean {
    if (!this.markersPending || !this.session) return false;
    if (!MARKER_OPENER_RE.test(this.session.text)) {
      this.markersPending = false;
      return false;
    }
    return true;
  }

  private onLocalMutation(): void {
    this.lastError = null;
    this.retryAttempt = 0;
    this.unchangedPollStreak = 0;
    this.refreshActiveConflict();
    if (this.autoSave && !this.conflict && !this.isMarkersSavePaused()) {
      this.scheduleSave();
    }
    this.emitStatus();
  }

  /** Re-evaluates any active conflict without disk I/O so counts stay current and clear on undo-to-base/disk. */
  private refreshActiveConflict(): void {
    if (!this.conflict || !this.session) return;
    const active = this.conflict;
    if (this.session.text === active.diskLf) {
      this.baseLf = active.diskLf;
      this.encoding = active.diskEncoding;
      this.eol = active.diskEol;
      this.hostDecoded = active.diskHostDecoded;
      this.conflict = null;
      this.clearConflictStrip();
      return;
    }
    if (this.session.text === this.baseLf) {
      // User undid back to base: merge disk cleanly right away.
      const fromVersion = this.session.version;
      const res = this.session.acceptForeign(active.diskLf, null, 'merge');
      if (res) {
        this.undoStack.onForeignChange(res.entry.changes);
        this.broadcastEntries(fromVersion, [res.entry]);
        this.options.onSourceSync?.(this.session.text, res.entry.changes, 'merge');
      }
      this.baseLf = active.diskLf;
      this.encoding = active.diskEncoding;
      this.eol = active.diskEol;
      this.hostDecoded = active.diskHostDecoded;
      this.conflict = null;
      this.clearConflictStrip();
      return;
    }
    const fresh = safeMerge(
      this.baseLf,
      this.session.text,
      active.diskLf,
      'ours',
      { log: (level, message) => this.log(level, message) },
      { exactBase: true },
    );
    if (fresh.conflicts.length !== active.conflictCount) {
      this.conflict = { ...active, conflictCount: fresh.conflicts.length };
      if (fresh.conflicts.length > 0) {
        this.showConflictStrip(fresh.conflicts.length);
      } else {
        // The user removed the overlap: apply the clean merge immediately.
        const fromVersion = this.session.version;
        const res = this.session.acceptForeign(fresh.text, null, 'merge');
        if (res) {
          this.undoStack.onForeignChange(res.entry.changes);
          this.broadcastEntries(fromVersion, [res.entry]);
          this.options.onSourceSync?.(this.session.text, res.entry.changes, 'merge');
        }
        this.baseLf = active.diskLf;
        this.encoding = active.diskEncoding;
        this.eol = active.diskEol;
        this.hostDecoded = active.diskHostDecoded;
        this.conflict = null;
        this.clearConflictStrip();
      }
    }
  }

  private applyHistoryStep(step: ChangeSet, reason: 'undo' | 'redo'): void {
    if (!this.session) return;
    const newLf = step.apply(this.session.doc).toString();
    const fromVersion = this.session.version;
    const changes: { from: number; to: number; insert: string }[] = [];
    step.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      changes.push({ from: fromA, to: toA, insert: inserted.toString() });
    });
    const entry = this.session.logOwn(changes, reason);
    if (this.session.text !== newLf) {
      this.session.reseed(newLf);
      this.sendInit('resync');
      this.options.onSourceSync?.(this.session.text, null, reason);
    } else {
      this.broadcastEntries(fromVersion, [entry]);
      this.options.onSourceSync?.(this.session.text, entry.changes, reason);
    }
    this.onLocalMutation();
  }

  private enqueueIo(task: () => Promise<void>): Promise<void> {
    const run = this.ioChain.then(async () => {
      if (this.disposed) return;
      await task();
    });
    this.ioChain = run.catch((error: unknown) => {
      this.log('error', `Unexpected I/O error: ${errorMessage(error)}`, error);
    });
    return run;
  }

  private currentPollDelayMs(): number {
    if (this.unchangedPollStreak < 4) return this.pollIntervalMs;
    if (this.unchangedPollStreak < 10) return Math.min(this.maxPollIntervalMs, this.pollIntervalMs * 2);
    return this.maxPollIntervalMs;
  }

  private armPollTimer(): void {
    if (this.pollTimer !== null) {
      this.schedule.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.pollingEnabled || this.disposed || this.pollIntervalMs <= 0) return;
    this.pollTimer = this.schedule.setTimeout(() => {
      this.pollTimer = null;
      void this.pollDisk().finally(() => {
        if (this.pollingEnabled && !this.disposed) this.armPollTimer();
      });
    }, this.currentPollDelayMs());
  }

  private scheduleSave(delayMs = this.autoSaveDelayMs): void {
    if (this.readOnly || this.conflict || this.isMarkersSavePaused() || this.disposed) return;
    const targetUri = this.resourceUri;
    this.clearSaveTimer();
    this.saveTimer = this.schedule.setTimeout(() => {
      this.saveTimer = null;
      if (
        this.resourceUri !== targetUri ||
        !this.dirty ||
        this.readOnly ||
        this.conflict ||
        this.isMarkersSavePaused() ||
        this.disposed
      ) {
        return;
      }
      if (this.saving) {
        this.saveQueuedAfterIo = true;
        return;
      }
      void this.enqueueIo(async () => {
        if (this.resourceUri !== targetUri) return;
        await this.performSave(targetUri, { forceOverwriteConflict: false });
      });
    }, delayMs);
  }

  private scheduleRetrySave(): void {
    if (
      !this.autoSave ||
      !this.dirty ||
      this.readOnly ||
      this.conflict ||
      this.isMarkersSavePaused() ||
      this.disposed
    ) {
      return;
    }
    const idx = Math.min(this.retryAttempt, RETRY_BACKOFF_MS.length - 1);
    const delay = RETRY_BACKOFF_MS[idx]!;
    this.retryAttempt++;
    this.scheduleSave(delay);
  }

  private clearSaveTimer(): void {
    if (this.saveTimer !== null) {
      this.schedule.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private async checkDiskAndMerge(
    expectedUri: string,
  ): Promise<'unchanged' | 'merged' | 'conflict' | 'transient_bad' | 'error'> {
    if (!this.session || !expectedUri || this.resourceUri !== expectedUri) return 'unchanged';
    let raw: { bytes: Uint8Array; hostDecoded: boolean };
    try {
      raw = normalizeReadPayload(await this.io.readBytes(expectedUri));
    } catch (error) {
      this.log('warn', `Background read failed: ${errorMessage(error)}`, error);
      return 'error';
    }
    if (this.resourceUri !== expectedUri) return 'unchanged';
    if (bytesEqual(raw.bytes, this.lastDiskBytes) && raw.hostDecoded === this.hostDecoded) {
      this.pendingBadBytes = null;
      this.unchangedPollStreak++;
      if (this.lastError && !this.dirty) {
        this.lastError = null;
        this.emitStatus();
      }
      return 'unchanged';
    }
    this.unchangedPollStreak = 0;
    return this.reconcileDiskBytes(raw.bytes, raw.hostDecoded);
  }

  private reconcileDiskBytes(
    bytes: Uint8Array,
    hostDecoded: boolean,
  ): 'unchanged' | 'merged' | 'conflict' | 'transient_bad' | 'error' {
    if (!this.session) return 'unchanged';
    const decoded = decodeFileBytes(bytes, hostDecoded);
    if (!decoded.ok) {
      // Guard against catching a non-atomic external write mid multi-byte character:
      // require two consecutive identical undecodable reads before switching read-only.
      if (!this.decodeReadOnly && (!this.pendingBadBytes || !bytesEqual(this.pendingBadBytes, bytes))) {
        this.pendingBadBytes = bytes;
        this.log('warn', `Ignoring single undecodable read until confirmed: ${decoded.reason}`);
        return 'transient_bad';
      }
      this.pendingBadBytes = null;
      this.lastDiskBytes = bytes;
      this.lastByteLength = bytes.length;
      this.hostDecoded = hostDecoded;
      const flipped = !this.decodeReadOnly;
      this.decodeReadOnly = true;
      if (flipped) {
        if (this.surface === 'edit') {
          this.surface = 'view';
          this.lastRichMode = 'view';
          this.options.onSurfaceChange?.('view', this.lastViewState.topLine);
        }
        this.sendInit('resync');
        this.emitToPanel({ type: 'notice', kind: 'warning', text: decoded.reason, sticky: true });
      }
      this.emitStatus();
      return 'error';
    }

    // Valid read clears any pending bad-read buffer and recovers from a transient decodeReadOnly lock.
    this.pendingBadBytes = null;
    let recoveredWritable = false;
    if (this.decodeReadOnly) {
      this.decodeReadOnly = false;
      recoveredWritable = !this.readOnly;
      if (recoveredWritable) {
        this.lastRichMode = 'edit';
        if (this.surface === 'view') {
          this.surface = 'edit';
          this.options.onSurfaceChange?.('edit', this.lastViewState.topLine);
        }
        this.sendInit('resync');
        this.emitToPanel({
          type: 'notice',
          kind: 'info',
          text: 'File encoding is valid again; editing has been restored.',
        });
      }
    }

    const diskLf = decoded.lfText;
    if (diskLf === this.session.text) {
      this.lastDiskBytes = bytes;
      this.lastByteLength = bytes.length;
      this.encoding = decoded.encoding;
      this.eol = decoded.eol;
      this.hostDecoded = decoded.hostDecoded;
      this.baseLf = diskLf;
      this.lastError = null;
      this.retryAttempt = 0;
      if (this.conflict) {
        this.conflict = null;
        this.clearConflictStrip();
      }
      this.emitStatus();
      return 'unchanged';
    }

    if (this.session.text === this.baseLf) {
      const fromVersion = this.session.version;
      const res = this.session.acceptForeign(diskLf, null, 'merge');
      if (res) {
        this.undoStack.onForeignChange(res.entry.changes);
        this.broadcastEntries(fromVersion, [res.entry]);
        this.options.onSourceSync?.(this.session.text, res.entry.changes, 'merge');
      }
      this.baseLf = diskLf;
      this.lastDiskBytes = bytes;
      this.lastByteLength = bytes.length;
      this.encoding = decoded.encoding;
      this.eol = decoded.eol;
      this.hostDecoded = decoded.hostDecoded;
      this.lastError = null;
      this.retryAttempt = 0;
      this.lastMergedAt = formatClock(this.schedule.now());
      this.flashMergedBadge();
      if (this.conflict) {
        this.conflict = null;
        this.clearConflictStrip();
      }
      this.emitStatus();
      return 'merged';
    }

    const merge = safeMerge(
      this.baseLf,
      this.session.text,
      diskLf,
      'ours',
      { log: (level, message) => this.log(level, message) },
      { exactBase: true },
    );

    if (merge.conflicts.length === 0) {
      const fromVersion = this.session.version;
      const res = this.session.acceptForeign(merge.text, null, 'merge');
      if (res) {
        this.undoStack.onForeignChange(res.entry.changes);
        this.broadcastEntries(fromVersion, [res.entry]);
        this.options.onSourceSync?.(this.session.text, res.entry.changes, 'merge');
      }
      this.baseLf = diskLf;
      this.lastDiskBytes = bytes;
      this.lastByteLength = bytes.length;
      this.encoding = decoded.encoding;
      this.eol = decoded.eol;
      this.hostDecoded = decoded.hostDecoded;
      this.lastError = null;
      this.lastMergedAt = formatClock(this.schedule.now());
      this.flashMergedBadge();
      if (this.conflict) {
        this.conflict = null;
        this.clearConflictStrip();
      }
      if (this.autoSave && !this.readOnly && !this.isMarkersSavePaused()) {
        if (this.session.text !== diskLf) this.scheduleSave();
      }
      this.emitStatus();
      return 'merged';
    }

    this.clearSaveTimer();
    this.lastDiskBytes = bytes;
    this.lastByteLength = bytes.length;
    this.conflict = {
      diskLf,
      diskBytes: bytes,
      diskEncoding: decoded.encoding,
      diskEol: decoded.eol,
      diskHostDecoded: decoded.hostDecoded,
      conflictCount: merge.conflicts.length,
    };
    this.showConflictStrip(merge.conflicts.length);
    this.emitStatus();
    return 'conflict';
  }

  private async performSave(expectedUri: string, opts: { forceOverwriteConflict: boolean }): Promise<boolean> {
    if (!this.session || !expectedUri || this.resourceUri !== expectedUri || this.readOnly) return false;
    if (this.conflict && !opts.forceOverwriteConflict) return false;

    this.saving = true;
    this.lastError = null;
    this.emitStatus();

    try {
      if (!opts.forceOverwriteConflict) {
        const outcome = await this.checkDiskAndMerge(expectedUri);
        if (this.resourceUri !== expectedUri) {
          this.saving = false;
          this.saveQueuedAfterIo = false;
          return false;
        }
        if (outcome === 'conflict') {
          this.saving = false;
          this.saveQueuedAfterIo = false;
          this.emitStatus();
          return false;
        }
        if (outcome === 'transient_bad' || outcome === 'error') {
          this.lastError = 'Save paused while re-reading file; retrying automatically.';
          this.saving = false;
          this.saveQueuedAfterIo = false;
          this.emitStatus();
          this.scheduleRetrySave();
          return false;
        }
      }

      if (!this.session || this.readOnly || this.resourceUri !== expectedUri) {
        this.saving = false;
        this.saveQueuedAfterIo = false;
        this.emitStatus();
        return false;
      }

      const lfSnapshot = this.session.text;
      if (lfSnapshot === this.baseLf) {
        this.saving = false;
        this.saveQueuedAfterIo = false;
        this.retryAttempt = 0;
        this.emitStatus();
        return true;
      }

      const encoded = encodeFilePayload(lfSnapshot, this.encoding, this.eol);
      if (encoded.bytes.length > MAX_SAFE_WRITE_BYTES || encoded.wireBytes > MAX_SAFE_WRITE_BYTES) {
        this.lastError = 'File exceeds the 10 MiB write limit.';
        this.saving = false;
        this.saveQueuedAfterIo = false;
        this.emitStatus();
        return false;
      }

      await this.io.writeFile(expectedUri, encoded);

      if (this.verifyWriteByReadback && this.resourceUri === expectedUri) {
        const readBack = normalizeReadPayload(await this.io.readBytes(expectedUri));
        if (!bytesEqual(readBack.bytes, encoded.bytes)) {
          // Keep previous baseLf so the user's buffer stays "ours" while reconciling what landed on disk.
          this.saving = false;
          this.saveQueuedAfterIo = false;
          if (bytesEqual(readBack.bytes, this.lastDiskBytes)) {
            this.lastError = 'Host did not persist saved bytes; check permissions and retry.';
            this.scheduleRetrySave();
          } else {
            const after = this.reconcileDiskBytes(readBack.bytes, readBack.hostDecoded);
            if (after !== 'conflict') {
              this.lastError = 'File on disk differed after save; check contents and retry.';
              this.scheduleRetrySave();
            }
          }
          this.emitStatus();
          return false;
        }
      }

      this.baseLf = lfSnapshot;
      this.lastDiskBytes = encoded.bytes;
      this.lastByteLength = encoded.bytes.length;
      this.lastSavedAt = formatClock(this.schedule.now());
      this.retryAttempt = 0;
      this.unchangedPollStreak = 0;
      this.saving = false;

      if ((this.saveQueuedAfterIo || this.dirty) && this.autoSave && !this.conflict && !this.isMarkersSavePaused()) {
        this.saveQueuedAfterIo = false;
        this.scheduleSave();
      } else {
        this.saveQueuedAfterIo = false;
      }

      this.emitStatus();
      return true;
    } catch (error) {
      this.lastError = `Save failed: ${errorMessage(error)}`;
      this.log('error', this.lastError, error);
      this.saving = false;
      this.saveQueuedAfterIo = false;
      this.emitStatus();
      this.scheduleRetrySave();
      return false;
    }
  }

  private flashMergedBadge(): void {
    this.mergedBadgeActive = true;
    if (this.mergedTimer !== null) this.schedule.clearTimeout(this.mergedTimer);
    this.mergedTimer = this.schedule.setTimeout(() => {
      this.mergedTimer = null;
      this.mergedBadgeActive = false;
      this.emitStatus();
    }, MERGED_BADGE_MS);
  }

  private showConflictStrip(count: number): void {
    const noun = count === 1 ? '1 place' : `${count} places`;
    const shown: StripMessage = {
      id: CONFLICT_MSG_ID,
      text: `The file changed on disk in ${noun} where you also edited. Auto-save is paused so neither change is lost.`,
      buttons: [
        { does: 'insertMarkers', label: 'Insert conflict markers' },
        { does: 'useDisk', label: 'Use disk version' },
        { does: 'keepMine', label: 'Keep mine' },
        { does: 'copyDisk', label: 'Copy disk text' },
      ],
      popped: false,
      more: null,
    };
    this.emitToPanel({ type: 'messages', shown });
  }

  private clearConflictStrip(): void {
    this.emitToPanel({ type: 'messages', shown: null });
  }

  private flushPanel(): Promise<boolean> {
    if (!this.panelReady || this.disposed) return Promise.resolve(true);
    const id = `f-${++this.flushCounter}`;
    return new Promise((resolve) => {
      const timer = this.schedule.setTimeout(() => {
        if (this.flushWaiters.delete(id)) resolve(false);
      }, FLUSH_WAIT_MS);
      this.flushWaiters.set(id, (clean) => {
        this.schedule.clearTimeout(timer);
        resolve(clean);
      });
      this.emitToPanel({ type: 'flush', id });
    });
  }

  private sendInit(reason: 'open' | 'resync'): void {
    if (!this.session) return;
    this.clientId = `ag-panel-${this.clientCounter++}`;
    const stamp = this.session.stamp();
    const docInfo: DocInfo = {
      uri: this.resourceUri,
      fileName: this.fileName,
      workspacePath: null,
      readOnly: this.readOnly,
    };
    const mode: Mode = this.readOnly ? 'view' : this.lastRichMode;
    const init: InitMessage = {
      type: 'init',
      protocol: PROTOCOL,
      clientId: this.clientId,
      text: this.session.text,
      version: this.session.version,
      hash: stamp.hash,
      length: stamp.length,
      mode,
      readOnly: this.readOnly,
      settings: this.settings,
      docInfo,
      reason,
      ...(reason === 'resync' ? { viewState: this.lastViewState } : {}),
    };
    this.emitToPanel(init);
    if (this.conflict) {
      this.showConflictStrip(this.conflict.conflictCount);
    }
  }

  private broadcastEntries(fromVersion: number, entries: readonly LogEntry[]): void {
    if (!this.session || !this.panelReady || entries.length === 0) return;
    const stamp = this.session.stamp();
    this.emitToPanel({
      type: 'updates',
      fromVersion,
      updates: toWire(entries),
      version: this.session.version,
      length: stamp.length,
      hash: stamp.hash,
    });
  }

  private emitToPanel(message: HostToPanel): void {
    for (const listener of [...this.listeners]) {
      listener(message);
    }
  }

  private emitStatus(): void {
    this.options.onStatus?.(this.getStatus());
  }

  private log(level: LogLevel, message: string, detail?: unknown): void {
    this.options.onLog?.(level, message, detail);
  }

  private reply(requestId: string | undefined, result: unknown): void {
    if (!requestId) return;
    this.emitToPanel({ type: 'reply', requestId, ok: true, result });
  }

  private replyError(requestId: string | undefined, error: string): void {
    if (!requestId) return;
    this.emitToPanel({ type: 'reply', requestId, ok: false, error });
  }

  private handlePush(m: PushMessage): void {
    if (!this.session) return;
    if (m.clientId !== this.clientId) return;
    if (this.readOnly) {
      this.emitToPanel({ type: 'pushRejected', reason: 'failed', version: this.session.version, clientId: m.clientId });
      return;
    }
    const prepared = this.session.preparePush(m.clientId, m.baseVersion, m.updates, m.expect);
    if (!prepared.ok) {
      if (prepared.reason === 'stale') {
        const missed = this.session.updatesSince(m.baseVersion);
        this.emitToPanel({
          type: 'pushRejected',
          reason: 'stale',
          version: this.session.version,
          clientId: m.clientId,
        });
        if (missed && missed.length > 0) {
          this.broadcastEntries(m.baseVersion, missed);
        } else {
          this.sendInit('resync');
        }
        return;
      }
      this.log('warn', `Push rejected (${prepared.reason}): ${prepared.detail}`);
      this.emitToPanel({
        type: 'pushRejected',
        reason: prepared.reason,
        version: this.session.version,
        clientId: m.clientId,
      });
      this.sendInit('resync');
      return;
    }

    const beforeDoc = this.session.doc;
    const fromVersion = this.session.version;
    const entries = this.session.commitPush(prepared);
    let composed: ChangeSet | null = null;
    if (!prepared.noop) {
      composed = prepared.updates[0]!;
      for (let i = 1; i < prepared.updates.length; i++) composed = composed.compose(prepared.updates[i]!);
      this.undoStack.recordLocal(composed, beforeDoc, this.schedule.now());
      if (this.surface === 'source') {
        this.options.onSourceSync?.(this.session.text, composed);
      }
    }
    this.broadcastEntries(fromVersion, entries);
    if (!prepared.noop) {
      this.onLocalMutation();
    } else {
      this.emitStatus();
    }
  }

  private handleCheck(m: CheckMessage): void {
    if (!this.session || m.clientId !== this.clientId) return;
    if (m.version < this.session.version) {
      const missed = this.session.updatesSince(m.version);
      if (missed && missed.length > 0) this.broadcastEntries(m.version, missed);
      else this.sendInit('resync');
      return;
    }
    const stamp = this.session.stamp();
    if (m.version === this.session.version && !sameStamp(stamp, m)) {
      this.emitToPanel({
        type: 'updates',
        fromVersion: this.session.version,
        updates: [],
        version: this.session.version,
        length: stamp.length,
        hash: stamp.hash,
      });
    }
  }

  private handleFeatureRequest(m: FeatureRequest): void {
    switch (m.type) {
      case 'resolveLinks': {
        const result: ResolveLinksResult = {};
        for (const target of m.targets) {
          if (target.trim().startsWith('#')) {
            result[target] = { status: 'ok', path: this.fileName, candidates: [this.fileName] };
          }
        }
        this.reply(m.requestId, result);
        return;
      }
      case 'listLinkTargets':
        this.reply(m.requestId, { items: [] });
        return;
      case 'openLink': {
        if (m.kind === 'web' && isHttpUrl(m.href)) {
          void this.io.openExternalLink(m.href).catch((error: unknown) => {
            this.emitToPanel({
              type: 'notice',
              kind: 'warning',
              text: `Could not open link: ${errorMessage(error)}`,
            });
          });
        } else if (m.kind === 'file' || m.kind === 'wikilink') {
          this.emitToPanel({
            type: 'notice',
            kind: 'info',
            text: 'Opening sibling files from inside the viewer is unavailable because file paths are isolated.',
          });
        }
        this.reply(m.requestId, undefined);
        return;
      }
      case 'searchTag':
        this.emitToPanel({
          type: 'notice',
          kind: 'info',
          text: 'Workspace tag search is unavailable in the single-file viewer.',
        });
        this.reply(m.requestId, undefined);
        return;
      case 'previewNote':
        this.reply(m.requestId, null);
        return;
      case 'embedNotes': {
        const result: EmbedNotesResult = {};
        for (const target of m.targets) {
          result[target] = { reason: 'Embedded notes require workspace file access.' };
        }
        this.reply(m.requestId, result);
        return;
      }
      case 'resolveImages': {
        const result: ResolveImagesResult = {};
        for (const src of m.sources) {
          if (this.settings.imagesAllowRemote && isAllowedRemoteImage(src)) {
            result[src] = { uri: src };
          } else if (/^data:image\//i.test(src.trim())) {
            result[src] = { uri: src };
          } else {
            result[src] = { reason: 'External and local relative images are disabled in the single-file viewer.' };
          }
        }
        this.reply(m.requestId, result);
        return;
      }
      case 'pickImage':
        this.emitToPanel({
          type: 'notice',
          kind: 'info',
          text: 'Picking local image files requires workspace file access.',
        });
        this.reply(m.requestId, null);
        return;
      case 'saveImage':
        this.replyError(m.requestId, 'Saving pasted image files into the folder requires workspace file access.');
        return;
      case 'prepareRename':
      case 'rename':
        this.reply(m.requestId, { refused: 'Rename is unavailable in the single-file viewer.' });
        return;
      case 'completions':
        this.reply(m.requestId, { from: m.at, items: [] });
        return;
      case 'codeActions':
        this.reply(m.requestId, { fixes: [] });
        return;
      case 'applyCodeAction':
        this.reply(m.requestId, { refused: 'Code actions are unavailable in the single-file viewer.' });
        return;
      case 'tellOutside': {
        const after = this.lastAnnouncedVersion;
        if (m.upTo > this.lastAnnouncedVersion) this.lastAnnouncedVersion = m.upTo;
        this.reply(m.requestId, { after });
        return;
      }
    }
  }

  private handlePanelMessage(m: PanelToHost): void {
    if (this.disposed) return;
    switch (m.type) {
      case 'ready':
        this.panelReady = true;
        if (this.fileLoaded) {
          this.sendInit('open');
          if (this.decodeReadOnly) {
            this.emitToPanel({
              type: 'notice',
              kind: 'warning',
              text: 'File could not be decoded strictly as UTF-8 or UTF-16. Opened read-only to protect its bytes.',
              sticky: true,
            });
          }
        }
        return;
      case 'push':
        this.handlePush(m);
        return;
      case 'check':
        this.handleCheck(m);
        return;
      case 'flushed': {
        const waiter = this.flushWaiters.get(m.id);
        if (waiter) {
          this.flushWaiters.delete(m.id);
          waiter(m.clean);
        }
        return;
      }
      case 'resyncRequest':
        this.log('warn', `Panel requested resync: ${m.reason}`);
        if (this.fileLoaded) this.sendInit('resync');
        return;
      case 'fault':
        this.log('error', `Panel sync fault (${m.kind}): ${m.detail}`);
        if (this.fileLoaded) this.sendInit('resync');
        return;
      case 'viewState':
        this.lastViewState = {
          selection: m.selection,
          topLine: m.topLine,
          topOffsetPx: m.topOffsetPx,
          mode: m.mode,
        };
        return;
      case 'focus':
      case 'scrolled':
      case 'stamp':
      case 'testResult':
        return;
      case 'showSource':
        void this.switchSurface('source');
        return;
      case 'switchView':
        void this.switchSurface(m.to);
        return;
      case 'reloadView':
        if (this.fileLoaded) this.sendInit('resync');
        return;
      case 'startFailed':
        this.lastError = `Editor failed to start: ${m.detail}`;
        this.log('error', this.lastError);
        this.emitStatus();
        return;
      case 'showLog':
      case 'openSetting':
      case 'openMergeEditor':
        return;
      case 'messagePressed':
        if (m.message === CONFLICT_MSG_ID) {
          if (
            m.button === 'keepMine' ||
            m.button === 'useDisk' ||
            m.button === 'insertMarkers' ||
            m.button === 'copyDisk'
          ) {
            void this.resolveConflict(m.button);
          }
        }
        return;
      case 'log':
        this.log(m.level, m.message, m.detail);
        return;
      default:
        this.handleFeatureRequest(m);
        return;
    }
  }
}
