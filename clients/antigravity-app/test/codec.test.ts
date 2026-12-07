import { describe, expect, it } from 'vitest';
import {
  applyEol,
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  decodeFileBytes,
  detectEncoding,
  detectEol,
  encodeFilePayload,
  isUtf32Bom,
} from '../src/codec';

describe('codec', () => {
  it('round-trips plain UTF-8 LF as text payload with exact wireBytes', () => {
    const raw = new TextEncoder().encode('# Title\n\nHello café 🚀\n');
    const decoded = decodeFileBytes(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.encoding).toBe('utf8');
    expect(decoded.eol).toBe('\n');
    expect(decoded.hostDecoded).toBe(false);
    expect(decoded.lfText).toBe('# Title\n\nHello café 🚀\n');

    const encoded = encodeFilePayload(decoded.lfText, decoded.encoding, decoded.eol);
    expect('text' in encoded.params).toBe(true);
    expect(bytesEqual(encoded.bytes, raw)).toBe(true);
    expect(encoded.wireBytes).toBe(raw.length);
  });

  it('preserves Windows CRLF line endings and normalizes mixed/lone CR to majority ending', () => {
    const raw = new TextEncoder().encode('line 1\r\nline 2\r\nline 3\r\n');
    const decoded = decodeFileBytes(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.eol).toBe('\r\n');
    expect(decoded.lfText).toBe('line 1\nline 2\nline 3\n');

    const encoded = encodeFilePayload('line 1\nedited\nline 3\n', decoded.encoding, decoded.eol);
    expect(encoded.params).toEqual({ text: 'line 1\r\nedited\r\nline 3\r\n' });

    // Lone CR and mixed endings resolve to majority (LF on tie).
    expect(detectEol('a\rb\rc')).toBe('\n');
    expect(detectEol('a\r\nb\nc\r\nd')).toBe('\r\n');
    expect(detectEol('a\r\nb\nc')).toBe('\n');
    const loneCr = decodeFileBytes(new TextEncoder().encode('one\rtwo\rthree'));
    expect(loneCr.ok).toBe(true);
    if (loneCr.ok) {
      expect(loneCr.eol).toBe('\n');
      expect(loneCr.lfText).toBe('one\ntwo\nthree');
    }
  });

  it('preserves UTF-8 BOM via base64 blob payload and counts base64 wireBytes', () => {
    const body = new TextEncoder().encode('hello\r\nworld');
    const raw = new Uint8Array([0xef, 0xbb, 0xbf, ...body]);
    expect(detectEncoding(raw)).toBe('utf8bom');
    const decoded = decodeFileBytes(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.encoding).toBe('utf8bom');
    expect(decoded.eol).toBe('\r\n');
    expect(decoded.lfText).toBe('hello\nworld');

    const encoded = encodeFilePayload(decoded.lfText, decoded.encoding, decoded.eol);
    expect('blob' in encoded.params).toBe(true);
    if ('blob' in encoded.params) {
      expect(bytesEqual(base64ToBytes(encoded.params.blob), raw)).toBe(true);
      expect(encoded.wireBytes).toBe(encoded.params.blob.length);
      expect(encoded.wireBytes).toBeGreaterThan(encoded.bytes.length);
    }
  });

  it('preserves UTF-16 LE and UTF-16 BE BOMs via base64 blob payload', () => {
    const rawLe = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]); // "Hi"
    const decodedLe = decodeFileBytes(rawLe);
    expect(decodedLe.ok).toBe(true);
    if (!decodedLe.ok) return;
    expect(decodedLe.encoding).toBe('utf16le');
    expect(decodedLe.lfText).toBe('Hi');
    const encodedLe = encodeFilePayload('Hi!', decodedLe.encoding, decodedLe.eol);
    expect('blob' in encodedLe.params).toBe(true);
    expect(encodedLe.bytes).toEqual(new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00, 0x21, 0x00]));

    const rawBe = new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]); // "Hi"
    expect(detectEncoding(rawBe)).toBe('utf16be');
    const decodedBe = decodeFileBytes(rawBe);
    expect(decodedBe.ok).toBe(true);
    if (!decodedBe.ok) return;
    expect(decodedBe.encoding).toBe('utf16be');
    expect(decodedBe.lfText).toBe('Hi');
    const encodedBe = encodeFilePayload('Hi!', decodedBe.encoding, decodedBe.eol);
    expect('blob' in encodedBe.params).toBe(true);
    expect(encodedBe.bytes).toEqual(new Uint8Array([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69, 0x00, 0x21]));
  });

  it('rejects UTF-32 LE/BE BOMs and odd-length UTF-16 as read-only', () => {
    const utf32Le = new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);
    const utf32Be = new Uint8Array([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x41]);
    expect(isUtf32Bom(utf32Le)).toBe(true);
    expect(isUtf32Bom(utf32Be)).toBe(true);
    expect(decodeFileBytes(utf32Le).ok).toBe(false);
    expect(decodeFileBytes(utf32Be).ok).toBe(false);

    const oddUtf16 = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69]);
    expect(decodeFileBytes(oddUtf16).ok).toBe(false);
  });

  it('validates host-decoded text payloads and rejects U+FFFD or NUL', () => {
    const clean = decodeFileBytes(new TextEncoder().encode('hello\r\nworld'), true);
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.hostDecoded).toBe(true);
      expect(clean.eol).toBe('\r\n');
      expect(clean.lfText).toBe('hello\nworld');
    }

    const lossy = decodeFileBytes(new TextEncoder().encode('bad \uFFFD char'), true);
    expect(lossy.ok).toBe(false);

    const withNul = decodeFileBytes(new TextEncoder().encode('a\u0000b'), true);
    expect(withNul.ok).toBe(false);
  });

  it('marks invalid UTF-8 and binary NUL files read-only', () => {
    const badUtf8 = new Uint8Array([0x80, 0xff, 0xfe]);
    expect(decodeFileBytes(badUtf8).ok).toBe(false);

    const binary = new Uint8Array([0x61, 0x00, 0x62]);
    expect(decodeFileBytes(binary).ok).toBe(false);
  });

  it('handles large base64 round-trips without stack overflow', () => {
    const bytes = new Uint8Array(150_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
    expect(bytesEqual(base64ToBytes(bytesToBase64(bytes)), bytes)).toBe(true);
    expect(applyEol('a\nb', '\r\n')).toBe('a\r\nb');
  });
});
