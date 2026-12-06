/** 快照工厂、归一化与分支路径遍历等纯树操作。 */

import {
  CONVERSATION_FORMAT,
  CONVERSATION_VERSION,
  type BranchRecord,
  type ConversationMessage,
  type ConversationSnapshot,
  type RoundRecord,
} from './types.js'
import { isRecord, textFromContent } from './util.js'

export const MAIN_BRANCH_ID = 'branch-main'

export function createEmptySnapshot(
  id: string,
  now: number,
  title = '',
): ConversationSnapshot {
  const mainBranch: BranchRecord = {
    id: MAIN_BRANCH_ID,
    name: '主线',
    createdAt: now,
    parentBranchId: null,
    forkFromRoundId: null,
    rootRoundId: null,
    headRoundId: null,
  }
  return {
    format: CONVERSATION_FORMAT,
    version: CONVERSATION_VERSION,
    id,
    title,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    activeBranchId: MAIN_BRANCH_ID,
    activeHeadId: null,
    branches: { [MAIN_BRANCH_ID]: mainBranch },
    rounds: {},
    compactions: [],
  }
}

/** 把字符串或消息对象归一化为带角色的消息。 */
export function normalizeMessage(
  input: ConversationMessage | string | undefined | null,
  fallbackRole: ConversationMessage['role'],
): ConversationMessage {
  if (typeof input === 'string') {
    return { role: fallbackRole, content: input }
  }
  if (isRecord(input)) {
    const role = typeof input.role === 'string' ? input.role : fallbackRole
    return { role, content: textFromContent(input.content) }
  }
  return { role: fallbackRole, content: '' }
}

/** 沿 parentId 从支线链尾走到根，返回 root→head 的完整路径（含共享前缀）。 */
export function pathFromSnapshot(
  snapshot: ConversationSnapshot,
  branchId?: string | null,
): RoundRecord[] {
  const targetBranchId = branchId ?? snapshot.activeBranchId
  const branch = snapshot.branches[targetBranchId]
  if (!branch) {
    return []
  }
  const chain: RoundRecord[] = []
  const visited = new Set<string>()
  let current: RoundRecord | undefined = branch.headRoundId
    ? snapshot.rounds[branch.headRoundId]
    : undefined
  while (current) {
    if (visited.has(current.id)) {
      break
    }
    visited.add(current.id)
    chain.unshift(current)
    current = current.parentId ? snapshot.rounds[current.parentId] : undefined
  }
  return chain
}

export function messagesFromPath(path: RoundRecord[]): ConversationMessage[] {
  const messages: ConversationMessage[] = []
  for (const round of path) {
    messages.push({ role: 'user', content: round.user.content })
    messages.push({ role: 'assistant', content: round.assistant.content })
  }
  return messages
}

export function isV1Snapshot(value: unknown): value is ConversationSnapshot {
  return (
    isRecord(value) &&
    value.format === CONVERSATION_FORMAT &&
    value.version === CONVERSATION_VERSION &&
    isRecord(value.rounds) &&
    isRecord(value.branches)
  )
}

/**
 * 防御性归一化：补齐字段、丢弃结构损坏的轮次/支线、把活动指针修到有效位置。
 * 用于读取本模块写出的快照以及形状接近的外部快照。
 */
export function normalizeSnapshot(
  input: ConversationSnapshot,
  fallbackId?: string,
): ConversationSnapshot {
  const now = Date.now()
  const rounds: Record<string, RoundRecord> = {}
  for (const [id, rawRound] of Object.entries(input.rounds ?? {})) {
    if (!isRecord(rawRound)) {
      continue
    }
    const user = normalizeMessage(rawRound.user as ConversationMessage, 'user')
    const assistant = normalizeMessage(
      rawRound.assistant as ConversationMessage,
      'assistant',
    )
    if (!user.content && !assistant.content) {
      continue
    }
    rounds[id] = {
      id: typeof rawRound.id === 'string' ? rawRound.id : id,
      slotId: typeof rawRound.slotId === 'string' ? rawRound.slotId : `slot-${id}`,
      branchId:
        typeof rawRound.branchId === 'string' ? rawRound.branchId : MAIN_BRANCH_ID,
      parentId: typeof rawRound.parentId === 'string' ? rawRound.parentId : null,
      position: typeof rawRound.position === 'number' ? rawRound.position : 1,
      user,
      assistant,
      createdAt: typeof rawRound.createdAt === 'number' ? rawRound.createdAt : now,
      committedAt: typeof rawRound.committedAt === 'number' ? rawRound.committedAt : now,
      replacesRoundId:
        typeof rawRound.replacesRoundId === 'string' ? rawRound.replacesRoundId : null,
    }
  }

  const branches: Record<string, BranchRecord> = {}
  for (const [id, rawBranch] of Object.entries(input.branches ?? {})) {
    if (!isRecord(rawBranch)) {
      continue
    }
    branches[id] = {
      id: typeof rawBranch.id === 'string' ? rawBranch.id : id,
      name: typeof rawBranch.name === 'string' ? rawBranch.name : id,
      createdAt: typeof rawBranch.createdAt === 'number' ? rawBranch.createdAt : now,
      parentBranchId:
        typeof rawBranch.parentBranchId === 'string' ? rawBranch.parentBranchId : null,
      forkFromRoundId:
        typeof rawBranch.forkFromRoundId === 'string' ? rawBranch.forkFromRoundId : null,
      rootRoundId:
        typeof rawBranch.rootRoundId === 'string' && rounds[rawBranch.rootRoundId]
          ? rawBranch.rootRoundId
          : null,
      headRoundId:
        typeof rawBranch.headRoundId === 'string' && rounds[rawBranch.headRoundId]
          ? rawBranch.headRoundId
          : null,
    }
  }

  if (!branches[MAIN_BRANCH_ID]) {
    branches[MAIN_BRANCH_ID] = {
      id: MAIN_BRANCH_ID,
      name: '主线',
      createdAt: now,
      parentBranchId: null,
      forkFromRoundId: null,
      rootRoundId: null,
      headRoundId: null,
    }
  }

  const activeBranchId =
    typeof input.activeBranchId === 'string' && branches[input.activeBranchId]
      ? input.activeBranchId
      : MAIN_BRANCH_ID
  let activeHeadId =
    typeof input.activeHeadId === 'string' && rounds[input.activeHeadId]
      ? input.activeHeadId
      : branches[activeBranchId].headRoundId

  // 活动支线若没有记录链尾，尝试用该支线最后一个轮次补上。
  if (!activeHeadId) {
    const branchRounds = Object.values(rounds).filter(
      (round) => round.branchId === activeBranchId,
    )
    const tip = branchRounds.sort((a, b) => b.committedAt - a.committedAt)[0]
    if (tip) {
      activeHeadId = tip.id
      branches[activeBranchId].headRoundId = tip.id
      branches[activeBranchId].rootRoundId =
        branches[activeBranchId].rootRoundId ?? tip.id
    }
  }

  return {
    format: CONVERSATION_FORMAT,
    version: CONVERSATION_VERSION,
    id:
      typeof input.id === 'string' && input.id ? input.id : fallbackId ?? 'conversation',
    title: typeof input.title === 'string' ? input.title : '',
    createdAt: typeof input.createdAt === 'number' ? input.createdAt : now,
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : now,
    revision:
      typeof input.revision === 'number' && input.revision >= 1 ? input.revision : 1,
    activeBranchId,
    activeHeadId,
    branches,
    rounds,
    compactions: Array.isArray(input.compactions) ? input.compactions : [],
  }
}
