import { afterEach, describe, expect, it } from 'vitest'
import {
  bytesToBase64,
  dataUrlToBase64,
  detectImageFormat,
  encodeBytes,
  InvalidImageError,
  normalizeImage,
  normalizeImages,
} from '../src/image'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff, 0xe0]

describe('detectImageFormat', () => {
  it('recognizes supported containers from their magic bytes', () => {
    expect(detectImageFormat(PNG_SIGNATURE)).toBe('PNG')
    expect(detectImageFormat(JPEG_SIGNATURE)).toBe('JPEG')
    expect(detectImageFormat([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])).toBe('GIF')
    expect(detectImageFormat([0x42, 0x4d, 0x00, 0x00])).toBe('BMP')
  })

  it('requires the WEBP marker after the RIFF header', () => {
    expect(
      detectImageFormat([
        0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
      ]),
    ).toBe('WebP')
    expect(
      detectImageFormat([
        0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20,
      ]),
    ).toBeNull()
  })

  it('rejects unknown and truncated headers', () => {
    expect(detectImageFormat([0x00, 0x01, 0x02, 0x03])).toBeNull()
    expect(detectImageFormat([0x89, 0x50])).toBeNull()
    expect(detectImageFormat([])).toBeNull()
  })
})

describe('bytesToBase64', () => {
  it('round-trips bytes exactly, including sizes that cross chunk boundaries', () => {
    for (const size of [0, 1, 2, 3, 0x7fff, 0x8000, 0x8001, 0x10003, 0xffff]) {
      const bytes = new Uint8Array(size)
      for (let i = 0; i < size; i++) {
        bytes[i] = (i * 31 + 7) % 256
      }
      const encoded = bytesToBase64(bytes)
      expect(encoded).toBe(Buffer.from(bytes).toString('base64'))
      expect(Array.from(Buffer.from(encoded, 'base64'))).toEqual(Array.from(bytes))
    }
  })

  it('does not mutate the source buffer', () => {
    const bytes = Uint8Array.from([...PNG_SIGNATURE, 1, 2, 3, 4, 5])
    const snapshot = new Uint8Array(bytes)
    bytesToBase64(bytes)
    expect(bytes).toEqual(snapshot)
  })
})

describe('encodeBytes FileReader path', () => {
  const savedFileReader = (globalThis as { FileReader?: unknown }).FileReader
  const savedBlob = (globalThis as { Blob?: unknown }).Blob

  afterEach(() => {
    if (savedFileReader === undefined) {
      delete (globalThis as { FileReader?: unknown }).FileReader
    } else {
      ;(globalThis as { FileReader?: unknown }).FileReader = savedFileReader
    }
    if (savedBlob === undefined) {
      delete (globalThis as { Blob?: unknown }).Blob
    } else {
      ;(globalThis as { Blob?: unknown }).Blob = savedBlob
    }
  })

  it('uses the native data URL path when FileReader is available', async () => {
    class FakeFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: ((event: unknown) => void) | null = null
      error: unknown = null

      readAsDataURL(blob: Blob) {
        void blob
        this.result = `data:application/octet-stream;base64,${Buffer.from([1, 2, 3, 4]).toString('base64')}`
        this.onload?.()
      }
    }
    ;(globalThis as { FileReader?: unknown }).FileReader = FakeFileReader

    expect(await encodeBytes(Uint8Array.from([1, 2, 3, 4]))).toBe('AQIDBA==')
  })

  it('falls back to chunked encoding when FileReader is missing', async () => {
    delete (globalThis as { FileReader?: unknown }).FileReader
    const bytes = Uint8Array.from([...PNG_SIGNATURE, 9, 8, 7])
    expect(await encodeBytes(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('surfaces FileReader failures instead of sending a broken image', async () => {
    class FailingFileReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: ((event: unknown) => void) | null = null
      error = new Error('reader exploded')

      readAsDataURL() {
        this.onerror?.(this.error)
      }
    }
    ;(globalThis as { FileReader?: unknown }).FileReader = FailingFileReader
    await expect(encodeBytes(Uint8Array.from(PNG_SIGNATURE))).rejects.toThrow(
      'reader exploded',
    )
  })
})

describe('dataUrlToBase64', () => {
  it('strips the data URL prefix and returns the base64 payload', () => {
    expect(dataUrlToBase64('data:image/png;base64,iVBORw0KGgo=')).toBe('iVBORw0KGgo=')
    expect(dataUrlToBase64('data:;base64,aGVsbG8=')).toBe('aGVsbG8=')
  })

  it('returns null for plain base64 strings without a data URL prefix', () => {
    expect(dataUrlToBase64('aGVsbG8=')).toBeNull()
  })

  it('rejects non-base64 data URLs with position context', () => {
    expect(() => dataUrlToBase64('data:text/plain,hello', { index: 2 })).toThrowError(
      /image #3.*not base64 encoded/,
    )
  })
})

describe('normalizeImage', () => {
  it('encodes recognized raw bytes to standard base64', async () => {
    const bytes = Uint8Array.from([...PNG_SIGNATURE, 0xff, 0x00, 0x7f])
    expect(await normalizeImage(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('passes plain base64 strings through unchanged', async () => {
    const base64 = 'aGVsbG8gd29ybGQ='
    expect(await normalizeImage(base64)).toBe(base64)
  })

  it('strips data URL prefixes so the server only receives base64', async () => {
    expect(await normalizeImage('data:image/png;base64,aGVsbG8=')).toBe('aGVsbG8=')
  })

  it('rejects raw bytes with no known image signature', async () => {
    const bytes = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04])
    await expect(
      normalizeImage(bytes, { index: 1, label: 'photo-2.png' }),
    ).rejects.toBeInstanceOf(InvalidImageError)
    try {
      await normalizeImage(bytes, { index: 1, label: 'photo-2.png' })
      throw new Error('expected normalizeImage to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidImageError)
      expect((error as InvalidImageError).index).toBe(1)
      expect((error as InvalidImageError).label).toBe('photo-2.png')
      expect((error as Error).message).toContain('image #2')
      expect((error as Error).message).toContain('photo-2.png')
    }
  })

  it('rejects empty inputs and non-base64 strings with clear messages', async () => {
    await expect(normalizeImage(new Uint8Array(0), { index: 0 })).rejects.toThrow(
      /image #1.*empty/,
    )
    await expect(normalizeImage('', { index: 3 })).rejects.toThrow(/image #4.*empty/)
    await expect(normalizeImage('not base64!', { index: 4 })).rejects.toThrow(/image #5/)
  })
})

describe('normalizeImages', () => {
  it('encodes a mixed list while preserving order', async () => {
    const png = Uint8Array.from([...PNG_SIGNATURE])
    const jpeg = Uint8Array.from([...JPEG_SIGNATURE])
    await expect(
      normalizeImages([png, 'aGVsbG8=', 'data:image/jpeg;base64,/9j/']),
    ).resolves.toEqual([Buffer.from(png).toString('base64'), 'aGVsbG8=', '/9j/'])
    expect((await normalizeImages([jpeg]))[0]).toBe(Buffer.from(jpeg).toString('base64'))
  })

  it('names the exact position of the first bad entry', async () => {
    const good = Uint8Array.from(PNG_SIGNATURE)
    const bad = Uint8Array.from([0x01, 0x02, 0x03])
    await expect(normalizeImages([good, bad, good])).rejects.toThrow(/image #2/)
  })
})
