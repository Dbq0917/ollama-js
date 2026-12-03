import { describe, it, expect, vi } from 'vitest'
import { Ollama } from '../src/browser'
import type { ChatResponse } from '../src/interfaces'

interface RecordedCall {
  body: any
  signal?: AbortSignal
}

const streamResponse = (messages: { role: string; content: string }[]) => {
  const chunks: ChatResponse[] = messages.map((message) => ({
    model: 'dummy',
    created_at: new Date(),
    message: { role: message.role, content: message.content },
    done: false,
    done_reason: '',
    total_duration: 0,
    load_duration: 0,
    prompt_eval_count: 0,
    prompt_eval_duration: 0,
    eval_count: 0,
    eval_duration: 0,
  }))
  chunks.push({
    model: 'dummy',
    created_at: new Date(),
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    total_duration: 1,
    load_duration: 0,
    prompt_eval_count: 1,
    prompt_eval_duration: 0,
    eval_count: 1,
    eval_duration: 0,
  })
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`))
      }
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

const createClient = (calls: RecordedCall[]) => {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({
      body: JSON.parse((init.body as string) ?? '{}'),
      signal: init.signal as AbortSignal | undefined,
    })
    return streamResponse([{ role: 'assistant', content: 'pong' }])
  })
  return new Ollama({ host: 'http://localhost:11434', fetch: fetchMock })
}

// A stream that emits one chunk and then stays open, so aborting actually
// interrupts an in-flight request instead of racing a completed one.
const hangingStreamResponse = (signal?: AbortSignal) => {
  const chunk: ChatResponse = {
    model: 'dummy',
    created_at: new Date(),
    message: { role: 'assistant', content: 'pong' },
    done: false,
    done_reason: '',
    total_duration: 0,
    load_duration: 0,
    prompt_eval_count: 0,
    prompt_eval_duration: 0,
    eval_count: 0,
    eval_duration: 0,
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(chunk)}\n`))
      // Mimic real fetch: aborting the request errors the response stream.
      signal?.addEventListener('abort', () => {
        controller.error(new DOMException('The user aborted a request.', 'AbortError'))
      })
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  })
}

describe('chat session keep_alive group', () => {
  it('keeps the longest keep_alive and replays per-session history', async () => {
    const calls: RecordedCall[] = []
    const client = createClient(calls)

    const firstStream = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'first question' }],
      keep_alive: '30m',
      stream: true,
      session_id: 'session-keep-alive',
    })
    for await (const _chunk of firstStream) {
      // consume the full response
    }

    const secondStream = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'second question' }],
      keep_alive: '5m',
      stream: true,
      session_id: 'session-keep-alive',
    })
    for await (const _chunk of secondStream) {
      // consume the full response
    }

    // First request sends only the new user message and keeps 30m.
    expect(calls[0].body.session_id).toBeUndefined()
    expect(calls[0].body.keep_alive).toBe('30m')
    expect(calls[0].body.messages).toEqual([{ role: 'user', content: 'first question' }])

    // The shorter 5m request must not downgrade the session keep_alive.
    expect(calls[1].body.keep_alive).toBe('30m')

    // Follow-up turns automatically carry the complete per-session history.
    expect(calls[1].body.messages).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'pong' },
      { role: 'user', content: 'second question' },
    ])

    const session = client.getSession('session-keep-alive')
    expect(session?.keep_alive).toBe('30m')
    expect(session?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
  })

  it('aborts only the target session and keeps the partial reply out of future history', async () => {
    const calls: RecordedCall[] = []
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal | undefined
      calls.push({
        body: JSON.parse((init.body as string) ?? '{}'),
        signal,
      })
      if (calls.length === 1) {
        return hangingStreamResponse(signal)
      }
      return streamResponse([{ role: 'assistant', content: 'pong' }])
    })
    const client = new Ollama({ host: 'http://localhost:11434', fetch: fetchMock })

    const abortedStream = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'question to stop' }],
      keep_alive: '30m',
      stream: true,
      session_id: 'session-abort',
    })

    let consumed = ''
    await expect(async () => {
      for await (const chunk of abortedStream) {
        consumed += chunk.message.content
        if (consumed === 'pong') {
          client.abort('session-abort')
        }
      }
    }).rejects.toBeTruthy()

    const session = client.getSession('session-abort')
    expect(session).toBeDefined()
    const partial = session!.messages.find((message) => message.role === 'assistant')
    expect(partial?.incomplete).toBe(true)
    expect(partial?.content).toBe('pong')

    // The next turn still shows the partial reply locally...
    expect(session!.messages).toContain(partial)

    const nextStream = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'follow up' }],
      stream: true,
      session_id: 'session-abort',
    })
    for await (const _chunk of nextStream) {
      // consume the full response
    }

    // ...but the incomplete assistant message is not sent to the server.
    const outgoingContents = calls[1].body.messages.map(
      (message: { content: string }) => message.content,
    )
    expect(outgoingContents).toEqual(['question to stop', 'follow up'])
    expect(
      calls[1].body.messages.some(
        (message: { incomplete?: boolean }) => message.incomplete,
      ),
    ).toBe(false)
  })

  it('does not abort streams belonging to another session', async () => {
    const calls: RecordedCall[] = []
    const client = createClient(calls)

    const streamA = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'a' }],
      stream: true,
      session_id: 'session-a',
    })
    const streamB = await client.chat({
      model: 'dummy',
      messages: [{ role: 'user', content: 'b' }],
      stream: true,
      session_id: 'session-b',
    })

    client.abort('session-a')
    expect(streamA.isAborted).toBe(true)
    expect(streamB.isAborted).toBe(false)

    client.abort()
  })
})
