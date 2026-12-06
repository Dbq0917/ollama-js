import { parseJSON } from './utils.js'

/**
 * A single record stored in a {@link StreamQueue}.
 */
export interface QueueRecord<T> {
  /** Stable identifier used for de-duplication. */
  id: string
  /** Monotonically increasing sequence number assigned on enqueue. */
  seq: number
  /** The normalized payload. */
  value: T
}

/**
 * The serializable state of a {@link StreamQueue}.
 */
export interface PersistedQueue<T> {
  version: number
  nextSeq: number
  records: QueueRecord<T>[]
  cursors: Record<string, number>
  recentIds: string[]
}

/**
 * Persistence adapter for a {@link StreamQueue}. Implementations must make
 * saved states durable enough to survive a process restart.
 */
export interface QueueStore<T> {
  load(): Promise<PersistedQueue<T> | null>
  save(state: PersistedQueue<T>): Promise<void>
}

/**
 * A {@link QueueStore} that keeps state in memory. Useful as a default and
 * for tests; pair with a durable store to survive process restarts.
 */
export class MemoryQueueStore<T> implements QueueStore<T> {
  private state: PersistedQueue<T> | null = null

  async load(): Promise<PersistedQueue<T> | null> {
    return this.state
      ? (JSON.parse(JSON.stringify(this.state)) as PersistedQueue<T>)
      : null
  }

  async save(state: PersistedQueue<T>): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as PersistedQueue<T>
  }
}

/**
 * Options for a {@link StreamQueue}.
 */
export interface StreamQueueOptions<T> {
  /** Persistence adapter. Omit to keep state in memory only. */
  store?: QueueStore<T>
  /**
   * Normalizes an incoming raw message into the current payload shape.
   * Use this to recognize older record formats and fill in defaults for
   * fields they are missing.
   */
  normalize?: (raw: unknown) => T
  /**
   * Extracts the de-duplication id from a normalized value. Defaults to the
   * value's `id` field when present, otherwise a stable content hash.
   */
  idOf?: (value: T) => string | undefined
  /**
   * How many ids of already-compacted records are remembered for
   * de-duplication. Bounds memory while still suppressing redeliveries.
   * Defaults to 4096.
   */
  dedupeWindow?: number
}

/**
 * Options for a named consumer of a {@link StreamQueue}.
 */
export interface ConsumerOptions {
  /**
   * Where a newly created consumer starts. `'latest'` (default) only receives
   * records appended after the consumer is created; `'start'` receives the
   * retained backlog as well. Restored consumers always resume from their
   * persisted cursor.
   */
  from?: 'latest' | 'start'
}

const QUEUE_STATE_VERSION = 1
const DEFAULT_DEDUPE_WINDOW = 4096

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined'
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
    )
  return `{${entries.join(',')}}`
}

const fnv1a = (input: string): string => {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

const defaultIdOf = <T>(value: T): string => {
  if (value !== null && typeof value === 'object' && 'id' in value) {
    return String((value as { id: unknown }).id)
  }
  return `hash:${fnv1a(stableStringify(value))}`
}

/**
 * A durable, multi-consumer queue for streamed messages.
 *
 * Producers append normalized, de-duplicated records with {@link enqueue} or
 * {@link ingest}; named consumers read via independent cursors, so a slow or
 * paused consumer never affects the others. Reconnecting a broken source and
 * ingesting again resumes from the break point without loss or duplication.
 * State can be persisted through a {@link QueueStore} so progress survives
 * process restarts, and records consumed by every consumer are compacted so
 * memory stays bounded on long replays.
 */
export class StreamQueue<T> {
  private records: QueueRecord<T>[] = []
  private nextSeq = 1
  private cursors = new Map<string, number>()
  private retainedIds = new Set<string>()
  private recentIds: string[] = []
  private recentIdSet = new Set<string>()
  private readonly waiters = new Set<() => void>()
  private readonly store?: QueueStore<T>
  private readonly normalize?: (raw: unknown) => T
  private readonly idOf?: (value: T) => string | undefined
  private readonly dedupeWindow: number
  private saveScheduled = false

  constructor(options: StreamQueueOptions<T> = {}) {
    this.store = options.store
    this.normalize = options.normalize
    this.idOf = options.idOf
    this.dedupeWindow = options.dedupeWindow ?? DEFAULT_DEDUPE_WINDOW
  }

  /**
   * Creates a queue and restores any previously persisted state.
   */
  static async open<T>(options: StreamQueueOptions<T> = {}): Promise<StreamQueue<T>> {
    const queue = new StreamQueue<T>(options)
    await queue.restore()
    return queue
  }

  /** Number of records currently retained (not yet consumed by everyone). */
  get size(): number {
    return this.records.length
  }

  /** The current cursor of a named consumer, or undefined if unknown. */
  cursorOf(name: string): number | undefined {
    return this.cursors.get(name)
  }

  /**
   * Normalizes and appends a raw message. Returns the stored record, or null
   * when the message is a duplicate of one already seen.
   */
  enqueue(raw: unknown): QueueRecord<T> | null {
    const value = this.normalize ? this.normalize(raw) : (raw as T)
    const id = this.idOf?.(value) ?? defaultIdOf(value)
    if (this.retainedIds.has(id) || this.recentIdSet.has(id)) {
      return null
    }
    const record: QueueRecord<T> = { id, seq: this.nextSeq++, value }
    this.records.push(record)
    this.retainedIds.add(id)
    this.notify()
    this.scheduleSave()
    return record
  }

  /**
   * Consumes a source into the queue. Accepts either a byte stream (parsed as
   * newline-delimited JSON) or an async iterable of raw messages. If the
   * source fails partway, everything appended so far stays queued; call
   * `ingest` again with the reconnected source to resume. Redelivered
   * messages are de-duplicated by id. Returns the number of records appended.
   */
  async ingest(
    source: ReadableStream<Uint8Array> | AsyncIterable<unknown>,
  ): Promise<number> {
    const iterable =
      typeof (source as ReadableStream<Uint8Array>).getReader === 'function'
        ? parseJSON(source as ReadableStream<Uint8Array>)
        : (source as AsyncIterable<unknown>)
    let count = 0
    for await (const item of iterable) {
      if (this.enqueue(item)) {
        count++
      }
    }
    return count
  }

  /**
   * Returns a named consumer with its own cursor. Consumers with the same
   * name share a cursor across restarts; different names progress
   * independently over the same records.
   */
  consumer(name: string, options: ConsumerOptions = {}): QueueConsumer<T> {
    if (!this.cursors.has(name)) {
      this.cursors.set(
        name,
        options.from === 'start' ? this.baseSeq() - 1 : this.nextSeq - 1,
      )
      this.scheduleSave()
    }
    return new QueueConsumer<T>(this, name)
  }

  /**
   * Removes a consumer and its cursor so it no longer pins records against
   * compaction.
   */
  removeConsumer(name: string): void {
    if (this.cursors.delete(name)) {
      this.compact()
      this.scheduleSave()
    }
    this.notify()
  }

  /** Persists the current state immediately. */
  async flush(): Promise<void> {
    if (this.store) {
      await this.store.save(this.snapshot())
    }
  }

  /** @internal Returns the record after `seq`, or undefined if none yet. */
  recordAfter(seq: number): QueueRecord<T> | undefined {
    if (this.records.length === 0) {
      return undefined
    }
    const index = Math.max(seq + 1 - this.records[0].seq, 0)
    return index < this.records.length ? this.records[index] : undefined
  }

  /** @internal Advances a consumer cursor and compacts consumed records. */
  advanceCursor(name: string, seq: number): void {
    const current = this.cursors.get(name)
    if (current === undefined || seq <= current) {
      return
    }
    this.cursors.set(name, seq)
    this.compact()
    this.scheduleSave()
  }

  /** @internal Resolves once new records arrive or consumers change. */
  waitForChange(): Promise<void> {
    return new Promise((resolve) => this.waiters.add(resolve))
  }

  /** @internal Wakes consumers waiting for new records. */
  notify(): void {
    const pending = [...this.waiters]
    this.waiters.clear()
    for (const resolve of pending) {
      resolve()
    }
  }

  private baseSeq(): number {
    return this.records.length > 0 ? this.records[0].seq : this.nextSeq
  }

  private rememberId(id: string): void {
    this.recentIds.push(id)
    this.recentIdSet.add(id)
    while (this.recentIds.length > this.dedupeWindow) {
      const evicted = this.recentIds.shift() as string
      this.recentIdSet.delete(evicted)
    }
  }

  private compact(): void {
    if (this.cursors.size === 0) {
      return
    }
    let min = Infinity
    for (const cursor of this.cursors.values()) {
      min = Math.min(min, cursor)
    }
    let drop = 0
    while (drop < this.records.length && this.records[drop].seq <= min) {
      const id = this.records[drop].id
      this.retainedIds.delete(id)
      this.rememberId(id)
      drop++
    }
    if (drop > 0) {
      this.records.splice(0, drop)
    }
  }

  private snapshot(): PersistedQueue<T> {
    const cursors: Record<string, number> = {}
    for (const [name, cursor] of this.cursors) {
      cursors[name] = cursor
    }
    return {
      version: QUEUE_STATE_VERSION,
      nextSeq: this.nextSeq,
      records: this.records,
      cursors,
      recentIds: this.recentIds,
    }
  }

  private scheduleSave(): void {
    if (!this.store || this.saveScheduled) {
      return
    }
    this.saveScheduled = true
    queueMicrotask(() => {
      this.saveScheduled = false
      void this.store?.save(this.snapshot()).catch((error) => {
        console.warn('stream queue: failed to persist state', error)
      })
    })
  }

  private async restore(): Promise<void> {
    if (!this.store) {
      return
    }
    const state = await this.store.load()
    if (!state || state.version !== QUEUE_STATE_VERSION) {
      return
    }
    this.nextSeq = state.nextSeq
    this.records = state.records
    this.cursors = new Map()
    for (const name of Object.keys(state.cursors)) {
      this.cursors.set(name, state.cursors[name])
    }
    this.retainedIds = new Set(state.records.map((record) => record.id))
    this.recentIds = state.recentIds.slice(-this.dedupeWindow)
    this.recentIdSet = new Set(this.recentIds)
  }
}

/**
 * A named, cursor-based view over a {@link StreamQueue}. Iteration yields
 * each record after the consumer's cursor exactly once per cursor position,
 * pausing blocks delivery without losing the position, and resuming continues
 * from the next undelivered record rather than replaying from the start.
 */
export class QueueConsumer<T> implements AsyncIterable<QueueRecord<T>> {
  private paused = false
  private closed = false
  private iterating = false
  private readonly resumeWaiters = new Set<() => void>()

  constructor(
    private readonly queue: StreamQueue<T>,
    readonly name: string,
  ) {}

  /** Sequence number of the last record delivered to this consumer. */
  get cursor(): number {
    return this.queue.cursorOf(this.name) ?? 0
  }

  /** Whether delivery to this consumer is currently paused. */
  get isPaused(): boolean {
    return this.paused
  }

  /** Stops delivery. The cursor is held; nothing is skipped or replayed. */
  pause(): void {
    this.paused = true
  }

  /** Resumes delivery from the next undelivered record. */
  resume(): void {
    this.paused = false
    const pending = [...this.resumeWaiters]
    this.resumeWaiters.clear()
    for (const resolve of pending) {
      resolve()
    }
    this.queue.notify()
  }

  /** Detaches the consumer and releases its cursor from the queue. */
  close(): void {
    this.closed = true
    this.resume()
    this.queue.removeConsumer(this.name)
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<QueueRecord<T>> {
    if (this.iterating) {
      throw new Error(`consumer "${this.name}" already has an active iterator`)
    }
    this.iterating = true
    let pending: QueueRecord<T> | null = null
    try {
      while (!this.closed) {
        if (this.paused) {
          await new Promise<void>((resolve) => this.resumeWaiters.add(resolve))
          continue
        }
        const record = this.queue.recordAfter(this.cursor)
        if (!record) {
          await this.queue.waitForChange()
          continue
        }
        pending = record
        yield record
        this.queue.advanceCursor(this.name, record.seq)
        pending = null
      }
    } finally {
      if (pending) {
        this.queue.advanceCursor(this.name, pending.seq)
      }
      this.iterating = false
    }
  }
}
