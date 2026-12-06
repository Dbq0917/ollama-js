/**
 * 早期版本只落“一整串问答”，形状可能是：
 * - 角色消息数组（Ollama chat 的 messages）；
 * - 问答对数组（{question, answer} 及各种别名字段）；
 * - 一段带“用户:/助手:”标记的纯文本；
 * - 以上形状被包在 {messages|history|turns|...} 里，或被 JSON 字符串双重编码。
 *
 * 迁移结果统一成 v1 分支快照（单条主线），尾部没有回应的半截问题按
 * “断在半路当作没发生”丢弃，绝不产出空回答空位。
 */

import {
  MAIN_BRANCH_ID,
  createEmptySnapshot,
  isV1Snapshot,
  normalizeSnapshot,
} from './tree.js'
import type { ConversationSnapshot, RoundRecord } from './types.js'
import { isRecord, textFromContent } from './util.js'

export interface MigrateOptions {
  id?: string
  now?: () => number
}

export interface MigrationResult {
  snapshot: ConversationSnapshot
  warnings: string[]
  /** 识别出的旧形状，便于诊断与测试。 */
  sourceShape: string
}

interface QaPair {
  user: string
  assistant: string
}

const USER_ROLES = new Set([
  'user',
  'human',
  '使用者',
  '用户',
  '我',
  '问',
  'q',
  'prompt',
  'client',
])
const ASSISTANT_ROLES = new Set([
  'assistant',
  'ai',
  'bot',
  'model',
  'agent',
  '助手',
  '助理',
  '模型',
  '答',
  'a',
  'server',
])

const USER_FIELDS = [
  'question',
  'q',
  'query',
  'prompt',
  'user',
  'input',
  'ask',
  'request',
  'from',
  'issue',
]
const ASSISTANT_FIELDS = [
  'answer',
  'a',
  'response',
  'reply',
  'assistant',
  'output',
  'completion',
  'result',
  'to',
  'solution',
]
const CONTAINER_FIELDS = [
  'messages',
  'history',
  'turns',
  'conversation',
  'conversations',
  'items',
  'entries',
  'records',
  'data',
  'qa',
  'pairs',
  'rounds',
  'chat',
  'transcript',
  'dialog',
  'dialogue',
]

function firstStringField(record: Record<string, unknown>, fields: string[]): string {
  for (const field of fields) {
    const value = record[field]
    if (typeof value === 'string' && value.trim()) {
      return value
    }
    if (isRecord(value)) {
      const text = textFromContent(value.content ?? value.text ?? value.message)
      if (text.trim()) {
        return text
      }
    }
    if (Array.isArray(value)) {
      const text = textFromContent(value)
      if (text.trim()) {
        return text
      }
    }
  }
  return ''
}

function roleKind(role: unknown): 'user' | 'assistant' | null {
  if (typeof role !== 'string') {
    return null
  }
  const normalized = role.trim().toLowerCase()
  if (USER_ROLES.has(normalized) || USER_ROLES.has(role.trim())) {
    return 'user'
  }
  if (ASSISTANT_ROLES.has(normalized) || ASSISTANT_ROLES.has(role.trim())) {
    return 'assistant'
  }
  return null
}

/** 解析带角色标记的整串文本，返回有序的 user/assistant 文本段。 */
export function parseTranscript(text: string): QaPair[] {
  const marker =
    /^\s*(用户|使用者|我|user|human|prompt|问|q|助手|助理|模型|assistant|ai|bot|model|答|a)\s*[:：]\s?(.*)$/i
  const segments: Array<{ kind: 'user' | 'assistant'; text: string }> = []
  let current: { kind: 'user' | 'assistant'; lines: string[] } | null = null

  for (const line of text.split(/\r?\n/)) {
    const match = line.match(marker)
    if (match) {
      if (current) {
        segments.push({ kind: current.kind, text: current.lines.join('\n').trim() })
      }
      const kind = roleKind(match[1])
      current = { kind: kind ?? 'user', lines: [match[2] ?? ''] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) {
    segments.push({ kind: current.kind, text: current.lines.join('\n').trim() })
  }

  const pairs: QaPair[] = []
  let pendingUser: string | null = null
  for (const segment of segments) {
    if (!segment.text) {
      continue
    }
    if (segment.kind === 'user') {
      if (pendingUser !== null) {
        // 连续两个用户段：前一个没有回答，按断流丢弃。
        pendingUser = segment.text
        continue
      }
      pendingUser = segment.text
    } else if (pendingUser !== null) {
      pairs.push({ user: pendingUser, assistant: segment.text })
      pendingUser = null
    }
  }
  return pairs
}

function pairsFromMessages(messages: unknown[], warnings: string[]): QaPair[] {
  const pairs: QaPair[] = []
  let pendingUser: string | null = null
  for (const rawMessage of messages) {
    if (!isRecord(rawMessage)) {
      continue
    }
    const kind = roleKind(rawMessage.role)
    const content = textFromContent(
      rawMessage.content ?? rawMessage.text ?? rawMessage.message,
    )
    if (kind === 'user') {
      if (pendingUser !== null) {
        warnings.push('发现连续的用户消息，前一条未获回答，已按未完成回合丢弃')
      }
      pendingUser = content
    } else if (kind === 'assistant') {
      if (pendingUser !== null) {
        if (content.trim()) {
          pairs.push({ user: pendingUser, assistant: content })
        } else {
          warnings.push('发现空回答占位，已按断流空位丢弃')
        }
        pendingUser = null
      } else if (content.trim()) {
        warnings.push('发现没有对应提问的助手消息，已跳过')
      }
    }
    // system/tool 等角色不参与问答配对。
  }
  if (pendingUser !== null) {
    warnings.push('尾部存在没有回应的半截问题，已按“断在半路”丢弃')
  }
  return pairs
}

function pairsFromPairItems(items: unknown[], warnings: string[]): QaPair[] {
  const pairs: QaPair[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const parsed = parseTranscript(item)
      pairs.push(...parsed)
      continue
    }
    if (!isRecord(item)) {
      continue
    }
    const user = firstStringField(item, USER_FIELDS)
    const assistant = firstStringField(item, ASSISTANT_FIELDS)
    if (user.trim() && assistant.trim()) {
      pairs.push({ user, assistant })
    } else {
      warnings.push('存在无法识别完整问答的旧条目，已跳过')
    }
  }
  return pairs
}

function looksLikeMessageArray(value: unknown[]): boolean {
  return value.some(
    (item) => isRecord(item) && (typeof item.role === 'string' || 'content' in item),
  )
}

/** 从任意旧形状中提取有序问答对。 */
function extractPairs(
  value: unknown,
  warnings: string[],
  depth = 0,
): { pairs: QaPair[]; shape: string } {
  if (depth > 6) {
    return { pairs: [], shape: 'too-deep' }
  }

  if (typeof value === 'string') {
    const parsed = parseTranscript(value)
    return { pairs: parsed, shape: parsed.length ? 'transcript-text' : 'plain-text' }
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { pairs: [], shape: 'empty-array' }
    }
    if (looksLikeMessageArray(value)) {
      return { pairs: pairsFromMessages(value, warnings), shape: 'message-array' }
    }
    return { pairs: pairsFromPairItems(value, warnings), shape: 'qa-pair-array' }
  }

  if (isRecord(value)) {
    // 已经是 v1 快照形状（可能缺 format 标记）。
    if (
      Array.isArray(value.rounds) ||
      isRecord(value.rounds) ||
      Array.isArray(value.branches)
    ) {
      return { pairs: [], shape: 'snapshot-like' }
    }
    for (const field of CONTAINER_FIELDS) {
      if (field in value) {
        const inner = value[field]
        if (inner !== undefined && inner !== null) {
          const result = extractPairs(inner, warnings, depth + 1)
          if (result.pairs.length > 0 || result.shape !== 'plain-text') {
            return { pairs: result.pairs, shape: `${field}:${result.shape}` }
          }
        }
      }
    }
    // 单个问答对对象。
    const user = firstStringField(value, USER_FIELDS)
    const assistant = firstStringField(value, ASSISTANT_FIELDS)
    if (user && assistant) {
      return { pairs: [{ user, assistant }], shape: 'single-qa-object' }
    }
    // 只有一段正文/转写文本。
    for (const field of ['text', 'transcript', 'content', 'body', 'raw', 'prompt']) {
      const text = value[field]
      if (typeof text === 'string' && text.trim()) {
        const parsed = parseTranscript(text)
        if (parsed.length > 0) {
          return { pairs: parsed, shape: `${field}-transcript` }
        }
      }
    }
  }

  return { pairs: [], shape: 'unrecognized' }
}

function buildMigratedSnapshot(
  id: string,
  now: number,
  pairs: QaPair[],
): ConversationSnapshot {
  const snapshot = createEmptySnapshot(id, now, '迁移的旧对话')
  const rounds: Record<string, RoundRecord> = {}
  let previousId: string | null = null

  pairs.forEach((pair, index) => {
    const roundId = `round-migrated-${index + 1}`
    const round: RoundRecord = {
      id: roundId,
      slotId: `slot-migrated-${index + 1}`,
      branchId: MAIN_BRANCH_ID,
      parentId: previousId,
      position: index + 1,
      user: { role: 'user', content: pair.user },
      assistant: { role: 'assistant', content: pair.assistant },
      createdAt: now + index,
      committedAt: now + index,
      replacesRoundId: null,
    }
    rounds[roundId] = round
    previousId = roundId
  })

  const firstId = pairs.length > 0 ? 'round-migrated-1' : null
  const lastId = pairs.length > 0 ? `round-migrated-${pairs.length}` : null
  snapshot.rounds = rounds
  snapshot.branches[MAIN_BRANCH_ID] = {
    ...snapshot.branches[MAIN_BRANCH_ID],
    name: '主线（旧版迁移）',
    rootRoundId: firstId,
    headRoundId: lastId,
  }
  snapshot.activeHeadId = lastId
  snapshot.updatedAt = now + pairs.length
  return snapshot
}

/**
 * 把任意旧版持久化内容迁移成 v1 快照。
 * 入参可以是已解析的对象/数组，也可以是原始 JSON 字符串或纯文本。
 */
export function migrateLegacy(
  raw: unknown,
  options: MigrateOptions = {},
): MigrationResult {
  const warnings: string[] = []
  const now = options.now ? options.now() : Date.now()
  const id = options.id ?? 'migrated-conversation'

  let value: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    let parsed: unknown
    let parseOk = false
    try {
      parsed = JSON.parse(trimmed)
      parseOk = true
    } catch {
      parseOk = false
    }
    if (parseOk) {
      if (typeof parsed === 'string') {
        // 双重 JSON 编码：解一层后仍是字符串，递归处理。
        return migrateLegacy(parsed, options)
      }
      value = parsed
    } else {
      value = parseTranscript(trimmed)
      return {
        snapshot: buildMigratedSnapshot(id, now, value as QaPair[]),
        warnings,
        sourceShape: 'transcript-string',
      }
    }
  }

  if (isV1Snapshot(value)) {
    return {
      snapshot: normalizeSnapshot(value, id),
      warnings,
      sourceShape: 'v1-snapshot',
    }
  }

  // 双重 JSON 编码：解析后仍是字符串。
  if (typeof value === 'string') {
    return migrateLegacy(value, options)
  }

  const extracted = extractPairs(value, warnings)
  if (extracted.shape === 'snapshot-like' && isRecord(value)) {
    const normalized = normalizeSnapshot(value as unknown as ConversationSnapshot, id)
    return { snapshot: normalized, warnings, sourceShape: 'snapshot-like' }
  }

  if (extracted.pairs.length === 0) {
    warnings.push('未能从旧数据中识别出任何完整问答，已迁移为空对话')
  }

  return {
    snapshot: buildMigratedSnapshot(id, now, extracted.pairs),
    warnings,
    sourceShape: extracted.shape,
  }
}

/** 迁移并直接返回快照（最常用入口）。 */
export function migrateLegacyConversation(
  raw: unknown,
  options?: MigrateOptions,
): ConversationSnapshot {
  return migrateLegacy(raw, options).snapshot
}
