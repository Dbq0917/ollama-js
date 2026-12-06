/**
 * Conversation：面向应用的对话门面，把 ConversationStore 的分支能力
 * 与“请求模型 → 流式累积 → 定稿提交 / 断流回滚”的回合流程串起来。
 *
 * 关键保证：
 * - 只有完整拿到回答的回合才会提交进快照；流式中途报错/中止一律丢弃 pending，
 *   存储里不会出现没有回应的空位；
 * - 重答走 store.forkReanswer，旧支线保留，活动指针切到新支线；
 * - 跨标签的外部同步由 store 的存储订阅驱动，本门面只暴露 sync/事件。
 */

import {
  applyStoredCompaction,
  buildContext,
  type BuildContextOptions,
  type BuiltContext,
} from './compact.js'
import { ConversationStore, type StoreEventMap } from './store.js'
import type {
  ConversationMessage,
  ConversationSnapshot,
  PendingTurnRecord,
  RoundRecord,
} from './types.js'
import { ConversationError, PendingTurnError } from './types.js'

export type StreamChunk =
  | string
  | { content?: string; delta?: string; message?: { content?: string } }

/** 模型应答器：返回完整文本，或返回可异步迭代的增量流。 */
export type Responder = (
  messages: ConversationMessage[],
  signal?: AbortSignal,
) => Promise<string | AsyncIterable<StreamChunk>>

export interface AskOptions extends BuildContextOptions {
  responder?: Responder
  signal?: AbortSignal
  /** 提交时的乐观锁版本（通常不传，门面以同步后的最新状态提交）。 */
  expectedRevision?: number
}

export interface ReanswerOptions extends AskOptions {
  /** 改口后的新问题文本；不传则沿用原问题。 */
  userText?: string
  /** 直接给定答案时走同步提交（测试/本地重放用）。 */
  answer?: string
  name?: string
}

/** 进行中的回合：内存里累积增量，同时在存储中有可恢复/可清理的 pending 标记。 */
export class PendingTurn {
  readonly record: PendingTurnRecord
  private accumulated = ''

  constructor(record: PendingTurnRecord) {
    this.record = record
  }

  get text(): string {
    return this.accumulated
  }

  appendDelta(chunk: string): void {
    if (chunk) {
      this.accumulated += chunk
    }
  }
}

function chunkToText(chunk: StreamChunk): string {
  if (typeof chunk === 'string') {
    return chunk
  }
  return chunk.content ?? chunk.delta ?? chunk.message?.content ?? ''
}

async function collectAnswer(
  result: string | AsyncIterable<StreamChunk>,
  onDelta: (text: string) => void,
): Promise<string> {
  if (typeof result === 'string') {
    return result
  }
  let full = ''
  for await (const chunk of result) {
    const text = chunkToText(chunk)
    if (text) {
      full += text
      onDelta(text)
    }
  }
  return full
}

export class Conversation {
  readonly store: ConversationStore
  private readonly defaultResponder?: Responder
  private pending: PendingTurn | null = null

  constructor(store: ConversationStore, options: { responder?: Responder } = {}) {
    this.store = store
    this.defaultResponder = options.responder
  }

  get id(): string {
    return this.store.id
  }

  get state(): ConversationSnapshot {
    return this.store.state
  }

  get revision(): number {
    return this.store.revision
  }

  get activePath(): RoundRecord[] {
    return this.store.getActivePath()
  }

  get currentPending(): PendingTurn | null {
    return this.pending
  }

  on<K extends keyof StoreEventMap>(
    event: K,
    listener: (payload: StoreEventMap[K]) => void,
  ): () => void {
    return this.store.on(event, listener)
  }

  listBranches() {
    return this.store.listBranches()
  }

  getBranchPath(branchId?: string): RoundRecord[] {
    return this.store.getBranchPath(branchId)
  }

  /** 从存储重新同步（双标签/多实例手动对齐）。 */
  sync(): ConversationSnapshot {
    return this.store.sync()
  }

  compact(options?: BuildContextOptions) {
    return this.store.compact(options)
  }

  buildContext(options?: BuildContextOptions): BuiltContext {
    return this.store.buildContext(options)
  }

  /**
   * 组装发给模型的消息：
   * 有长度策略时实时压缩最旧轮；否则套用已持久化的压缩摘要；都没有时返回全量。
   */
  toMessages(options: BuildContextOptions = {}): ConversationMessage[] {
    if (options.maxTokens) {
      return buildContext(this.store.state, options).messages
    }
    return applyStoredCompaction(this.store.state, options)
  }

  switchBranch(branchId: string, headRoundId?: string) {
    return this.store.switchBranch(branchId, headRoundId)
  }

  // ---- 回合生命周期 -----------------------------------------------------

  /** 开始一个新提问回合：登记 pending（断流可回收），返回可累积增量的句柄。 */
  beginTurn(user: ConversationMessage | string): PendingTurn {
    if (this.pending) {
      throw new PendingTurnError('已有进行中的回合，请先 finishTurn 或 failTurn')
    }
    const record = this.store.stagePending({ user, mode: 'append' })
    this.pending = new PendingTurn(record)
    return this.pending
  }

  /** 向当前 pending 回合追加流式增量。 */
  appendDelta(chunk: string): void {
    if (!this.pending) {
      throw new PendingTurnError('没有进行中的回合')
    }
    this.pending.appendDelta(chunk)
  }

  /** 定稿：把累积/给定的回答作为完整一轮提交，清除 pending。 */
  finishTurn(assistantText?: string): RoundRecord {
    const pending = this.pending
    if (!pending) {
      throw new PendingTurnError('没有进行中的回合')
    }
    const answer = assistantText ?? pending.text
    const record = pending.record
    let round: RoundRecord
    if (record.mode === 'reanswer' && record.targetRoundId) {
      const result = this.store.forkReanswer(record.targetRoundId, {
        user: record.user,
        assistant: answer,
      })
      round = result.round
    } else {
      round = this.store.appendRound({ user: record.user, assistant: answer })
    }
    this.store.clearPending()
    this.pending = null
    return round
  }

  /** 断流/报错/中止：半成品一律丢弃，存储回到上一个完整回合。 */
  failTurn(): void {
    this.store.clearPending()
    this.pending = null
  }

  /** abort 的语义化别名。 */
  abortTurn(): void {
    this.failTurn()
  }

  /**
   * 完整的一轮问答：组装上下文 → 调用 responder（字符串或流）→ 成功提交；
   * responder 抛错（含流中途断开、AbortError）时回滚 pending 并把错误继续抛出。
   */
  async ask(
    userText: string | ConversationMessage,
    options: AskOptions | Responder = {},
  ): Promise<RoundRecord> {
    const opts: AskOptions =
      typeof options === 'function' ? { responder: options } : options
    const responder = opts.responder ?? this.defaultResponder
    if (!responder) {
      throw new ConversationError('Conversation.ask 需要提供 responder（模型调用函数）')
    }

    const userMessage: ConversationMessage =
      typeof userText === 'string' ? { role: 'user', content: userText } : userText
    const pending = this.beginTurn(userMessage)

    try {
      const contextMessages = this.toMessages({
        maxTokens: opts.maxTokens,
        keepRecentRounds: opts.keepRecentRounds,
        systemPrompt: opts.systemPrompt,
        summarizer: opts.summarizer,
      })
      contextMessages.push({ role: 'user', content: userMessage.content })

      const result = await responder(contextMessages, opts.signal)
      if (opts.signal?.aborted) {
        throw new ConversationError('请求已中止')
      }
      const answer = await collectAnswer(result, (delta) => pending.appendDelta(delta))
      if (opts.signal?.aborted) {
        throw new ConversationError('请求已中止')
      }
      return this.finishTurn(answer)
    } catch (error) {
      this.failTurn()
      throw error
    }
  }

  /**
   * 对已有轮次“改口重答”：
   * - 给 answer 时同步分叉提交；
   * - 给 responder 时先登记 reanswer pending，用“该问之前的共享上下文 + 新问题”
   *   请求模型，回答定稿后在同一槽位长出新支线；中途断流则旧状态不变。
   */
  async reanswerAt(roundId: string, options: ReanswerOptions = {}): Promise<RoundRecord> {
    const target = this.store.getRound(roundId)
    if (!target) {
      throw new ConversationError(`要重答的轮次不存在：${roundId}`)
    }
    const newUserText = options.userText ?? target.user.content

    if (options.answer !== undefined) {
      const result = this.store.forkReanswer(roundId, {
        user: newUserText,
        assistant: options.answer,
        name: options.name,
        expectedRevision: options.expectedRevision,
      })
      return result.round
    }

    const responder = options.responder ?? this.defaultResponder
    if (!responder) {
      throw new ConversationError('reanswerAt 需要提供 answer 或 responder')
    }

    const record = this.store.stagePending({
      user: { role: 'user', content: newUserText },
      mode: 'reanswer',
      targetRoundId: roundId,
    })
    this.pending = new PendingTurn(record)

    try {
      // 目标之前的路径就是重答这一问时应带给模型的共享上下文。
      const fullPath = this.store.getBranchPath(target.branchId)
      const targetIndex = fullPath.findIndex((round) => round.id === target.id)
      const prefixMessages =
        targetIndex >= 0
          ? fullPath.slice(0, targetIndex).flatMap((round) => [
              { role: 'user' as const, content: round.user.content },
              { role: 'assistant' as const, content: round.assistant.content },
            ])
          : []
      const messages: ConversationMessage[] = [
        ...prefixMessages,
        { role: 'user', content: newUserText },
      ]

      const result = await responder(messages, options.signal)
      if (options.signal?.aborted) {
        throw new ConversationError('请求已中止')
      }
      const answer = await collectAnswer(result, (delta) =>
        this.pending?.appendDelta(delta),
      )
      if (options.signal?.aborted) {
        throw new ConversationError('请求已中止')
      }
      return this.finishTurn(answer)
    } catch (error) {
      this.failTurn()
      throw error
    }
  }

  /** 同问重答的便捷方法。 */
  async reanswer(
    roundId: string,
    options: Omit<ReanswerOptions, 'userText'> = {},
  ): Promise<RoundRecord> {
    return this.reanswerAt(roundId, options)
  }

  // ---- 工厂 -------------------------------------------------------------

  /** 在存储上新建一个对话（立即落盘初始快照）。 */
  static create(
    storage: ConversationStore['storage'],
    options: { id?: string; title?: string; responder?: Responder } = {},
  ): Conversation {
    const id =
      options.id ??
      `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const store = new ConversationStore(storage, id)
    store.state.title = options.title ?? ''
    store.persist()
    return new Conversation(store, { responder: options.responder })
  }

  /** 打开已存在的对话（触发迁移与 pending 回收）。 */
  static open(
    storage: ConversationStore['storage'],
    id: string,
    options: { responder?: Responder } = {},
  ): Conversation {
    const store = new ConversationStore(storage, id)
    return new Conversation(store, { responder: options.responder })
  }
}
