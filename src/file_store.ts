import { promises as fs } from 'node:fs'
import { dirname, resolve } from 'node:path'

import type { PersistedQueue, QueueStore } from './queue.js'

/**
 * A {@link QueueStore} that persists queue state to a JSON file, so stream
 * progress survives process restarts. Writes are atomic (write to a temp
 * file, then rename).
 */
export class FileQueueStore<T> implements QueueStore<T> {
  private readonly path: string

  constructor(path: string) {
    this.path = resolve(path)
  }

  async load(): Promise<PersistedQueue<T> | null> {
    try {
      const raw = await fs.readFile(this.path, 'utf8')
      return JSON.parse(raw) as PersistedQueue<T>
    } catch {
      return null
    }
  }

  async save(state: PersistedQueue<T>): Promise<void> {
    await fs.mkdir(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    await fs.writeFile(tmp, JSON.stringify(state), 'utf8')
    await fs.rename(tmp, this.path)
  }
}
