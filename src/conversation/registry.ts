/**
 * ConversationRegistry：一个存储里管理多个对话的索引与打开入口。
 * 应用重开后用 list() 看到所有对话及其活动支线/轮次位置，open(id) 完整恢复。
 */

import { Conversation, type Responder } from './conversation.js'
import type { KvStorage } from './storage.js'
import { ConversationStore } from './store.js'
import {
  CONVERSATION_INDEX_KEY,
  conversationKey,
  type ConversationMeta,
  type ConversationSnapshot,
} from './types.js'
import { isRecord, uid } from './util.js'

export interface RegistryOptions {
  indexKey?: string
  responder?: Responder
}

export function metaFromSnapshot(snapshot: ConversationSnapshot): ConversationMeta {
  return {
    id: snapshot.id,
    title: snapshot.title || '未命名对话',
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    revision: snapshot.revision,
    activeBranchId: snapshot.activeBranchId,
    activeHeadId: snapshot.activeHeadId,
    roundCount: Object.keys(snapshot.rounds).length,
  }
}

export class ConversationRegistry {
  private readonly storage: KvStorage
  private readonly indexKey: string
  private readonly responder?: Responder
  private index: Record<string, ConversationMeta> = {}

  constructor(storage: KvStorage, options: RegistryOptions = {}) {
    this.storage = storage
    this.indexKey = options.indexKey ?? CONVERSATION_INDEX_KEY
    this.responder = options.responder
    this.loadIndex()
  }

  private loadIndex(): void {
    const raw = this.storage.getItem(this.indexKey)
    if (!raw) {
      this.index = {}
      return
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      this.index = isRecord(parsed) ? (parsed as Record<string, ConversationMeta>) : {}
    } catch {
      this.index = {}
    }
  }

  private saveIndex(): void {
    this.storage.setItem(this.indexKey, JSON.stringify(this.index))
  }

  /** 新建对话并登记索引；每次快照变化都回写索引元数据。 */
  create(input: { id?: string; title?: string } = {}): Conversation {
    const id = input.id ?? uid('conv')
    const store = new ConversationStore(this.storage, id)
    store.state.title = input.title ?? `对话 ${Object.keys(this.index).length + 1}`
    store.persist()

    const conversation = new Conversation(store, { responder: this.responder })
    this.index[id] = metaFromSnapshot(store.state)
    this.saveIndex()

    store.on('change', ({ snapshot }) => {
      this.index[id] = metaFromSnapshot(snapshot)
      this.saveIndex()
    })
    return conversation
  }

  /** 打开已有对话；存储中不存在时抛错。 */
  open(id: string): Conversation {
    if (this.storage.getItem(conversationKey(id)) === null) {
      throw new Error(`对话不存在：${id}`)
    }
    const store = new ConversationStore(this.storage, id)
    const conversation = new Conversation(store, { responder: this.responder })
    store.on('change', ({ snapshot }) => {
      this.index[id] = metaFromSnapshot(snapshot)
      this.saveIndex()
    })
    return conversation
  }

  /** 按最近更新排序的对话列表。 */
  list(): ConversationMeta[] {
    return Object.values(this.index).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 删除对话快照、pending 残留与索引条目。 */
  remove(id: string): void {
    const store = new ConversationStore(this.storage, id)
    store.deleteConversation()
    delete this.index[id]
    this.saveIndex()
  }
}
