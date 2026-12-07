// Strict byte decoding/encoding and line-ending preservation for MCP App file adapters.
// Delegates UTF-8 / UTF-16 byte handling to src/core/encoding.ts so decode and encode rules match VS Code.

import { decodeBytes, encodeText, fromCodeUnits, textForShowing } from '../../../src/core/encoding';
import { toLf } from '../../../src/core/eol';

export type FileEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be';
export type Eol = '\n' | '\r\n';

export type DecodedFile =
  | {
      ok: true;
      encoding: FileEncoding;
      eol: Eol;
      lfText: string;
      bytes: Uint8Array;
      hash: string;
      hostDecoded: boolean;
    }
  | {
      ok: false;
      fallbackLfText: string;
      bytes: Uint8Array;
      hash: string;
      reason: string;
    };

export interface EncodedWrite {
  params: { text: string } | { blob: string };
  bytes: Uint8Array;
  wireBytes: number;
  hash: string;
}

export function isUtf32Bom(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const le = bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00;
  const be = bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff;
  return le || be;
}

export function detectEncoding(bytes: Uint8Array): FileEncoding {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf8bom';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf16be';
  return 'utf8';
}

export function detectEol(rawText: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText.charCodeAt(i);
    if (ch === 13 && rawText.charCodeAt(i + 1) === 10) {
      crlf++;
      i++;
    } else if (ch === 10) {
      lf++;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function applyEol(lfText: string, eol: Eol): string {
  if (eol === '\n' || !lfText.includes('\n')) return lfText;
  return lfText.replace(/\n/g, '\r\n');
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return btoa(fromCodeUnits(bytes));
}

export function fnv1aHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function decodeFileBytes(bytes: Uint8Array, hostDecoded = false): DecodedFile {
  const hash = fnv1aHex(bytes);

  if (hostDecoded) {
    const text = new TextDecoder('utf-8').decode(bytes);
    if (text.includes('\uFFFD')) {
      return {
        ok: false,
        fallbackLfText: toLf(text),
        bytes,
        hash,
        reason: 'Host returned pre-decoded text containing replacement characters (U+FFFD). Opened read-only.',
      };
    }
    if (text.includes('\u0000')) {
      return {
        ok: false,
        fallbackLfText: toLf(text),
        bytes,
        hash,
        reason: 'File contains NUL bytes and looks binary. Opened read-only to prevent corruption.',
      };
    }
    return {
      ok: true,
      encoding: 'utf8',
      eol: detectEol(text),
      lfText: toLf(text),
      bytes,
      hash,
      hostDecoded: true,
    };
  }

  // Must check UTF-32 before UTF-16 LE because UTF-32 LE starts with FF FE 00 00.
  if (isUtf32Bom(bytes)) {
    return {
      ok: false,
      fallbackLfText: textForShowing(bytes, 'utf8'),
      bytes,
      hash,
      reason: 'UTF-32 files are unsupported. Opened read-only to prevent byte corruption.',
    };
  }

  const encoding = detectEncoding(bytes);
  const exact = decodeBytes(bytes, encoding);
  if (exact === null) {
    return {
      ok: false,
      fallbackLfText: textForShowing(bytes, 'utf8'),
      bytes,
      hash,
      reason: 'File is not valid UTF-8 or BOM-marked UTF-16. Opened read-only to prevent byte corruption.',
    };
  }
  if ((encoding === 'utf8' || encoding === 'utf8bom') && exact.includes('\u0000')) {
    return {
      ok: false,
      fallbackLfText: toLf(exact),
      bytes,
      hash,
      reason: 'File contains NUL bytes and looks binary. Opened read-only to prevent corruption.',
    };
  }
  return {
    ok: true,
    encoding,
    eol: detectEol(exact),
    lfText: toLf(exact),
    bytes,
    hash,
    hostDecoded: false,
  };
}

export function encodeFilePayload(lfText: string, encoding: FileEncoding, eol: Eol): EncodedWrite {
  const withEol = applyEol(lfText, eol);
  const bytes = encodeText(withEol, encoding);
  if (!bytes) throw new Error(`Unsupported encoding "${encoding}".`);
  const hash = fnv1aHex(bytes);
  if (encoding === 'utf8') {
    return { params: { text: withEol }, bytes, wireBytes: bytes.length, hash };
  }
  const blob = bytesToBase64(bytes);
  return { params: { blob }, bytes, wireBytes: blob.length, hash };
}
