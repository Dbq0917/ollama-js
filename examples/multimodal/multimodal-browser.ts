import ollama, { InvalidImageError } from 'ollama/browser'

/**
 * Browser album-picker flow.
 *
 * Pass the picked File straight in as bytes. The library magic-number
 * validates every attachment and base64-encodes it natively, so the model
 * receives the original file byte-for-byte without a whole-file string copy.
 * Unrecognized images fail locally with an InvalidImageError that names the
 * entry and its position, instead of an opaque server "invalid image" 400.
 */
async function describeSelectedPhotos(files: File[]): Promise<void> {
  try {
    const images = await Promise.all(
      files.map(async (file) => new Uint8Array(await file.arrayBuffer())),
    )
    const response = await ollama.chat({
      model: 'llava',
      messages: [{ role: 'user', content: 'describe these images:', images }],
    })
    console.log(response.message.content)
  } catch (error) {
    if (error instanceof InvalidImageError) {
      // e.g. "image #2 \"vacation.heic\": unrecognized image format: ..."
      console.error(`Cannot send ${error.message}`)
      return
    }
    throw error
  }
}

// Wire it to a picker, e.g.:
//   <input id="picker" type="file" accept="image/png,image/jpeg,image/webp" multiple />
export function bindPicker(input: HTMLInputElement): void {
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? [])
    if (files.length) {
      void describeSelectedPhotos(files)
    }
  })
}
