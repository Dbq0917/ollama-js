import { describe, it, expect } from 'vitest'
import { StreamQueue, MemoryQueueStore, QueueConsumer } from '../src/queue'
import type { QueueRecord } from '../src/queue'

interface Line {
  id?: string
  text: string
  offset?: number
}

const encoder = new TextEncoder()

const byteStream = (chunks: string[], fail = false): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      if (!fail) {
        controller.close()
      }
    },
    pull(controller) {
      if (fail) {
        controller.error(new Error('connection reset'))
      }
    },
  })

const ndjson = (lines: Line[]): string[] =>
  lines.map((line) => JSON.stringify(line) + '\n')

const lines = (n: number, prefix = 'line'): Line[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${i + 1}`,
    text: `${prefix} ${i + 1}`,
  }))

const take = async <T>(
  consumer: QueueConsumer<T>,
  n: number,
): Promise<QueueRecord<T>[]> => {
  const out: QueueRecord<T>[] = []
  for await (const record of consumer) {
    out.push(record)
    if (out.length >= n) {
      break
    }
  }
  return out
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('StreamQueue', () => {
  it('resumes after a reconnect without losing or repeating lines', async () => {
    const queue = new StreamQueue<Line>()
    const screen = queue.consumer('screen')

    await expect(
      queue.ingest(byteStream(ndjson(lines(5)).slice(0, 3), true)),
    ).rejects.toThrow('connection reset')

    const appended = await queue.ingest(byteStream(ndjson(lines(5))))
    expect(appended).toBe(2)

    const received = await take(screen, 5)
    expect(received.map((r) => r.value.text)).toEqual(lines(5).map((l) => l.text))
  })

  it('pause holds the cursor and resume continues where it stopped', async () => {
    const queue = new StreamQueue<Line>()
    const screen = queue.consumer('screen')
    const iterator = screen[Symbol.asyncIterator]()

    queue.enqueue({ id: 'a', text: 'line 1' })
    expect((await iterator.next()).value.value.text).toBe('line 1')

    screen.pause()
    queue.enqueue({ id: 'b', text: 'line 2' })
    queue.enqueue({ id: 'c', text: 'line 3' })

    const pending = iterator.next()
    expect(await Promise.race([pending, tick().then(() => 'timeout')])).toBe('timeout')

    screen.resume()
    expect((await pending).value.value.text).toBe('line 2')
    expect((await iterator.next()).value.value.text).toBe('line 3')
    await iterator.return(undefined)
  })

  it('lets two consumers progress independently over the same records', async () => {
    const queue = new StreamQueue<Line>()
    const left = queue.consumer('left')
    const right = queue.consumer('right')

    for (const line of lines(3)) {
      queue.enqueue(line)
    }

    const leftSeen = await take(left, 3)
    expect(leftSeen.map((r) => r.value.text)).toEqual(lines(3).map((l) => l.text))
    expect(queue.cursorOf('right')).toBe(0)

    const rightSeen = await take(right, 3)
    expect(rightSeen.map((r) => r.value.text)).toEqual(lines(3).map((l) => l.text))
  })

  it('restores records and cursors from the store after a restart', async () => {
    const store = new MemoryQueueStore<Line>()
    const first = await StreamQueue.open<Line>({ store })
    const screen = first.consumer('screen')

    for (const line of lines(3)) {
      first.enqueue(line)
    }
    await take(screen, 2)
    await first.flush()

    const second = await StreamQueue.open<Line>({ store })
    expect(second.cursorOf('screen')).toBe(2)
    const rest = await take(second.consumer('screen'), 1)
    expect(rest.map((r) => r.value.text)).toEqual(['line 3'])
  })

  it('recognizes the old record shape and fills in defaults', async () => {
    const queue = new StreamQueue<Required<Line>>({
      normalize: (raw) => {
        const value = raw as Line
        return { id: value.id ?? 'legacy', text: value.text, offset: value.offset ?? 0 }
      },
    })
    const screen = queue.consumer('screen')

    queue.enqueue({ text: 'old format line' })
    const [record] = await take(screen, 1)
    expect(record.value.offset).toBe(0)
    expect(record.value.text).toBe('old format line')
  })

  it('emits each duplicate delivery only once', async () => {
    const queue = new StreamQueue<Line>()
    const screen = queue.consumer('screen')

    queue.enqueue({ id: 'dup', text: 'line' })
    expect(queue.enqueue({ id: 'dup', text: 'line' })).toBeNull()
    expect(queue.size).toBe(1)

    const received = await take(screen, 1)
    expect(received).toHaveLength(1)

    await queue.flush()
    expect(queue.size).toBe(0)
    expect(queue.enqueue({ id: 'dup', text: 'line' })).toBeNull()
  })

  it('only processes newly appended records on long replays', async () => {
    const queue = new StreamQueue<Line>()
    const screen = queue.consumer('screen')

    for (const line of lines(1000)) {
      queue.enqueue(line)
    }
    const caught = await take(screen, 1000)
    expect(caught[caught.length - 1].value.text).toBe('line 1000')

    queue.enqueue({ id: 'new', text: 'new line' })
    const [next] = await take(screen, 1)
    expect(next.value.text).toBe('new line')
    expect(next.seq).toBe(1001)
  })

  it('compacts records every consumer has passed', async () => {
    const queue = new StreamQueue<Line>()
    const left = queue.consumer('left')
    const right = queue.consumer('right')

    for (const line of lines(100)) {
      queue.enqueue(line)
    }
    await take(left, 100)
    expect(queue.size).toBe(100)
    await take(right, 100)
    expect(queue.size).toBe(0)
    left.close()
    right.close()

    const tail = queue.consumer('tail')
    const iterator = tail[Symbol.asyncIterator]()
    for (const line of lines(5000, 'tail')) {
      queue.enqueue(line)
      await iterator.next()
    }
    expect(queue.size).toBeLessThanOrEqual(1)
    await iterator.return(undefined)
  })

  it('new consumers default to only new records, or the backlog with from: start', async () => {
    const queue = new StreamQueue<Line>()
    for (const line of lines(3)) {
      queue.enqueue(line)
    }

    const late = queue.consumer('late')
    const replay = queue.consumer('replay', { from: 'start' })
    queue.enqueue({ id: 'x', text: 'line 4' })
    const [only] = await take(late, 1)
    expect(only.value.text).toBe('line 4')

    const all = await take(replay, 4)
    expect(all.map((r) => r.value.text)).toEqual(lines(4).map((l) => l.text))
  })
})
