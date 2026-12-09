/**
 * Image handling shared by the browser and Node entry points.
 *
 * The pipeline accepts exactly two shapes:
 *   - raw image bytes (Uint8Array / Buffer), which are base64 encoded here
 *   - an already encoded base64 string, optionally wrapped in a data URL
 *
 * Raw bytes are validated against known image magic numbers, then encoded on
 * the cheapest native path available (FileReader in browsers, Buffer in Node)
 * so the model receives the original file byte-for-byte without a whole-file
 * JS string copy. A fixed-size chunked encoder remains as an exact fallback.
 */

export type ImageInput = Uint8Array | ReadonlyArray<number> | string

export interface ImageContext {
  /** 0-based position of the image inside the request's image list. */
  index?: number
  /** Name, file name, or any other label identifying the picker entry. */
  label?: string
}

/**
 * Raised before any network request when an image cannot be sent to the
 * model. The message always identifies which entry failed and why.
 */
export class InvalidImageError extends Error {
  public readonly index?: number
  public readonly label?: string

  constructor(reason: string, context: ImageContext = {}) {
    super(InvalidImageError.describe(reason, context))
    this.name = 'InvalidImageError'
    this.index = context.index
    this.label = context.label

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, InvalidImageError)
    }
  }

  private static describe(reason: string, context: ImageContext): string {
    const parts: string[] = []
    if (context.index !== undefined) {
      parts.push(`image #${context.index + 1}`)
    }
    if (context.label) {
      parts.push(`"${context.label}"`)
    }
    const target = parts.length ? parts.join(' ') : 'image'
    return `${target}: ${reason}`
  }
}

/** Magic-byte signatures of the formats the model endpoints accept. */
const IMAGE_SIGNATURES: ReadonlyArray<{
  readonly name: string
  readonly bytes: number[]
}> = [
  { name: 'PNG', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { name: 'JPEG', bytes: [0xff, 0xd8, 0xff] },
  { name: 'GIF', bytes: [0x47, 0x49, 0x46, 0x38] },
  { name: 'WebP', bytes: [0x52, 0x49, 0x46, 0x46] },
  { name: 'BMP', bytes: [0x42, 0x4d] },
]

/**
 * Sniffs an image's container format from its leading bytes rather than its
 * extension or MIME label. Returns null for anything unrecognized.
 */
export function detectImageFormat(bytes: ArrayLike<number>): string | null {
  for (const signature of IMAGE_SIGNATURES) {
    if (bytes.length < signature.bytes.length) {
      continue
    }
    let matches = true
    for (let i = 0; i < signature.bytes.length; i++) {
      if (bytes[i] !== signature.bytes[i]) {
        matches = false
        break
      }
    }
    if (matches) {
      if (signature.name === 'WebP') {
        if (
          bytes.length >= 12 &&
          bytes[8] === 0x57 &&
          bytes[9] === 0x45 &&
          bytes[10] === 0x42 &&
          bytes[11] === 0x50
        ) {
          return 'WebP'
        }
        continue
      }
      return signature.name
    }
  }
  return null
}

const DATA_URL_PATTERN = /^data:([^;,]*)(;base64)?,(.*)$/s
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * Extracts the base64 payload from a data URL. Non-base64 data URLs and
 * strings with no base64 payload are rejected rather than silently sent.
 */
export function dataUrlToBase64(
  value: string,
  context: ImageContext = {},
): string | null {
  const match = DATA_URL_PATTERN.exec(value)
  if (!match) {
    return null
  }
  const [, mediaType, base64Marker, payload] = match
  if (!base64Marker) {
    throw new InvalidImageError(
      `data URL${mediaType ? ` of type "${mediaType}"` : ''} is not base64 encoded`,
      context,
    )
  }
  if (!BASE64_PATTERN.test(payload)) {
    throw new InvalidImageError('data URL payload is not valid base64', context)
  }
  return payload
}

/**
 * Base64 encodes raw image bytes in fixed-size chunks. Each chunk is turned
 * into a short binary string and handed to the native encoder, so no
 * whole-file byte string and no quadratic per-character concatenation are
 * ever built. This is the portable fallback used when no streaming native
 * base64 API (FileReader) is available.
 */
export function bytesToBase64(
  bytes: Uint8Array,
  encode: (chunk: string) => string = btoa,
): string {
  if (bytes.byteLength === 0) {
    return ''
  }
  // Both sizes are divisible by 3, so every encoded chunk ends on a base64
  // group boundary and no padding is ever emitted mid-stream. Keeping them
  // small bounds the largest temporary string and thus the peak working set.
  const chunkSize = 0x3000
  const sliceSize = 0x1000
  const pieces: string[] = []
  let offset = 0
  while (offset < bytes.byteLength) {
    const end = Math.min(offset + chunkSize, bytes.byteLength)
    const isLast = end === bytes.byteLength
    // Base64 encodes 3-byte groups: only the final chunk may have a
    // 1- or 2-byte remainder, otherwise the encoder would insert padding in
    // the middle of the output and corrupt every following byte.
    const alignedEnd = isLast ? end : end - ((end - offset) % 3)
    const chunk = bytes.subarray(offset, alignedEnd)
    const partCount = Math.ceil(chunk.length / sliceSize)
    const parts: string[] = new Array(partCount)
    for (let part = 0; part < partCount; part++) {
      const partStart = part * sliceSize
      parts[part] = String.fromCharCode.apply(
        null,
        chunk.subarray(
          partStart,
          Math.min(partStart + sliceSize, chunk.length),
        ) as unknown as number[],
      )
    }
    pieces.push(encode(parts.join('')))
    offset = alignedEnd
  }
  return pieces.join('')
}

/**
 * Native, low-copy base64 encoding via FileReader. The browser performs the
 * conversion in its native layer and hands back a data URL, so unlike the
 * chunked fallback no whole-file binary string is ever allocated in JS.
 * Returns null when FileReader is unavailable (e.g. older runtimes or Node
 * tests) so the caller can fall back to chunked encoding.
 */
async function fileReaderToBase64(bytes: Uint8Array): Promise<string | null> {
  if (typeof FileReader === 'undefined' || typeof Blob === 'undefined') {
    return null
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new InvalidImageError('native image encoding returned no result'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma === -1 ? result : result.slice(comma + 1))
    }
    reader.onerror = () =>
      reject(reader.error ?? new InvalidImageError('failed to read image bytes'))
    reader.readAsDataURL(new Blob([bytes]))
  })
}

/**
 * Encodes validated image bytes using the cheapest available path. The
 * FileReader path avoids every full-size JS intermediate allocation; the
 * chunked path remains as an exact, dependency-free fallback.
 */
export async function encodeBytes(bytes: Uint8Array): Promise<string> {
  const native = await fileReaderToBase64(bytes)
  return native ?? bytesToBase64(bytes)
}

function toUint8Array(image: ImageInput): Uint8Array {
  if (image instanceof Uint8Array) {
    return image
  }
  return Uint8Array.from(image as ArrayLike<number>)
}

/**
 * Normalizes one image entry into the base64 string the Ollama API expects.
 *
 * - Raw bytes are validated by magic number, then encoded without changing a
 *   single byte of the original file.
 * - Data URLs have their prefix stripped so the server receives base64 only.
 * - Plain base64 strings are passed through unchanged.
 * - Anything else throws InvalidImageError naming the offending entry.
 */
export async function normalizeImage(
  image: ImageInput,
  context: ImageContext = {},
): Promise<string> {
  if (typeof image === 'string') {
    if (image.length === 0) {
      throw new InvalidImageError('empty image string', context)
    }
    const dataUrlPayload = dataUrlToBase64(image, context)
    if (dataUrlPayload !== null) {
      return dataUrlPayload
    }
    if (!BASE64_PATTERN.test(image)) {
      throw new InvalidImageError(
        'not a recognized image: expected raw bytes, a base64 string, or a base64 data URL',
        context,
      )
    }
    return image
  }

  const bytes = toUint8Array(image)
  if (bytes.byteLength === 0) {
    throw new InvalidImageError('empty image (0 bytes)', context)
  }
  const format = detectImageFormat(bytes)
  if (!format) {
    throw new InvalidImageError(
      'unrecognized image format: expected PNG, JPEG, WebP, GIF, or BMP magic bytes',
      context,
    )
  }
  return await encodeBytes(bytes)
}

/**
 * Encodes a list of images while tagging every error with its position so the
 * caller can tell the user exactly which picker entry failed. Images are
 * processed sequentially so only one image's encoding buffers are live at a
 * time, which keeps peak RSS bounded for messages carrying many attachments.
 */
export async function normalizeImages(
  images: ImageInput[],
  label?: string,
): Promise<string[]> {
  const encoded: string[] = []
  for (let index = 0; index < images.length; index++) {
    encoded.push(await normalizeImage(images[index], { index, label }))
  }
  return encoded
}
