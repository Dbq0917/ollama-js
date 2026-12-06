/**
 * 多轮对话持久化层的领域模型。
 *
 * 核心思路：一轮问答（Round）是不可变的树节点；“改口重答”不是覆盖旧节点，
 * 而是在同一个问题槽位（slot）上长出一条新支线（Branch），旧支线原样保留。
 */

export const CONVERSATION_FORMAT = 'ollama-js.conversation' as const
export const CONVERSATION_VERSION = 1 as const

export const CONVERSATION_KEY_PREFIX = 'ollama-js:conversation:'
export const CONVERSATION_INDEX_KEY = 'ollama-js:conversation-index'

export function conversationKey(id: string): string {
  return `${CONVERSATION_KEY_PREFIX}${id}`
}

/** 发给模型 / 展示用的单条消息，与 ollama-js 的 Message 形状兼容。 */
export interface ConversationMessage {
  role: 'user' | 'assistant' | 'system' | string
  content: string
}

/**
 * 一轮完整问答。只有“回答已定稿”的回合才会进入快照；
 * 断流中的半成品只存在于 pending 暂存区，加载时回收。
 */
export interface RoundRecord {
  id: string
  /** 问题槽位：同一问的所有改写/重答备选共享同一个 slotId。 */
  slotId: string
  /** 该轮所属支线；共享前缀上的轮次可能属于父支线。 */
  branchId: string
  /** 路径上的前一轮（最后一个共享轮）；首问为 null。 */
  parentId: string | null
  /** 在该支线链路中的 1 基位置，重答备选沿用被替换轮的位置。 */
  position: number
  user: ConversationMessage
  assistant: ConversationMessage
  createdAt: number
  committedAt: number
  /** 重答产生时，指向同一槽位上被取代的旧轮。 */
  replacesRoundId?: string | null
}

/** 一条支线（从某个岔口分出的一条问答链）。 */
export interface BranchRecord {
  id: string
  name: string
  createdAt: number
  /** 父支线 id；主线为 null。 */
  parentBranchId: string | null
  /** 岔口处最后一个共享轮；从第一问就分叉时为 null。 */
  forkFromRoundId: string | null
  /** 该支线第一个分叉轮（不含共享前缀）。 */
  rootRoundId: string | null
  /** 该支线当前链尾轮。 */
  headRoundId: string | null
}

/** 一次远端压缩的结果：旧轮全文仍保留在 rounds 中，压缩只作用于模型上下文。 */
export interface CompactionRecord {
  id: string
  createdAt: number
  branchId: string
  headRoundId: string | null
  /** 被摘要覆盖的最早若干轮（活动路径的一个前缀）。 */
  coveredRoundIds: string[]
  summary: string
}

/** 落盘的对话权威状态（v1）。 */
export interface ConversationSnapshot {
  format: typeof CONVERSATION_FORMAT
  version: typeof CONVERSATION_VERSION
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 单调递增的版本号，用于跨标签乐观并发控制。 */
  revision: number
  activeBranchId: string
  activeHeadId: string | null
  branches: Record<string, BranchRecord>
  rounds: Record<string, RoundRecord>
  compactions: CompactionRecord[]
}

/** 断流/进行中回合的持久化暂存记录（独立 key，不属于快照）。 */
export interface PendingTurnRecord {
  kind: 'pending-turn'
  version: 1
  conversationId: string
  id: string
  slotId: string
  branchId: string
  parentId: string | null
  position: number
  mode: 'append' | 'reanswer'
  targetRoundId: string | null
  user: ConversationMessage
  startedAt: number
  revisionBase: number
}

export interface ConversationMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  revision: number
  activeBranchId: string
  activeHeadId: string | null
  roundCount: number
}

export interface BranchView {
  branch: BranchRecord
  /** 从根到该支线链尾的完整路径（含共享前缀）。 */
  rounds: RoundRecord[]
  head: RoundRecord | null
  roundCount: number
  active: boolean
}

export class ConversationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'ConversationError'
    if (options?.cause !== undefined) {
      Object.assign(this, { cause: options.cause })
    }
  }
}

export class ConversationNotFoundError extends ConversationError {
  constructor(conversationId: string) {
    super(`对话不存在：${conversationId}`)
    this.name = 'ConversationNotFoundError'
  }
}

/** 过期标签/调用方基于旧 revision 提交时抛出。 */
export class ConversationConflictError extends ConversationError {
  readonly expectedRevision: number
  readonly currentRevision: number

  constructor(expectedRevision: number, currentRevision: number) {
    super(
      `对话版本冲突：期望 revision=${expectedRevision}，当前 revision=${currentRevision}，请先同步最新状态`,
    )
    this.name = 'ConversationConflictError'
    this.expectedRevision = expectedRevision
    this.currentRevision = currentRevision
  }
}

export class PendingTurnError extends ConversationError {
  constructor(message: string) {
    super(message)
    this.name = 'PendingTurnError'
  }
}
