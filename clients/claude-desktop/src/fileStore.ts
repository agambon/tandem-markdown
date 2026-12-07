// Confined file read, atomic optimistic-concurrency write, image loading, and Markdown listing.

import { createHash, randomBytes } from 'node:crypto';
import { open, readdir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  imageMimeForPath,
  isMarkdownFilePath,
  isWithinRoot,
  normalizeForCompare,
  PathAccessError,
  resolveExistingAllowedFile,
  resolveMarkdownForOpenOrCreate,
  resolveRelativeFromNote,
} from './pathGuard';

export const MAX_MARKDOWN_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.vscode-test', 'dist', 'out', '.next']);
const MAX_LIST_DEPTH = 6;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 300;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface ReadResult {
  path: string;
  fileName: string;
  base64: string;
  byteLength: number;
  hash: string;
  mtimeMs: number;
}

export type WriteResult =
  | {
      ok: true;
      path: string;
      hash: string;
      byteLength: number;
      mtimeMs: number;
    }
  | {
      ok: false;
      conflict: true;
      currentBase64: string;
      currentHash: string;
      byteLength: number;
    };

export interface ListedMarkdownFile {
  path: string;
  relativePath: string;
  root: string;
  sizeBytes: number;
  mtimeMs: number;
}

async function readConfinedBytes(realPath: string, maxBytes: number): Promise<{ bytes: Buffer; mtimeMs: number }> {
  const st = await stat(realPath);
  if (st.size > maxBytes) {
    const limitMiB = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new PathAccessError(`File exceeds the ${limitMiB} MiB limit.`);
  }
  const bytes = await readFile(realPath);
  if (bytes.length > maxBytes) {
    const limitMiB = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new PathAccessError(`File exceeds the ${limitMiB} MiB limit.`);
  }
  return { bytes, mtimeMs: st.mtimeMs };
}

async function atomicWriteBytes(targetPath: string, bytes: Uint8Array): Promise<void> {
  const dir = path.dirname(targetPath);
  const tmpName = `.tandem-tmp-${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const handle = await open(tmpPath, 'wx');
  let closed = false;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    closed = true;
    try {
      await rename(tmpPath, targetPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY')) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        await rename(tmpPath, targetPath);
      } else {
        throw error;
      }
    }
  } catch (error) {
    if (!closed) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function openOrCreateMarkdown(
  inputPath: string,
  allowedRoots: readonly string[],
  options: { create: boolean; readOnly: boolean; initialContent?: string },
): Promise<{ path: string; fileName: string; created: boolean; readOnly: boolean }> {
  const resolved = await resolveMarkdownForOpenOrCreate(inputPath, allowedRoots, options.create && !options.readOnly);
  if (!resolved.exists) {
    if (options.readOnly) {
      throw new PathAccessError('Cannot create a file while Read-Only Mode is enabled.');
    }
    const content = options.initialContent ?? '';
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > MAX_MARKDOWN_BYTES) {
      throw new PathAccessError('Initial content exceeds the 10 MiB limit.');
    }
    await atomicWriteBytes(resolved.realPath, bytes);
    return {
      path: resolved.realPath,
      fileName: path.basename(resolved.realPath),
      created: true,
      readOnly: options.readOnly,
    };
  }
  return {
    path: resolved.realPath,
    fileName: path.basename(resolved.realPath),
    created: false,
    readOnly: options.readOnly,
  };
}

export async function readMarkdownFile(inputPath: string, allowedRoots: readonly string[]): Promise<ReadResult> {
  const realPath = await resolveExistingAllowedFile(inputPath, allowedRoots, 'markdown');
  const { bytes, mtimeMs } = await readConfinedBytes(realPath, MAX_MARKDOWN_BYTES);
  return {
    path: realPath,
    fileName: path.basename(realPath),
    base64: bytes.toString('base64'),
    byteLength: bytes.length,
    hash: sha256Hex(bytes),
    mtimeMs,
  };
}

export async function writeMarkdownFile(
  inputPath: string,
  base64: string,
  allowedRoots: readonly string[],
  options: { readOnly: boolean; expectedHash?: string },
): Promise<WriteResult> {
  if (options.readOnly) {
    throw new PathAccessError('Saving is disabled because Read-Only Mode is enabled.');
  }
  const realPath = await resolveExistingAllowedFile(inputPath, allowedRoots, 'markdown');
  const nextBytes = Buffer.from(base64, 'base64');
  if (nextBytes.length > MAX_MARKDOWN_BYTES) {
    throw new PathAccessError('File exceeds the 10 MiB write limit.');
  }

  if (options.expectedHash) {
    const current = await readConfinedBytes(realPath, MAX_MARKDOWN_BYTES);
    const currentHash = sha256Hex(current.bytes);
    if (currentHash !== options.expectedHash) {
      return {
        ok: false,
        conflict: true,
        currentBase64: current.bytes.toString('base64'),
        currentHash,
        byteLength: current.bytes.length,
      };
    }
  }

  await atomicWriteBytes(realPath, nextBytes);
  const st = await stat(realPath);
  return {
    ok: true,
    path: realPath,
    hash: sha256Hex(nextBytes),
    byteLength: nextBytes.length,
    mtimeMs: st.mtimeMs,
  };
}

export async function readRelativeImage(
  notePath: string,
  src: string,
  allowedRoots: readonly string[],
): Promise<{ dataUri: string; byteLength: number }> {
  const realNote = await resolveExistingAllowedFile(notePath, allowedRoots, 'markdown');
  const realImg = await resolveRelativeFromNote(realNote, src, allowedRoots, 'image');
  const mime = imageMimeForPath(realImg);
  if (!mime) throw new PathAccessError('Unsupported local image type.');
  const { bytes } = await readConfinedBytes(realImg, MAX_IMAGE_BYTES);
  return {
    dataUri: `data:${mime};base64,${bytes.toString('base64')}`,
    byteLength: bytes.length,
  };
}

export async function resolveRelativeMarkdown(
  notePath: string,
  href: string,
  allowedRoots: readonly string[],
): Promise<{ path: string; fileName: string }> {
  const realNote = await resolveExistingAllowedFile(notePath, allowedRoots, 'markdown');
  const target = await resolveRelativeFromNote(realNote, href, allowedRoots, 'markdown');
  return { path: target, fileName: path.basename(target) };
}

export async function listMarkdownFiles(
  allowedRoots: readonly string[],
  options?: { query?: string; limit?: number; directory?: string },
): Promise<{ files: ListedMarkdownFile[]; truncated: boolean }> {
  if (allowedRoots.length === 0) {
    throw new PathAccessError('No allowed folders are configured. Add at least one folder in extension settings.');
  }

  let scanRoots: string[] = [...allowedRoots];
  if (options?.directory && options.directory.trim()) {
    const dirReal = await realpath(path.resolve(options.directory.trim()));
    if (!allowedRoots.some((r) => isWithinRoot(dirReal, r))) {
      throw new PathAccessError('Access denied: directory is outside the configured allowed folders.');
    }
    scanRoots = [dirReal];
  }

  const limit = Math.max(1, Math.min(options?.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT));
  const query = options?.query?.trim().toLowerCase() ?? '';
  const visitedDirs = new Set<string>();
  const files: ListedMarkdownFile[] = [];
  let truncated = false;

  async function walk(dir: string, root: string, depth: number): Promise<void> {
    if (truncated || depth > MAX_LIST_DEPTH) return;
    const key = normalizeForCompare(dir);
    if (visitedDirs.has(key)) return;
    visitedDirs.add(key);

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name), root, depth + 1);
      } else if (entry.isFile() && isMarkdownFilePath(entry.name)) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (query && !rel.toLowerCase().includes(query)) continue;
        if (files.length >= limit) {
          truncated = true;
          return;
        }
        try {
          const st = await stat(full);
          files.push({ path: full, relativePath: rel, root, sizeBytes: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // Skip files that disappeared mid-scan.
        }
      }
    }
  }

  for (const root of scanRoots) {
    await walk(root, root, 0);
    if (truncated) break;
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files, truncated };
}
