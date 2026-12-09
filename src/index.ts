import { AbortableAsyncIterator } from './utils.js'

import fs, { promises } from 'node:fs'
import { resolve } from 'node:path'
import { Ollama as OllamaBrowser } from './browser.js'
import { InvalidImageError, dataUrlToBase64, detectImageFormat } from './image.js'

import type { CreateRequest, ProgressResponse } from './interfaces.js'

export class Ollama extends OllamaBrowser {
  async encodeImage(
    image: Uint8Array | Buffer | string,
    label?: string,
  ): Promise<string> {
    if (typeof image === 'string') {
      let isPath = false
      try {
        isPath = fs.existsSync(image)
      } catch {
        isPath = false
      }
      if (isPath) {
        // this is a filepath, read the file and convert it to base64
        const fileBuffer = await promises.readFile(resolve(image))
        return this.encodeBytes(fileBuffer, { label: label ?? image })
      }
      // base64 strings and data URLs are validated without touching payloads
      if (image.length === 0) {
        throw new InvalidImageError('empty image string', { label })
      }
      const dataUrlPayload = dataUrlToBase64(image, { label })
      if (dataUrlPayload !== null) {
        return dataUrlPayload
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image)) {
        throw new InvalidImageError(
          'not a recognized image: expected raw bytes, a base64 string, or a base64 data URL',
          { label },
        )
      }
      return image
    }
    return this.encodeBytes(image, { label })
  }

  private encodeBytes(image: Uint8Array | Buffer, context: { label?: string }): string {
    const bytes = image instanceof Uint8Array ? image : Uint8Array.from(image)
    if (bytes.byteLength === 0) {
      throw new InvalidImageError('empty image (0 bytes)', context)
    }
    if (!detectImageFormat(bytes)) {
      throw new InvalidImageError(
        'unrecognized image format: expected PNG, JPEG, WebP, GIF, or BMP magic bytes',
        context,
      )
    }
    // Buffer.toString runs in native code, so no whole-file JS string is built
    return Buffer.from(bytes).toString('base64')
  }

  /**
   * checks if a file exists
   * @param path {string} - The path to the file
   * @private @internal
   * @returns {Promise<boolean>} - Whether the file exists or not
   */
  private async fileExists(path: string): Promise<boolean> {
    try {
      await promises.access(path)
      return true
    } catch {
      return false
    }
  }

  create(
    request: CreateRequest & { stream: true },
  ): Promise<AbortableAsyncIterator<ProgressResponse>>
  create(request: CreateRequest & { stream?: false }): Promise<ProgressResponse>

  async create(
    request: CreateRequest,
  ): Promise<ProgressResponse | AbortableAsyncIterator<ProgressResponse>> {
    // fail if request.from is a local path
    // TODO: https://github.com/ollama/ollama-js/issues/191
    if (request.from && (await this.fileExists(resolve(request.from)))) {
      throw Error('Creating with a local path is not currently supported from ollama-js')
    }

    if (request.stream) {
      return super.create(request as CreateRequest & { stream: true })
    } else {
      return super.create(request as CreateRequest & { stream: false })
    }
  }
}

export default new Ollama()

// export all types from the main entry point so that packages importing types dont need to specify paths
export * from './interfaces.js'
export * from './image.js'

export type { AbortableAsyncIterator }
