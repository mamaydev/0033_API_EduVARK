import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/config/env', () => ({
  getEnv: () => ({ MAX_UPLOAD_BYTES: 1024 }),
}));

import {
  detectMime,
  normalizeMime,
  validateUploadedFile,
} from '../../src/lib/file-validation';
import { AppError } from '../../src/lib/errors';

const PDF = Buffer.from('%PDF-1.7\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF = Buffer.from('GIF89a');
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([0x03, 0x00])]);
const WAV = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVE'),
]);
const OGG = Buffer.from('OggS');
const M4A = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A '),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

function errorCode(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return (error as AppError).code;
  }
}

describe('file validation', () => {
  it('normalizes the SRS MIME aliases to canonical values', () => {
    expect(normalizeMime('audio/x-wav')).toBe('audio/wav');
    expect(normalizeMime('audio/wave')).toBe('audio/wav');
    expect(normalizeMime('audio/vnd.wave')).toBe('audio/wav');
    expect(normalizeMime('audio/x-m4a')).toBe('audio/mp4');
    expect(normalizeMime('audio/mp3')).toBe('audio/mpeg');
    expect(normalizeMime('image/jpg')).toBe('image/jpeg');
    expect(normalizeMime('image/pjpeg')).toBe('image/jpeg');
    expect(normalizeMime(' Audio/X-WAV ')).toBe('audio/wav');
    expect(normalizeMime('audio/wav')).toBe('audio/wav');
    expect(normalizeMime('application/zip')).toBe('application/zip');
  });

  it('detects every allowlisted content format from bytes', () => {
    expect(detectMime(PDF)).toBe('application/pdf');
    expect(detectMime(PNG)).toBe('image/png');
    expect(detectMime(JPEG)).toBe('image/jpeg');
    expect(detectMime(GIF)).toBe('image/gif');
    expect(detectMime(MP3)).toBe('audio/mpeg');
    expect(detectMime(WAV)).toBe('audio/wav');
    expect(detectMime(OGG)).toBe('audio/ogg');
    expect(detectMime(M4A)).toBe('audio/mp4');
    expect(detectMime(MP4)).toBe('video/mp4');
    expect(detectMime(WEBM)).toBe('video/webm');
    expect(detectMime(Buffer.from('plain text'))).toBeNull();
  });

  it.each([
    ['audio/x-wav', WAV, 'audio/wav', '.wav'],
    ['audio/wave', WAV, 'audio/wav', '.wav'],
    ['audio/vnd.wave', WAV, 'audio/wav', '.wav'],
    ['audio/x-m4a', M4A, 'audio/mp4', '.m4a'],
    ['audio/mp3', MP3, 'audio/mpeg', '.mp3'],
    ['image/jpg', JPEG, 'image/jpeg', '.jpg'],
    ['image/pjpeg', JPEG, 'image/jpeg', '.jpg'],
  ])('accepts alias %s when the content matches', (mimetype, buffer, mime, extension) => {
    expect(
      validateUploadedFile({
        buffer,
        mimetype,
        size: buffer.length,
        originalname: 'materi',
      }),
    ).toEqual({ mime, extension });
  });

  it('rejects a declared MIME that does not match the content', () => {
    expect(
      errorCode(() =>
        validateUploadedFile({
          buffer: PDF,
          mimetype: 'audio/x-wav',
          size: PDF.length,
          originalname: 'materi.pdf',
        }),
      ),
    ).toBe('INVALID_FILE_TYPE');
    expect(
      errorCode(() =>
        validateUploadedFile({
          buffer: PNG,
          mimetype: 'application/pdf',
          size: PNG.length,
          originalname: 'materi.pdf',
        }),
      ),
    ).toBe('INVALID_FILE_TYPE');
  });

  it('rejects unsupported content, empty files, and oversized files', () => {
    expect(
      errorCode(() =>
        validateUploadedFile({
          buffer: Buffer.from('plain text'),
          mimetype: 'text/plain',
          size: 10,
          originalname: 'materi.txt',
        }),
      ),
    ).toBe('INVALID_FILE_TYPE');
    expect(
      errorCode(() =>
        validateUploadedFile({
          buffer: Buffer.alloc(0),
          mimetype: 'application/pdf',
          size: 0,
          originalname: 'kosong.pdf',
        }),
      ),
    ).toBe('EMPTY_FILE');
    expect(
      errorCode(() =>
        validateUploadedFile({
          buffer: PDF,
          mimetype: 'application/pdf',
          size: 2048,
          originalname: 'besar.pdf',
        }),
      ),
    ).toBe('FILE_TOO_LARGE');
  });
});
