/**
 * ConversationStore：单个对话的权威状态与持久化。
 *
 * - 所有已完成回合都在快照的 rounds/branches 树中，重答只新增分叉节点，不删旧支线；
 * - 每次提交 revision +1 并原子写盘；跨标签通过 KvStorage.subscribe 收到外部写入后重载；
 * - 写入方可以带 expectedRevision 做乐观并发检查，过期提交抛 ConversationConflictError；
 * - 断流中的回合只写独立 pending key，加载时回收，快照里永远没有空回答空位。
 */

import { buildContext, type BuildContextOptions } from './compact.js'
import { migrateLegacy, type MigrationResult } from './legacy.js'
import type { KvStorage } from './storage.js'
import {
  ConversationError,
  ConversationConflictError,
  ConversationNotFoundError,
  PendingTurnError,
  type BranchRecord,
  type BranchView,
  type CompactionRecord,
  type ConversationMessage,
  type ConversationSnapshot,
  type PendingTurnRecord,
  type RoundRecord,
} from './types.js'
import { createEmptySnapshot, normalizeMessage, pathFromSnapshot } from './tree.js'
import { Emitter, isRecord, uid } from './util.js'

export type ChangeSource = 'init' | 'load' | 'local' | 'external' | 'migrate'

export interface StoreEventMap {
  change: { source: ChangeSource; snapshot: ConversationSnapshot }
  'pending-recovered': { pending: PendingTurnRecord }
  conflict: ConversationConflictError
  error: Error
}

export interface StoreOptions {
  now?: () => number
}

export interface AppendRoundInput {
  user: ConversationMessage | string
  assistant: ConversationMessage | string
  branchId?: string
  /** 乐观锁：仅当当前 revision 等于该值时提交。 */
  expectedRevision?: number
  slotId?: string
}

export interface ReanswerInput {
  user?: ConversationMessage | string
  assistant: ConversationMessage | string
  name?: string
  expectedRevision?: number
}

export interface PendingInput {
  user: ConversationMessage | string
  mode?: 'append' | 'reanswer'
  targetRoundId?: string
}

export interface ForkReanswerResult {
  branch: BranchRecord
  round: RoundRecord
  previousRound: RoundRecord
  oldBranch: BranchRecord
}

export class ConversationStore {
  readonly storage: KvStorage
  readonly id: string
  readonly key: string
  readonly pendingKey: string
  readonly legacyBackupKey: string

  private readonly now: () => number
  private readonly emitter = new Emitter<StoreEventMap>()
  private stateValue: ConversationSnapshot
  private readonly unsubscribeStorage?: () => void

  constructor(storage: KvStorage, id: string, options: StoreOptions = {}) {
    this.storage = storage
    this.id = id
    this.now = options.now ?? (() => Date.now())
    this.key = `ollama-js:conversation:${id}`
    this.pendingKey = `${this.key}:pending`
    this.legacyBackupKey = `${this.key}:legacy-backup`
    this.stateValue = createEmptySnapshot(id, this.now())

    if (typeof storage.subscribe === 'function') {
      this.unsubscribeStorage = storage.subscribe(this.key, () => {
        try {
          this.reload()
        } catch (error) {
          this.emitter.emit(
            'error',
            error instanceof Error ? error : new Error(String(error)),
          )
        }
      })
    }

    this.load()
  }

  get state(): ConversationSnapshot {
    return this.stateValue
  }

  get revision(): number {
    return this.stateValue.revision
  }

  on<K extends keyof StoreEventMap>(
    event: K,
    listener: (payload: StoreEventMap[K]) => void,
  ): () => void {
    return this.emitter.on(event, listener)
  }

  /** 订阅快照变化（本地提交与其他标签的外部同步都会触发）。 */
  subscribe(listener: (snapshot: ConversationSnapshot) => void): () => void {
    return this.emitter.on('change', ({ snapshot }) => listener(snapshot))
  }

  destroy(): void {
    this.unsubscribeStorage?.()
  }

  // ---- 加载与同步 -------------------------------------------------------

  /** 首次加载：读取快照、迁移旧格式、回收崩溃残留的 pending。 */
  load(): ConversationSnapshot {
    const raw = this.storage.getItem(this.key)
    if (raw === null) {
      this.stateValue = createEmptySnapshot(this.id, this.now())
      this.emitter.emit('change', { source: 'init', snapshot: this.stateValue })
      return this.stateValue
    }

    this.stateValue = this.parseStored(raw)
    this.recoverPending()
    this.emitter.emit('change', { source: 'load', snapshot: this.stateValue })
    return this.stateValue
  }

  /** 从存储重新读取（跨标签事件或手动同步），不触碰 pending 暂存。 */
  reload(): ConversationSnapshot {
    const raw = this.storage.getItem(this.key)
    if (raw === null) {
      return this.stateValue
    }
    this.stateValue = this.parseStored(raw)
    this.emitter.emit('change', { source: 'external', snapshot: this.stateValue })
    return this.stateValue
  }

  /** reload 的语义化别名。 */
  sync(): ConversationSnapshot {
    return this.reload()
  }

  private parseStored(raw: string): ConversationSnapshot {
    // migrateLegacy 同时认识 v1 快照、旧版 JSON 形状与纯文本转写。
    const result = migrateLegacy(raw, { id: this.id, now: this.now })
    if (result.sourceShape === 'v1-snapshot') {
      return result.snapshot
    }

    this.stateValue = result.snapshot
    try {
      this.storage.setItem(this.legacyBackupKey, raw)
    } catch {
      // 备份失败不阻塞升级。
    }
    this.persist()
    this.emitter.emit('change', { source: 'migrate', snapshot: this.stateValue })
    return result.snapshot
  }

  /** 直接导入一份旧格式内容（对象/数组/字符串均可），迁移后覆盖当前快照。 */
  importLegacy(raw: unknown): MigrationResult {
    const result = migrateLegacy(raw, { id: this.id, now: this.now })
    this.stateValue = result.snapshot
    this.storage.setItem(
      this.legacyBackupKey,
      typeof raw === 'string' ? raw : JSON.stringify(raw),
    )
    this.persist()
    this.emitter.emit('change', { source: 'migrate', snapshot: this.stateValue })
    return result
  }

  persist(): void {
    this.storage.setItem(this.key, JSON.stringify(this.stateValue))
  }

  deleteConversation(): void {
    this.storage.removeItem(this.key)
    this.storage.removeItem(this.pendingKey)
    this.storage.removeItem(this.legacyBackupKey)
  }

  // ---- 查询 -------------------------------------------------------------

  getRound(roundId: string): RoundRecord | undefined {
    return this.stateValue.rounds[roundId]
  }

  getActivePath(): RoundRecord[] {
    return pathFromSnapshot(this.stateValue, this.stateValue.activeBranchId)
  }

  getBranchPath(branchId?: string): RoundRecord[] {
    return pathFromSnapshot(this.stateValue, branchId ?? this.stateValue.activeBranchId)
  }

  listBranches(): BranchView[] {
    return Object.values(this.stateValue.branches).map((branch) => {
      const rounds = pathFromSnapshot(this.stateValue, branch.id)
      const head = branch.headRoundId
        ? this.stateValue.rounds[branch.headRoundId] ?? null
        : null
      return {
        branch,
        rounds,
        head,
        roundCount: rounds.length,
        active: branch.id === this.stateValue.activeBranchId,
      }
    })
  }

  buildContext(options: BuildContextOptions = {}): ReturnType<typeof buildContext> {
    return buildContext(this.stateValue, options)
  }

  // ---- 变更 -------------------------------------------------------------

  private checkExpectedRevision(expectedRevision?: number): void {
    if (
      typeof expectedRevision === 'number' &&
      expectedRevision !== this.stateValue.revision
    ) {
      const conflict = new ConversationConflictError(
        expectedRevision,
        this.stateValue.revision,
      )
      this.emitter.emit('conflict', conflict)
      throw conflict
    }
  }

  private commit(): void {
    this.stateValue.updatedAt = this.now()
    this.stateValue.revision += 1
    this.persist()
    this.emitter.emit('change', { source: 'local', snapshot: this.stateValue })
  }

  /** 在指定支线（默认活动支线）链尾追加一轮完整问答。 */
  appendRound(input: AppendRoundInput): RoundRecord {
    this.checkExpectedRevision(input.expectedRevision)
    const snapshot = this.stateValue
    const branchId = input.branchId ?? snapshot.activeBranchId
    const branch = snapshot.branches[branchId]
    if (!branch) {
      throw new ConversationNotFoundError(branchId)
    }

    const now = this.now()
    const parentId = branch.headRoundId
    const parent = parentId ? snapshot.rounds[parentId] : undefined
    const round: RoundRecord = {
      id: uid('rnd'),
      slotId: input.slotId ?? uid('slot'),
      branchId,
      parentId: parent ? parent.id : null,
      position: parent ? parent.position + 1 : 1,
      user: normalizeMessage(input.user, 'user'),
      assistant: normalizeMessage(input.assistant, 'assistant'),
      createdAt: now,
      committedAt: now,
      replacesRoundId: null,
    }

    snapshot.rounds[round.id] = round
    if (!branch.rootRoundId) {
      branch.rootRoundId = round.id
    }
    branch.headRoundId = round.id
    if (branchId === snapshot.activeBranchId) {
      snapshot.activeHeadId = round.id
    }

    this.commit()
    return round
  }

  /**
   * 改口重答：在 targetRound 所在槽位长出一条新支线。
   * 旧支线及其后续轮次原封不动；活动指针切到新支线的新轮。
   */
  forkReanswer(roundId: string, input: ReanswerInput): ForkReanswerResult {
    this.checkExpectedRevision(input.expectedRevision)
    const snapshot = this.stateValue
    const previousRound = snapshot.rounds[roundId]
    if (!previousRound) {
      throw new ConversationNotFoundError(roundId)
    }
    const oldBranch = snapshot.branches[previousRound.branchId]
    if (!oldBranch) {
      throw new ConversationNotFoundError(previousRound.branchId)
    }

    const now = this.now()
    const branchNumber = Object.keys(snapshot.branches).length + 1
    const newBranchId = uid('branch')
    const newBranch: BranchRecord = {
      id: newBranchId,
      name: input.name ?? `分叉支线 ${branchNumber}`,
      createdAt: now,
      parentBranchId: oldBranch.id,
      forkFromRoundId: previousRound.parentId,
      rootRoundId: null,
      headRoundId: null,
    }

    const newRound: RoundRecord = {
      id: uid('rnd'),
      slotId: previousRound.slotId,
      branchId: newBranchId,
      parentId: previousRound.parentId,
      position: previousRound.position,
      user: normalizeMessage(input.user ?? previousRound.user, 'user'),
      assistant: normalizeMessage(input.assistant, 'assistant'),
      createdAt: now,
      committedAt: now,
      replacesRoundId: previousRound.id,
    }
    newBranch.rootRoundId = newRound.id
    newBranch.headRoundId = newRound.id

    snapshot.branches[newBranchId] = newBranch
    snapshot.rounds[newRound.id] = newRound
    snapshot.activeBranchId = newBranchId
    snapshot.activeHeadId = newRound.id

    this.commit()
    return { branch: newBranch, round: newRound, previousRound, oldBranch }
  }

  /** 同问重答的便捷封装（问题文本不变，只换答案）。 */
  reanswer(
    roundId: string,
    assistant: ConversationMessage | string,
    options: {
      user?: ConversationMessage | string
      expectedRevision?: number
      name?: string
    } = {},
  ): ForkReanswerResult {
    return this.forkReanswer(roundId, {
      assistant,
      user: options.user,
      expectedRevision: options.expectedRevision,
      name: options.name,
    })
  }

  /** 切换活动支线（重开/换标签后沿选中的原支线继续），并持久化选择。 */
  switchBranch(branchId: string, headRoundId?: string): BranchRecord {
    const branch = this.stateValue.branches[branchId]
    if (!branch) {
      throw new ConversationNotFoundError(branchId)
    }
    const headId = headRoundId ?? branch.headRoundId
    if (headId) {
      const head = this.stateValue.rounds[headId]
      if (!head || head.branchId !== branchId) {
        throw new ConversationError(`支线 ${branchId} 上不存在轮次 ${headId}`)
      }
      branch.headRoundId = headId
    }
    this.stateValue.activeBranchId = branchId
    this.stateValue.activeHeadId = branch.headRoundId
    this.commit()
    return branch
  }

  /** 按长度策略压缩活动路径，把摘要记录持久化（轮次全文不删）。 */
  compact(options: BuildContextOptions = {}): CompactionRecord | null {
    const built = buildContext(this.stateValue, options)
    if (!built.compacted || !built.summary) {
      return null
    }
    const record: CompactionRecord = {
      id: uid('cmp'),
      createdAt: this.now(),
      branchId: this.stateValue.activeBranchId,
      headRoundId: this.stateValue.activeHeadId,
      coveredRoundIds: built.coveredRoundIds,
      summary: built.summary,
    }
    this.stateValue.compactions.push(record)
    this.commit()
    return record
  }

  // ---- 断流安全的 pending 暂存 ------------------------------------------

  /** 在请求发出前登记 pending（写独立 key）；进程崩溃后由 load 回收。 */
  stagePending(input: PendingInput): PendingTurnRecord {
    const snapshot = this.stateValue
    const user = normalizeMessage(input.user, 'user')
    const mode = input.mode ?? 'append'

    let branchId = snapshot.activeBranchId
    let parentId = snapshot.activeHeadId
    let position = this.getActivePath().length + 1
    let targetRoundId: string | null = null

    if (mode === 'reanswer') {
      const target = input.targetRoundId
        ? snapshot.rounds[input.targetRoundId]
        : undefined
      if (!target) {
        throw new PendingTurnError('重答 pending 缺少有效的目标轮次')
      }
      targetRoundId = target.id
      branchId = target.branchId
      parentId = target.parentId
      position = target.position
    }

    const record: PendingTurnRecord = {
      kind: 'pending-turn',
      version: 1,
      conversationId: this.id,
      id: uid('pend'),
      slotId: uid('slot'),
      branchId,
      parentId,
      position,
      mode,
      targetRoundId,
      user,
      startedAt: this.now(),
      revisionBase: snapshot.revision,
    }
    this.storage.setItem(this.pendingKey, JSON.stringify(record))
    return record
  }

  readPending(): PendingTurnRecord | null {
    const raw = this.storage.getItem(this.pendingKey)
    if (raw === null) {
      return null
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed) && parsed.kind === 'pending-turn') {
        return parsed as unknown as PendingTurnRecord
      }
    } catch {
      // 损坏的 pending 视为残留，直接清理。
    }
    this.clearPending()
    return null
  }

  clearPending(): void {
    this.storage.removeItem(this.pendingKey)
  }

  /** 重启恢复：把上一次断流残留的 pending 当没发生过，清掉暂存。 */
  recoverPending(): PendingTurnRecord | null {
    const pending = this.readPending()
    if (!pending) {
      return null
    }
    this.clearPending()
    this.emitter.emit('pending-recovered', { pending })
    return pending
  }
}
