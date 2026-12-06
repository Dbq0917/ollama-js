/** 对话模块内部的小工具：ID、事件发射、文本裁剪。 */

let idCounter = 0

function randomSuffix(): string {
  const globalCrypto = globalThis as { crypto?: { randomUUID?: () => string } }
  if (globalCrypto.crypto && typeof globalCrypto.crypto.randomUUID === 'function') {
    return globalCrypto.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  }
  return Math.random().toString(36).slice(2, 14)
}

/** 生成带前缀的可读唯一 id，同一进程内单调去重。 */
export function uid(prefix = 'id'): string {
  idCounter = (idCounter + 1) % 1_000_000
  return `${prefix}_${Date.now().toString(36)}_${randomSuffix()}${idCounter.toString(36)}`
}

export function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text
  }
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

type EventListener<TPayload> = (payload: TPayload) => void

/** 最小类型安全事件发射器，避免依赖 Node EventEmitter 以便同构使用。 */
export class Emitter<TEvents extends object> {
  private readonly listeners = new Map<keyof TEvents, Set<EventListener<unknown>>>()

  on<K extends keyof TEvents>(event: K, listener: EventListener<TEvents[K]>): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set<EventListener<unknown>>()
      this.listeners.set(event, set)
    }
    const wrapped = listener as EventListener<unknown>
    set.add(wrapped)
    return () => {
      this.listeners.get(event)?.delete(wrapped)
    }
  }

  emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): void {
    const set = this.listeners.get(event)
    if (!set) {
      return
    }
    for (const listener of [...set]) {
      listener(payload)
    }
  }

  listenerCount(event: keyof TEvents): number {
    return this.listeners.get(event)?.size ?? 0
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从任意内容里提取纯文本（兼容多模态 content 数组）。 */
export function textFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') {
          return part
        }
        if (isRecord(part) && typeof part.text === 'string') {
          return part.text
        }
        if (isRecord(part) && typeof part.content === 'string') {
          return part.content
        }
        return ''
      })
      .join('')
  }
  if (content === null || content === undefined) {
    return ''
  }
  return String(content)
}
