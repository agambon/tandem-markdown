import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listMarkdownFiles,
  openOrCreateMarkdown,
  readMarkdownFile,
  readRelativeImage,
  resolveRelativeMarkdown,
  writeMarkdownFile,
} from '../src/fileStore';
import {
  isWithinRoot,
  parseReadOnlyFlag,
  PathAccessError,
  resolveAllowedRoots,
  systemDirsFromEnv,
} from '../src/pathGuard';

let tmpRoot = '';
let allowedDir = '';
let siblingDir = '';
let outsideDir = '';

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'tandem-cd-'));
  allowedDir = path.join(tmpRoot, 'notes');
  siblingDir = path.join(tmpRoot, 'notes2'); // Prefix spoofing trap.
  outsideDir = path.join(tmpRoot, 'secret');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
});

afterEach(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe('pathGuard & fileStore', () => {
  it('blocks sibling prefix spoofing and directory traversal', async () => {
    const roots = resolveAllowedRoots([allowedDir, '${user_config.allowed_directories}', '']);
    expect(roots).toHaveLength(1);

    const spoofFile = path.join(siblingDir, 'leak.md');
    await writeFile(spoofFile, 'nope', 'utf8');
    expect(isWithinRoot(spoofFile, roots[0]!)).toBe(false);
    await expect(readMarkdownFile(spoofFile, roots)).rejects.toThrow(PathAccessError);

    const traversal = path.join(allowedDir, '..', 'secret', 'escape.md');
    await writeFile(path.join(outsideDir, 'escape.md'), 'secret', 'utf8');
    await expect(readMarkdownFile(traversal, roots)).rejects.toThrow(PathAccessError);
  });

  it('rejects non-markdown file extensions and NUL bytes', async () => {
    const roots = resolveAllowedRoots([allowedDir]);
    const envFile = path.join(allowedDir, '.env');
    await writeFile(envFile, 'SECRET=1', 'utf8');
    await expect(readMarkdownFile(envFile, roots)).rejects.toThrow(PathAccessError);
    await expect(readMarkdownFile(`${path.join(allowedDir, 'a.md')}\0.md`, roots)).rejects.toThrow(PathAccessError);
  });

  it('blocks symlinks escaping allowed folders when platform permits creating symlinks', async () => {
    const roots = resolveAllowedRoots([allowedDir]);
    const outsideFile = path.join(outsideDir, 'outside.md');
    await writeFile(outsideFile, 'private', 'utf8');
    const linkPath = path.join(allowedDir, 'link.md');
    let created = false;
    try {
      await symlink(outsideFile, linkPath);
      created = true;
    } catch {
      // Unprivileged Windows without Developer Mode skips symlink creation.
    }
    if (created) {
      await expect(readMarkdownFile(linkPath, roots)).rejects.toThrow(PathAccessError);
    }
  });

  it('reads and atomically writes with SHA-256 optimistic concurrency guard', async () => {
    const roots = resolveAllowedRoots([allowedDir]);
    const note = path.join(allowedDir, 'spec.md');
    await writeFile(note, '# Initial\r\n', 'utf8');

    const first = await readMarkdownFile(note, roots);
    expect(Buffer.from(first.base64, 'base64').toString('utf8')).toBe('# Initial\r\n');

    const okWrite = await writeMarkdownFile(note, Buffer.from('# Updated\r\n', 'utf8').toString('base64'), roots, {
      readOnly: false,
      expectedHash: first.hash,
    });
    expect(okWrite.ok).toBe(true);
    expect(await readFile(note, 'utf8')).toBe('# Updated\r\n');

    // Simulate a concurrent external write invalidating expectedHash.
    await writeFile(note, '# Claude wrote this\r\n', 'utf8');
    const staleWrite = await writeMarkdownFile(note, Buffer.from('# Stale\r\n', 'utf8').toString('base64'), roots, {
      readOnly: false,
      expectedHash: okWrite.ok ? okWrite.hash : '',
    });
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) {
      expect(staleWrite.conflict).toBe(true);
      expect(Buffer.from(staleWrite.currentBase64, 'base64').toString('utf8')).toBe('# Claude wrote this\r\n');
    }
    // Disk was NOT overwritten.
    expect(await readFile(note, 'utf8')).toBe('# Claude wrote this\r\n');
  });

  it('enforces read-only mode on writes and file creation', async () => {
    expect(parseReadOnlyFlag('${user_config.read_only}')).toBe(false);
    expect(parseReadOnlyFlag('true')).toBe(true);
    expect(parseReadOnlyFlag('false')).toBe(false);

    const roots = resolveAllowedRoots([allowedDir]);
    const note = path.join(allowedDir, 'locked.md');
    await writeFile(note, 'keep', 'utf8');
    await expect(
      writeMarkdownFile(note, Buffer.from('overwrite', 'utf8').toString('base64'), roots, { readOnly: true }),
    ).rejects.toThrow(PathAccessError);

    const newNote = path.join(allowedDir, 'new.md');
    await expect(openOrCreateMarkdown(newNote, roots, { create: true, readOnly: true })).rejects.toThrow(
      PathAccessError,
    );
  });

  it('creates new markdown files only inside allowed folders and loads relative images and links', async () => {
    const roots = resolveAllowedRoots([allowedDir]);
    const imgDir = path.join(allowedDir, 'assets');
    await mkdir(imgDir, { recursive: true });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(path.join(imgDir, 'pic.png'), pngBytes);
    await writeFile(path.join(allowedDir, 'other.md'), '# Other\n', 'utf8');
    await writeFile(path.join(outsideDir, 'outside.png'), pngBytes);

    const created = await openOrCreateMarkdown(path.join(allowedDir, 'fresh.md'), roots, {
      create: true,
      readOnly: false,
      initialContent: '# Fresh\n',
    });
    expect(created.created).toBe(true);

    const img = await readRelativeImage(created.path, './assets/pic.png', roots);
    expect(img.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    await expect(readRelativeImage(created.path, '../secret/outside.png', roots)).rejects.toThrow(PathAccessError);

    const linked = await resolveRelativeMarkdown(created.path, './other.md#heading', roots);
    expect(linked.fileName).toBe('other.md');

    // Listing skips node_modules and .git.
    await mkdir(path.join(allowedDir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(allowedDir, 'node_modules', 'pkg', 'README.md'), 'skip', 'utf8');
    const listed = await listMarkdownFiles(roots);
    expect(listed.files.map((f) => f.relativePath).sort()).toEqual(['fresh.md', 'other.md']);
  });

  it('expands MCPB system directory placeholders and ignores unknown placeholders', async () => {
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeDocs = path.join(tmpRoot, 'redirected-docs');
    const fakeSub = path.join(fakeHome, 'projects');
    await mkdir(fakeDocs, { recursive: true });
    await mkdir(fakeSub, { recursive: true });

    const dirs = systemDirsFromEnv(
      {
        TANDEM_SYS_HOME: fakeHome,
        TANDEM_SYS_DOCUMENTS: fakeDocs,
        TANDEM_SYS_DESKTOP: '${DESKTOP}',
      },
      fakeHome,
    );
    expect(dirs.HOME).toBe(fakeHome);
    expect(dirs.DOCUMENTS).toBe(fakeDocs);
    expect(dirs.DESKTOP).toBe(path.join(fakeHome, 'Desktop'));

    const roots = resolveAllowedRoots(
      ['${DOCUMENTS}', '${HOME}/projects', '${user_config.allowed_directories}', '${UNKNOWN_TOKEN}'],
      dirs,
    );
    expect(roots).toHaveLength(2);
    expect(roots.some((r) => isWithinRoot(r, fakeDocs))).toBe(true);
    expect(roots.some((r) => isWithinRoot(r, fakeSub))).toBe(true);
  });

  it('reports actionable folder errors for empty and outside-root paths', async () => {
    const targetFile = path.join(outsideDir, 'draft.md');
    await writeFile(targetFile, '# Draft\n', 'utf8');

    await expect(openOrCreateMarkdown(targetFile, [], { create: false, readOnly: false })).rejects.toThrow(
      new RegExp(`currently allowed: none.*Settings > Desktop app`),
    );
    try {
      await openOrCreateMarkdown(targetFile, [], { create: false, readOnly: false });
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain(targetFile);
      expect(msg).toContain(outsideDir);
    }

    await expect(listMarkdownFiles([])).rejects.toThrow(/currently allowed: none.*Settings > Desktop app/);

    const roots = resolveAllowedRoots([allowedDir]);
    try {
      await openOrCreateMarkdown(targetFile, roots, { create: false, readOnly: false });
      throw new Error('expected PathAccessError');
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain(targetFile);
      expect(msg).toContain(outsideDir);
      expect(msg).toContain(roots[0]!);
      expect(msg).toContain('Settings > Desktop app');
    }

    await expect(listMarkdownFiles(roots, { directory: outsideDir })).rejects.toThrow(/Settings > Desktop app/);
  });
});
