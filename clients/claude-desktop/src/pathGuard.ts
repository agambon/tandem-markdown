// Symlink-safe filesystem confinement for the Claude Desktop local MCP server.
// Every file read, write, listing, and relative image lookup must pass through here.

import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.txt']);

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

const PLACEHOLDER_RE = /^\$\{[^}]+\}$/;

export function normalizeForCompare(p: string, platform = process.platform): string {
  const resolved = path.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isWithinRoot(candidateReal: string, rootReal: string, platform = process.platform): boolean {
  const candidate = normalizeForCompare(candidateReal, platform);
  const root = normalizeForCompare(rootReal, platform);
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

export function parseReadOnlyFlag(raw: string | undefined): boolean {
  if (!raw || PLACEHOLDER_RE.test(raw.trim())) return false;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/**
 * Resolves configured CLI/env root directories via realpathSync, dropping unsubstituted
 * MCPB placeholders, duplicates, and non-directory entries.
 */
export function resolveAllowedRoots(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed || PLACEHOLDER_RE.test(trimmed) || trimmed.includes('\0')) continue;
    try {
      const real = realpathSync(path.resolve(trimmed));
      if (!lstatSync(real).isDirectory()) continue;
      const key = normalizeForCompare(real);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(real);
    } catch {
      // Skip missing or inaccessible configured roots; report empty roots at tool call time.
    }
  }
  return roots;
}

export function isMarkdownFilePath(filePath: string): boolean {
  return MARKDOWN_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function imageMimeForPath(filePath: string): string | null {
  return IMAGE_MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? null;
}

export class PathAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathAccessError';
  }
}

function assertCleanPathInput(input: string): string {
  if (typeof input !== 'string') throw new PathAccessError('File path must be a string.');
  const trimmed = input.trim();
  if (!trimmed) throw new PathAccessError('File path cannot be empty.');
  if (trimmed.includes('\0')) throw new PathAccessError('File path contains an invalid NUL byte.');
  if (/^\\\\[?.]\\/.test(trimmed)) throw new PathAccessError('Device paths are not permitted.');
  return trimmed;
}

function resolveCandidate(input: string, allowedRoots: readonly string[]): string {
  const clean = assertCleanPathInput(input);
  if (allowedRoots.length === 0) {
    throw new PathAccessError('No allowed folders are configured. Add at least one folder in extension settings.');
  }
  if (path.isAbsolute(clean)) return path.resolve(clean);
  if (allowedRoots.length === 1) return path.resolve(allowedRoots[0]!, clean);
  throw new PathAccessError(
    'Relative paths are ambiguous when multiple allowed folders are configured. Use an absolute path.',
  );
}

function assertConfined(realPath: string, allowedRoots: readonly string[]): void {
  if (!allowedRoots.some((root) => isWithinRoot(realPath, root))) {
    throw new PathAccessError('Access denied: path is outside the configured allowed folders.');
  }
}

/**
 * Resolves an existing file inside allowedRoots, following symlinks/junctions before checking bounds.
 */
export async function resolveExistingAllowedFile(
  input: string,
  allowedRoots: readonly string[],
  kind: 'markdown' | 'image',
): Promise<string> {
  const candidate = resolveCandidate(input, allowedRoots);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new PathAccessError(`File not found: ${path.basename(candidate)}`);
  }
  assertConfined(real, allowedRoots);
  const st = await lstat(real);
  if (!st.isFile()) throw new PathAccessError('Target path is not a regular file.');
  if (kind === 'markdown' && !isMarkdownFilePath(real)) {
    throw new PathAccessError('Only .md, .markdown, and .txt files can be opened in Tandem Markdown.');
  }
  if (kind === 'image' && !imageMimeForPath(real)) {
    throw new PathAccessError('Unsupported local image file extension.');
  }
  return real;
}

/**
 * Resolves a Markdown path that may either exist or be newly created inside an existing allowed parent directory.
 */
export async function resolveMarkdownForOpenOrCreate(
  input: string,
  allowedRoots: readonly string[],
  allowCreate: boolean,
): Promise<{ realPath: string; exists: boolean }> {
  const candidate = resolveCandidate(input, allowedRoots);
  try {
    const existing = await resolveExistingAllowedFile(candidate, allowedRoots, 'markdown');
    return { realPath: existing, exists: true };
  } catch (error) {
    if (!allowCreate) throw error;
    // Distinguish missing file from denied symlink/extension/root failure.
    try {
      const lst = await lstat(candidate);
      if (lst.isSymbolicLink()) {
        throw new PathAccessError('Cannot create or follow a dangling or outside symbolic link.');
      }
      throw error;
    } catch (statErr) {
      if (statErr instanceof PathAccessError) throw statErr;
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }

  if (!isMarkdownFilePath(candidate)) {
    throw new PathAccessError('Only .md, .markdown, and .txt files can be created in Tandem Markdown.');
  }
  const parent = path.dirname(candidate);
  let realParent: string;
  try {
    realParent = await realpath(parent);
  } catch {
    throw new PathAccessError('Parent directory does not exist.');
  }
  assertConfined(realParent, allowedRoots);
  const parentStat = await lstat(realParent);
  if (!parentStat.isDirectory()) throw new PathAccessError('Parent path is not a directory.');
  const base = path.basename(candidate);
  if (!base || base === '.' || base === '..') throw new PathAccessError('Invalid file name.');
  return { realPath: path.join(realParent, base), exists: false };
}

/**
 * Resolves a relative link or image source against an already-validated note path.
 */
export async function resolveRelativeFromNote(
  noteRealPath: string,
  rawRef: string,
  allowedRoots: readonly string[],
  kind: 'markdown' | 'image',
): Promise<string> {
  const trimmed = rawRef.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    throw new PathAccessError('Only relative local file references can be resolved against a note.');
  }
  const withoutHash = trimmed.split('#')[0]?.split('?')[0] ?? '';
  let decoded = withoutHash;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    // Keep literal segment when not percent-encoded.
  }
  if (!decoded || decoded.includes('\0')) throw new PathAccessError('Invalid relative file reference.');
  const candidate = path.resolve(path.dirname(noteRealPath), decoded);
  return resolveExistingAllowedFile(candidate, allowedRoots, kind);
}
