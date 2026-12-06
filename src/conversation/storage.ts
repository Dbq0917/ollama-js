/**
 * 键值存储抽象与三种实现：
 * - MemoryKvStorage + MemoryStorageBus：同一进程内模拟多个标签页共享存储，
 *   写入只通知“其他标签”，与浏览器 storage 事件语义一致；
 * - FileKvStorage：Node 环境的原子 JSON 文件存储（临时文件 + rename），
 *   新实例重读同一目录即可模拟应用重启；
 * - LocalStorageKvStorage：浏览器 localStorage，监听跨标签 storage 事件。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { uid } from './util.js'

export interface KvStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  /** 订阅其他上下文（其他标签/实例）对某个 key 的写入；返回取消订阅函数。 */
  subscribe?(key: string, listener: (key: string) => void): () => void
}

type BusListener = (key: string, originTabId: string) => void

/** 多个 MemoryKvStorage 标签共享的数据面与事件总线。 */
export class MemoryStorageBus {
  private readonly data = new Map<string, string>()
  private readonly listeners = new Set<BusListener>()

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null
  }

  setItem(key: string, value: string, originTabId: string): void {
    this.data.set(key, value)
    this.emit(key, originTabId)
  }

  removeItem(key: string, originTabId: string): void {
    this.data.delete(key)
    this.emit(key, originTabId)
  }

  subscribe(listener: BusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(key: string, originTabId: string): void {
    for (const listener of [...this.listeners]) {
      listener(key, originTabId)
    }
  }
}

/** 内存键值存储；每个实例代表一个标签页，默认挂在同一条总线上。 */
export class MemoryKvStorage implements KvStorage {
  readonly tabId: string
  private readonly bus: MemoryStorageBus

  constructor(bus: MemoryStorageBus = new MemoryStorageBus(), tabId?: string) {
    this.bus = bus
    this.tabId = tabId ?? uid('tab')
  }

  /** 开两个共享同一总线的标签存储。 */
  static createPair(): [MemoryKvStorage, MemoryKvStorage] {
    const bus = new MemoryStorageBus()
    return [new MemoryKvStorage(bus), new MemoryKvStorage(bus)]
  }

  getItem(key: string): string | null {
    return this.bus.getItem(key)
  }

  setItem(key: string, value: string): void {
    this.bus.setItem(key, value, this.tabId)
  }

  removeItem(key: string): void {
    this.bus.removeItem(key, this.tabId)
  }

  subscribe(key: string, listener: (key: string) => void): () => void {
    return this.bus.subscribe((changedKey, originTabId) => {
      if (changedKey === key && originTabId !== this.tabId) {
        listener(changedKey)
      }
    })
  }
}

let fileWriteCounter = 0

/**
 * 基于文件的键值存储：每个 key 映射为目录下一个 JSON 文件，
 * 写入采用“同目录临时文件 + rename”原子替换，断在写入中途也不会留下半截主文件。
 */
export class FileKvStorage implements KvStorage {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = dir
    mkdirSync(dir, { recursive: true })
  }

  private fileFor(key: string): string {
    const escaped = key.replace(
      /[^a-zA-Z0-9._-]/g,
      (char) => `_${char.charCodeAt(0).toString(16)}`,
    )
    return join(this.dir, `${escaped}.json`)
  }

  getItem(key: string): string | null {
    try {
      return readFileSync(this.fileFor(key), 'utf8')
    } catch {
      return null
    }
  }

  setItem(key: string, value: string): void {
    const target = this.fileFor(key)
    fileWriteCounter += 1
    const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${fileWriteCounter}`
    writeFileSync(temp, value, 'utf8')
    renameSync(temp, target)
  }

  removeItem(key: string): void {
    try {
      rmSync(this.fileFor(key), { force: true })
    } catch {
      // 删除失败不影响主流程；下次加载按缺失处理。
    }
  }
}

interface StorageEventLike {
  key: string | null
}

interface EventTargetLike {
  addEventListener(type: string, listener: (event: StorageEventLike) => void): void
  removeEventListener(type: string, listener: (event: StorageEventLike) => void): void
}

/** 浏览器 localStorage 适配：通过 storage 事件接收其他标签页的写入。 */
export class LocalStorageKvStorage implements KvStorage {
  private readonly store: Storage
  private readonly target: EventTargetLike

  constructor(store?: Storage, target?: EventTargetLike) {
    const globalScope = globalThis as {
      localStorage?: Storage
      addEventListener?: EventTargetLike['addEventListener']
      removeEventListener?: EventTargetLike['removeEventListener']
    }
    this.store = store ?? (globalScope.localStorage as Storage)
    this.target = target ?? (globalScope as unknown as EventTargetLike)
  }

  getItem(key: string): string | null {
    return this.store.getItem(key)
  }

  setItem(key: string, value: string): void {
    this.store.setItem(key, value)
  }

  removeItem(key: string): void {
    this.store.removeItem(key)
  }

  subscribe(key: string, listener: (key: string) => void): () => void {
    const handler = (event: StorageEventLike): void => {
      if (event.key === key) {
        listener(key)
      }
    }
    this.target.addEventListener('storage', handler)
    return () => {
      this.target.removeEventListener('storage', handler)
    }
  }
}
