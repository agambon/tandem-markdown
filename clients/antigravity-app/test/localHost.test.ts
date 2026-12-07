import { ChangeSet } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { stampOf } from '../../../src/core/hash';
import { textOf } from '../../../src/core/positions';
import { PROTOCOL, type HostToPanel, type InitMessage, type Schedule } from '../../../src/core/protocol';
import { readConflict } from '../../../src/panel/markdown/conflictMarkers';
import { formatCommentsForModel, lineRangeForOffsets } from '../src/comments';
import { AntigravityHost, buildConflictMarkerText, type FileIo, type ReadFilePayload } from '../src/localHost';

function fakeSchedule() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const schedule: Schedule = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  return {
    schedule,
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pendingCount: () => timers.size,
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeMemoryIo(initial: string, initialUri = 'antigravity-file://id/note.md') {
  const files = new Map<string, { bytes: Uint8Array; hostDecoded: boolean }>();
  files.set(initialUri, { bytes: new TextEncoder().encode(initial), hostDecoded: false });
  const writes: { uri: string; text: string; bytes: Uint8Array }[] = [];
  const copied: string[] = [];
  const openedLinks: string[] = [];

  let failReads = 0;
  let failWrites = 0;
  let writeBlocker: (() => void) | null = null;
  let blockNextWrite = false;
  let dropNextWrite = false;
  let overwriteOnNextWrite: string | null = null;
  let copyResult = true;

  const io: FileIo = {
    async readBytes(uri): Promise<ReadFilePayload> {
      if (failReads > 0) {
        failReads--;
        throw new Error('Transient read failure');
      }
      const entry = files.get(uri);
      if (!entry) throw new Error(`Missing file: ${uri}`);
      return { bytes: new Uint8Array(entry.bytes), hostDecoded: entry.hostDecoded };
    },
    async writeFile(uri, encoded) {
      if (blockNextWrite) {
        blockNextWrite = false;
        await new Promise<void>((resolve) => {
          writeBlocker = resolve;
        });
      }
      if (failWrites > 0) {
        failWrites--;
        throw new Error('Transient write failure');
      }
      const bytes = new Uint8Array(encoded.bytes);
      writes.push({ uri, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes), bytes });
      if (dropNextWrite) {
        dropNextWrite = false;
        return;
      }
      if (overwriteOnNextWrite !== null) {
        const text = overwriteOnNextWrite;
        overwriteOnNextWrite = null;
        files.set(uri, { bytes: new TextEncoder().encode(text), hostDecoded: false });
        return;
      }
      files.set(uri, { bytes, hostDecoded: false });
    },
    async openExternalLink(url) {
      openedLinks.push(url);
    },
    async copyText(text) {
      copied.push(text);
      return copyResult;
    },
  };

  return {
    io,
    writes,
    copied,
    openedLinks,
    setDisk(text: string, uri = initialUri, hostDecoded = false) {
      files.set(uri, { bytes: new TextEncoder().encode(text), hostDecoded });
    },
    setDiskBytes(bytes: Uint8Array, uri = initialUri, hostDecoded = false) {
      files.set(uri, { bytes: new Uint8Array(bytes), hostDecoded });
    },
    getDisk(uri = initialUri) {
      const entry = files.get(uri);
      return entry ? new TextDecoder('utf-8', { fatal: false }).decode(entry.bytes) : '';
    },
    failNextReads(count: number) {
      failReads = count;
    },
    failNextWrites(count: number) {
      failWrites = count;
    },
    deferNextWrite() {
      blockNextWrite = true;
    },
    releaseWrite() {
      const fn = writeBlocker;
      writeBlocker = null;
      fn?.();
    },
    dropNextWriteSilently() {
      dropNextWrite = true;
    },
    overwriteDiskDuringNextWrite(text: string) {
      overwriteOnNextWrite = text;
    },
    setCopyResult(ok: boolean) {
      copyResult = ok;
    },
  };
}

async function setupHost(
  initial: string,
  opts: {
    writable?: boolean;
    verifyWriteByReadback?: boolean;
    hostDecoded?: boolean;
    pollIntervalMs?: number;
  } = {},
) {
  const uri = 'antigravity-file://id/note.md';
  const clock = fakeSchedule();
  const mem = makeMemoryIo(initial, uri);
  if (opts.hostDecoded) mem.setDisk(initial, uri, true);
  const received: HostToPanel[] = [];
  let clientId = '';
  let panelVersion = 0;
  const host = new AntigravityHost({
    io: mem.io,
    schedule: clock.schedule,
    autoSaveDelayMs: 200,
    pollIntervalMs: opts.pollIntervalMs ?? 0,
    verifyWriteByReadback: opts.verifyWriteByReadback ?? false,
  });
  host.bridge.onMessage((m) => {
    received.push(m);
    if (m.type === 'init') {
      clientId = m.clientId;
      panelVersion = m.version;
    }
    if (m.type === 'updates') {
      panelVersion = m.version;
    }
    if (m.type === 'flush') host.bridge.post({ type: 'flushed', id: m.id, clean: true });
  });
  host.bridge.post({ type: 'ready', protocol: PROTOCOL });
  await host.openFile('note.md', uri, opts.writable ?? true);
  return {
    host,
    mem,
    clock,
    received,
    uri,
    getClientId: () => clientId,
    getVersion: () => panelVersion,
    pushEdit(from: number, to: number, insert: string, version = panelVersion) {
      const before = textOf(host.text);
      const cs = ChangeSet.of({ from, to, insert }, before.length);
      const after = cs.apply(before);
      host.bridge.post({
        type: 'push',
        clientId,
        baseVersion: version,
        updates: [cs.toJSON()],
        expect: stampOf(after),
      });
    },
  };
}

describe('AntigravityHost', () => {
  it('merges non-overlapping agent edits during read-before-write without overwriting agent work', async () => {
    const initial = '# Spec\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n';
    const { host, mem, pushEdit } = await setupHost(initial);
    host.setAutoSave(false);

    const pos = host.text.indexOf('First');
    pushEdit(pos, pos + 5, 'Updated first');
    expect(host.text).toContain('Updated first paragraph.');

    mem.setDisk('# Spec\n\nFirst paragraph.\n\nSecond paragraph.\n\nAgent revised third paragraph.\n');

    const ok = await host.saveNow();
    expect(ok).toBe(true);
    expect(host.text).toContain('Updated first paragraph.');
    expect(host.text).toContain('Agent revised third paragraph.');
    expect(mem.getDisk()).toBe(host.text);
  });

  it('auto-saves after debounce and re-saves edits typed during an in-flight write', async () => {
    const { host, mem, clock, pushEdit } = await setupHost('hello\n');
    pushEdit(5, 5, ' world');
    expect(mem.writes.length).toBe(0);

    // Pause the first write while in flight, then type again before it resolves.
    mem.deferNextWrite();
    clock.advance(200);
    await flushMicrotasks();

    pushEdit(host.text.indexOf('\n'), host.text.indexOf('\n'), '!');
    clock.advance(200);
    await flushMicrotasks();

    // Release the first write; host should queue and run a follow-up auto-save with '!'.
    mem.releaseWrite();
    await flushMicrotasks();
    expect(mem.writes.length).toBe(1);
    expect(mem.getDisk()).toBe('hello world\n');

    clock.advance(200);
    await flushMicrotasks();
    expect(mem.writes.length).toBe(2);
    expect(mem.getDisk()).toBe('hello world!\n');
    expect(host.dirty).toBe(false);
  });

  it('retries failed pre-read and writeFile with backoff and clears error on recovery', async () => {
    const { host, mem, clock, pushEdit } = await setupHost('draft\n');
    mem.failNextReads(1);
    pushEdit(5, 5, ' v2');

    clock.advance(200);
    await flushMicrotasks();
    expect(host.getStatus().phase).toBe('error');
    expect(mem.writes.length).toBe(0);

    // Next attempt reads cleanly, fails writeFile once.
    mem.failNextWrites(1);
    clock.advance(1000);
    await flushMicrotasks();
    expect(host.getStatus().phase).toBe('error');
    expect(host.getStatus().errorMessage).toContain('Save failed');

    // Second backoff retry succeeds and clears lastError.
    clock.advance(2000);
    await flushMicrotasks();
    expect(host.getStatus().phase).toBe('saved');
    expect(host.getStatus().errorMessage).toBeNull();
    expect(mem.getDisk()).toBe('draft v2\n');
  });

  it('pauses auto-save on conflict, keeps later edits, and holds save while markers remain', async () => {
    const initial = 'Line one\nShared sentence here.\nLine three\n';
    const { host, mem, clock, pushEdit, received } = await setupHost(initial);

    const start = host.text.indexOf('Shared');
    pushEdit(start, start + 'Shared sentence here.'.length, 'User version.');

    mem.setDisk('Line one\nAgent version.\nLine three\n');
    const saved = await host.saveNow();
    expect(saved).toBe(false);
    expect(host.activeConflict).not.toBeNull();
    expect(host.getStatus().phase).toBe('conflict');
    expect(mem.getDisk()).toBe('Line one\nAgent version.\nLine three\n');
    expect(received.some((m) => m.type === 'messages' && m.shown !== null)).toBe(true);

    // User types an additional sentence in Line three after the conflict appeared.
    const tail = host.text.indexOf('Line three') + 'Line three'.length;
    pushEdit(tail, tail, ' plus extra');

    // Auto-save must stay paused while conflict is active.
    clock.advance(500);
    await flushMicrotasks();
    expect(mem.writes.length).toBe(0);

    // Resolving with insertMarkers keeps the later Line three edit intact.
    await host.resolveConflict('insertMarkers');
    expect(host.activeConflict).toBeNull();
    expect(host.hasPendingMarkers).toBe(true);
    expect(host.text).toContain('<<<<<<< Yours\nUser version.\n=======\nAgent version.\n>>>>>>> Disk');
    expect(host.text).toContain('Line three plus extra');

    // Auto-save MUST remain paused while conflict markers remain, even if the user edits elsewhere.
    pushEdit(host.text.length, host.text.length, 'Footnote\n');
    clock.advance(1000);
    await flushMicrotasks();
    expect(mem.writes.length).toBe(0);

    // Removing the marker block resumes auto-save cleanly.
    const openIdx = host.text.indexOf('<<<<<<< Yours');
    const closeIdx = host.text.indexOf('>>>>>>> Disk') + '>>>>>>> Disk'.length;
    pushEdit(openIdx, closeIdx, 'Resolved sentence.');
    expect(host.hasPendingMarkers).toBe(false);
    clock.advance(200);
    await flushMicrotasks();
    expect(mem.writes.length).toBe(1);
    expect(mem.getDisk()).toContain('Resolved sentence.');
    expect(mem.getDisk()).toContain('Line three plus extra');
  });

  it('clears markersPending status immediately on explicit Save', async () => {
    const { host, mem, pushEdit } = await setupHost('alpha\n');
    pushEdit(0, 5, 'user');
    mem.setDisk('agent\n');
    await host.pollDisk();
    await host.resolveConflict('insertMarkers');
    expect(host.getStatus().markersPending).toBe(true);

    const wrote = await host.saveNow();
    expect(wrote).toBe(true);
    expect(host.getStatus().markersPending).toBe(false);
    expect(host.getStatus().phase).toBe('saved');
    expect(mem.getDisk()).toContain('<<<<<<< Yours');
  });

  it('supports useDisk (with Undo back to user text) and copyDisk notices', async () => {
    const { host, mem, pushEdit, received } = await setupHost('Hello world\n');
    host.setAutoSave(false);
    pushEdit(6, 11, 'Editor');
    mem.setDisk('Hello Agent\n');
    await host.pollDisk();

    await host.resolveConflict('copyDisk');
    expect(mem.copied).toEqual(['Hello Agent\n']);
    expect(host.activeConflict).not.toBeNull();

    mem.setCopyResult(false);
    await host.resolveConflict('copyDisk');
    expect(received.some((m) => m.type === 'notice' && m.kind === 'warning')).toBe(true);

    await host.resolveConflict('useDisk');
    expect(host.activeConflict).toBeNull();
    expect(host.text).toBe('Hello Agent\n');

    expect(await host.undo()).toBe(true);
    expect(host.text).toBe('Hello Editor\n');
  });

  it('supports keepMine after acknowledging disk version, unless disk moved again', async () => {
    const { host, mem, pushEdit } = await setupHost('Hello world\n');
    host.setAutoSave(false);
    pushEdit(6, 11, 'Author');
    mem.setDisk('Hello Gemini\n');
    await host.pollDisk();
    expect(host.activeConflict).not.toBeNull();

    mem.setDisk('Hello Claude\n');
    await host.resolveConflict('keepMine');
    expect(host.activeConflict).not.toBeNull();
    expect(mem.getDisk()).toBe('Hello Claude\n');

    await host.resolveConflict('keepMine');
    expect(host.activeConflict).toBeNull();
    expect(mem.getDisk()).toBe('Hello Author\n');
  });

  it('requires two identical bad reads before locking read-only and recovers on a valid read', async () => {
    const { host, mem } = await setupHost('valid text\n');
    const halfUtf8 = new Uint8Array([0x76, 0x61, 0x6c, 0xc3]); // truncated 2-byte UTF-8 sequence

    mem.setDiskBytes(halfUtf8);
    await host.pollDisk();
    expect(host.readOnly).toBe(false);

    // Second identical undecodable read confirms it and flips read-only + view surface.
    await host.pollDisk();
    expect(host.readOnly).toBe(true);
    expect(host.currentSurface).toBe('view');
    expect(host.getStatus().phase).toBe('readonly');

    // Valid read restores writability automatically and merges the new content.
    mem.setDisk('valid café\n');
    await host.pollDisk();
    expect(host.readOnly).toBe(false);
    expect(host.currentSurface).toBe('edit');
    expect(host.text).toBe('valid café\n');
  });

  it('isolates writes and switches cleanly when openFile moves to a new URI', async () => {
    const uriB = 'antigravity-file://id/other.md';
    const { host, mem, uri: uriA, pushEdit } = await setupHost('file A\n');
    mem.setDisk('file B\n', uriB);

    pushEdit(6, 6, ' edited');
    // openFile flushes and saves file A before switching state to file B.
    await host.openFile('other.md', uriB, true);
    expect(host.currentFileName).toBe('other.md');
    expect(host.text).toBe('file B\n');
    expect(mem.getDisk(uriA)).toBe('file A edited\n');
    expect(mem.getDisk(uriB)).toBe('file B\n');
  });

  it('detects write read-back mismatches without dropping user edits', async () => {
    const { host, mem, pushEdit } = await setupHost('start\n', { verifyWriteByReadback: true });
    host.setAutoSave(false);
    pushEdit(0, 5, 'mine');

    // Host drops write silently.
    mem.dropNextWriteSilently();
    expect(await host.saveNow()).toBe(false);
    expect(host.dirty).toBe(true);
    expect(host.text).toBe('mine\n');
    expect(host.getStatus().phase).toBe('error');

    // External writer overwrites the same word between writeFile and read-back.
    mem.overwriteDiskDuringNextWrite('theirs\n');
    expect(await host.saveNow()).toBe(false);
    expect(host.activeConflict).not.toBeNull();
    expect(host.text).toBe('mine\n');
    expect(host.activeConflict?.diskLf).toBe('theirs\n');
  });

  it('opens host-decoded text containing U+FFFD as read-only', async () => {
    const { host } = await setupHost('bad \uFFFD byte\n', { hostDecoded: true });
    expect(host.readOnly).toBe(true);
    expect(host.getStatus().phase).toBe('readonly');
    expect(await host.saveNow()).toBe(false);
  });

  it('records Raw Source edits via applySourceEdit and toggles mode via setWritable', async () => {
    const { host, mem } = await setupHost('hello\n');
    host.setAutoSave(false);
    await host.switchSurface('source');
    const cs = ChangeSet.of({ from: 5, insert: ' source' }, host.text.length);
    host.applySourceEdit(cs, 'hello source\n');
    expect(host.text).toBe('hello source\n');
    expect(await host.saveNow()).toBe(true);
    expect(mem.getDisk()).toBe('hello source\n');

    await host.switchSurface('edit');
    host.setWritable(false);
    expect(host.readOnly).toBe(true);
    expect(host.currentSurface).toBe('view');
    host.setWritable(true);
    expect(host.readOnly).toBe(false);
  });

  it('reuses CRLF line endings when saving edited text', async () => {
    const { host, mem, pushEdit } = await setupHost('one\r\ntwo\r\n');
    host.setAutoSave(false);
    expect(host.text).toBe('one\ntwo\n');
    pushEdit(4, 7, 'TWO');
    await host.saveNow();
    expect(mem.getDisk()).toBe('one\r\nTWO\r\n');
  });

  it('stays read-only when host does not advertise write permission', async () => {
    const { host, received } = await setupHost('readonly note\n', { writable: false });
    const init = received.find((m): m is InitMessage => m.type === 'init');
    expect(init?.readOnly).toBe(true);
    expect(init?.mode).toBe('view');
    expect(await host.saveNow()).toBe(false);
  });

  it('buildConflictMarkerText round-trips cleanly through readConflict across edge cases', () => {
    // Empty ours side produces zero extra blank line between opener and separator.
    const emptyOurs = buildConflictMarkerText('top\nbottom\n', [
      { from: 4, to: 4, ours: '', theirs: 'added\n', base: '' },
    ]);
    expect(emptyOurs.ok).toBe(true);
    if (emptyOurs.ok) {
      expect(emptyOurs.text).toBe('top\n<<<<<<< Yours\nbottom\n=======\nadded\nbottom\n>>>>>>> Disk\n');
      expect(readConflict(emptyOurs.text.slice(4).trimEnd())).not.toBeNull();
    }

    // Whole-line deletion (empty theirs side).
    const emptyTheirs = buildConflictMarkerText('keep\nremoved\nend\n', [
      { from: 5, to: 13, ours: 'removed\n', theirs: '', base: 'old\n' },
    ]);
    expect(emptyTheirs.ok).toBe(true);
    if (emptyTheirs.ok) {
      expect(emptyTheirs.text).toBe('keep\n<<<<<<< Yours\nremoved\n=======\n>>>>>>> Disk\nend\n');
      expect(readConflict(emptyTheirs.text.slice(5, emptyTheirs.text.indexOf('\nend')))).not.toBeNull();
    }

    // EOF without trailing newline.
    const noEofNl = buildConflictMarkerText('ours', [{ from: 0, to: 4, ours: 'ours', theirs: 'theirs', base: 'base' }]);
    expect(noEofNl.ok).toBe(true);
    if (noEofNl.ok) {
      expect(noEofNl.text.endsWith('\n')).toBe(false);
      expect(readConflict(noEofNl.text)).not.toBeNull();
    }

    // Two inline conflicts on the same line merge into one marker block.
    const twoInline = buildConflictMarkerText('a X b Y c\n', [
      { from: 2, to: 3, ours: 'X', theirs: '1', base: 'x' },
      { from: 6, to: 7, ours: 'Y', theirs: '2', base: 'y' },
    ]);
    expect(twoInline.ok).toBe(true);
    if (twoInline.ok) {
      expect(twoInline.text).toBe('<<<<<<< Yours\na X b Y c\n=======\na 1 b 2 c\n>>>>>>> Disk\n');
      expect(readConflict(twoInline.text.trimEnd())).not.toBeNull();
    }

    // Embedded separator line widens outer markers and still parses via readConflict.
    const widened = buildConflictMarkerText('=======\n', [
      { from: 0, to: 7, ours: '=======', theirs: 'bar', base: '' },
    ]);
    expect(widened.ok).toBe(true);
    if (widened.ok) {
      expect(widened.text.startsWith('<<<<<<<< Yours\n')).toBe(true);
      expect(widened.text).toContain('\n========\n');
      expect(widened.text).toContain('\n>>>>>>>> Disk\n');
      expect(readConflict(widened.text.trimEnd())).not.toBeNull();
    }

    // Embedded opener line (<<<<<<< ...) cannot be parsed cleanly by readConflict, so returns ok: false.
    const nestedOpener = buildConflictMarkerText('<<<<<<< existing\nfoo\n', [
      { from: 0, to: 16, ours: '<<<<<<< existing', theirs: 'bar', base: '' },
    ]);
    expect(nestedOpener.ok).toBe(false);
  });

  it('formats line ranges and queued comments cleanly', () => {
    const doc = 'line 1\nline 2\nline 3\n';
    const excerpt = lineRangeForOffsets(doc, 7, 14);
    expect(excerpt.startLine).toBe(2);
    expect(excerpt.endLine).toBe(2);
    expect(excerpt.quote).toBe('line 2');

    const formatted = formatCommentsForModel('spec.md', [{ id: 1, ...excerpt, note: 'Tighten wording.' }]);
    expect(formatted).toBe('Comment on spec.md (L2):\n> line 2\nTighten wording.');
  });
});
