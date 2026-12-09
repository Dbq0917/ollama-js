import { describe, expect, it, vi } from 'vitest'
import { Ollama as BrowserOllama } from '../src/browser'
import { Ollama as NodeOllama } from '../src/index'
import { InvalidImageError } from '../src/image'

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03,
])

describe.each([
  ['browser', BrowserOllama],
  ['node', NodeOllama],
] as const)('%s image upload pipeline', (_, Client) => {
  const okResponse = () =>
    new Response(JSON.stringify({ model: 'dummy', created_at: new Date(), done: true }), {
      headers: { 'Content-Type': 'application/json' },
    })

  it('sends byte-for-byte base64 for raw bytes and strips data URL prefixes', async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse())
    const client = new Client({ fetch })
    const expectedBase64 = Buffer.from(PNG).toString('base64')

    await client.chat({
      model: 'dummy',
      messages: [
        {
          role: 'user',
          content: 'look at these',
          images: [PNG, `data:image/png;base64,${expectedBase64}`, expectedBase64],
        },
      ],
    })

    const body = JSON.parse(fetch.mock.calls[0][1].body)
    expect(body.messages[0].images).toEqual([
      expectedBase64,
      expectedBase64,
      expectedBase64,
    ])
    expect(
      body.messages[0].images.every(
        (value: string) =>
          !value.startsWith('data:') && Buffer.from(value, 'base64').equals(PNG),
      ),
    ).toBe(true)
  })

  it('rejects an unrecognized attachment locally with its position, before any fetch', async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse())
    const client = new Client({ fetch })
    const broken = Uint8Array.from([0x00, 0x01, 0x02, 0x03])

    await expect(
      client.generate({
        model: 'dummy',
        prompt: 'describe',
        images: [PNG, broken],
      }),
    ).rejects.toMatchObject({
      name: 'InvalidImageError',
      index: 1,
    })
    expect(fetch).not.toHaveBeenCalled()

    try {
      await client.generate({
        model: 'dummy',
        prompt: 'describe',
        images: [PNG, broken],
      })
      throw new Error('expected InvalidImageError')
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidImageError)
      expect((error as Error).message).toContain('image #2')
    }
  })

  it('rejects data URLs that are not base64 instead of forwarding them', async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse())
    const client = new Client({ fetch })

    await expect(
      client.chat({
        model: 'dummy',
        messages: [
          {
            role: 'user',
            content: 'x',
            images: ['data:text/plain,hello world'],
          },
        ],
      }),
    ).rejects.toBeInstanceOf(InvalidImageError)
    expect(fetch).not.toHaveBeenCalled()
  })
})
