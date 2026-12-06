/**
 * 上下文长度治理：
 * 存储里的轮次永远完整保留（分支/翻旧账不受影响）；这里只决定“发给模型的上下文”。
 * 触顶时从活动路径最远的若干轮开始压缩成摘要，最近 keepRecentRounds 轮始终原文保留。
 */

import { messagesFromPath, pathFromSnapshot } from './tree.js'
import type { ConversationMessage, ConversationSnapshot, RoundRecord } from './types.js'
import { clipText } from './util.js'

export interface BuildContextOptions {
  /** 目标 token 上限（粗略估计）；不提供则返回全量消息。 */
  maxTokens?: number
  /** 最近多少轮（一问一答算一轮）强制保留原文，默认 4 轮。 */
  keepRecentRounds?: number
  /** 可选系统提示，始终放在最前面。 */
  systemPrompt?: string
  /** 自定义摘要器（通常接模型调用）；缺省使用确定性抽取式摘要。 */
  summarizer?: (rounds: RoundRecord[]) => string
  /** 指定支线，默认活动支线。 */
  branchId?: string
}

export interface BuiltContext {
  messages: ConversationMessage[]
  summary: string | null
  /** 被压缩覆盖的轮次 id（活动路径的最旧前缀）。 */
  coveredRoundIds: string[]
  /** 仍以原文进入上下文的轮次 id。 */
  keptRoundIds: string[]
  estimatedTokens: number
  compacted: boolean
  /** 压缩后是否仍在上限内；最近轮受保护，超限时返回 false 但不丢最近轮。 */
  fits: boolean
}

const CJK_RANGE = /[一-鿿㐀-䶿豈-﫿]/

/** 粗略 token 估计：中日韩字符约 1 token/字，其余非空白字符约 4 个/token。 */
export function estimateTokens(text: string): number {
  let cjk = 0
  let otherNonSpace = 0
  for (const char of text) {
    if (CJK_RANGE.test(char)) {
      cjk += 1
    } else if (!/\s/.test(char)) {
      otherNonSpace += 1
    }
  }
  return cjk + Math.ceil(otherNonSpace / 4)
}

export function estimateMessagesTokens(messages: ConversationMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content), 0)
}

/** 无模型可用时的确定性摘要：每轮保留首尾片段，保证摘要体量可控。 */
export function summarizeRounds(
  rounds: RoundRecord[],
  options: { maxCharsPerRound?: number; maxTotalChars?: number } = {},
): string {
  const maxCharsPerRound = options.maxCharsPerRound ?? 90
  const lines = rounds.map((round, index) => {
    const question = clipText(
      round.user.content.replace(/\s+/g, ' ').trim(),
      maxCharsPerRound,
    )
    const answer = clipText(
      round.assistant.content.replace(/\s+/g, ' ').trim(),
      maxCharsPerRound,
    )
    return `${index + 1}. 问：${question}｜答：${answer}`
  })
  let summary = `以下是较早 ${rounds.length} 轮对话的摘要：\n${lines.join('\n')}`
  if (options.maxTotalChars && summary.length > options.maxTotalChars) {
    summary = clipText(summary, options.maxTotalChars)
  }
  return summary
}

function pathTokens(path: RoundRecord[]): number {
  return estimateMessagesTokens(messagesFromPath(path))
}

function toMessagesWithSummary(
  systemPrompt: string | undefined,
  summary: string,
  rest: RoundRecord[],
  recent: RoundRecord[],
): ConversationMessage[] {
  const messages: ConversationMessage[] = []
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt })
  }
  messages.push({ role: 'system', content: summary })
  messages.push(...messagesFromPath(rest))
  messages.push(...messagesFromPath(recent))
  return messages
}

/**
 * 计算活动路径的模型上下文：未触顶则全量；触顶后从最旧轮开始逐批压缩，
 * 直到估算体量进入上限。最近 keepRecentRounds 轮永远原文保留。
 */
export function buildContext(
  snapshot: ConversationSnapshot,
  options: BuildContextOptions = {},
): BuiltContext {
  const path = pathFromSnapshot(snapshot, options.branchId)
  const keepRecent = Math.max(0, options.keepRecentRounds ?? 4)
  const recentCount = Math.min(keepRecent, path.length)
  const recent = path.slice(path.length - recentCount)
  const oldest = path.slice(0, path.length - recentCount)

  const systemMessages: ConversationMessage[] = options.systemPrompt
    ? [{ role: 'system', content: options.systemPrompt }]
    : []
  const systemTokens = estimateMessagesTokens(systemMessages)
  const fullTokens = systemTokens + pathTokens(path)

  if (!options.maxTokens || fullTokens <= options.maxTokens) {
    const messages = [...systemMessages, ...messagesFromPath(path)]
    return {
      messages,
      summary: null,
      coveredRoundIds: [],
      keptRoundIds: path.map((round) => round.id),
      estimatedTokens: estimateMessagesTokens(messages),
      compacted: false,
      fits: true,
    }
  }

  const recentTokens = pathTokens(recent)
  const budgetForCompressedAndRest = Math.max(
    0,
    options.maxTokens - systemTokens - recentTokens,
  )

  // 从最小的最旧前缀开始尝试，找到第一个能让总上下文进入上限的压缩范围。
  for (let count = 1; count <= oldest.length; count += 1) {
    const covered = oldest.slice(0, count)
    const rest = oldest.slice(count)
    const restTokens = pathTokens(rest)
    const summaryBudgetTokens = Math.max(64, budgetForCompressedAndRest - restTokens)
    const summary = options.summarizer
      ? options.summarizer(covered)
      : summarizeRounds(covered, {
          maxTotalChars: Math.max(120, Math.floor(summaryBudgetTokens * 3)),
        })
    const messages = toMessagesWithSummary(options.systemPrompt, summary, rest, recent)
    const estimatedTokens = estimateMessagesTokens(messages)
    const result: BuiltContext = {
      messages,
      summary,
      coveredRoundIds: covered.map((round) => round.id),
      keptRoundIds: [...rest, ...recent].map((round) => round.id),
      estimatedTokens,
      compacted: true,
      fits: estimatedTokens <= options.maxTokens,
    }
    if (result.fits) {
      return result
    }
  }

  // 即使把全部旧轮压缩仍超上限（通常是最近轮本身过大）：最近轮仍原样保留。
  const covered = oldest
  const summary = options.summarizer
    ? options.summarizer(covered)
    : summarizeRounds(covered)
  const messages = toMessagesWithSummary(options.systemPrompt, summary, [], recent)
  return {
    messages,
    summary,
    coveredRoundIds: covered.map((round) => round.id),
    keptRoundIds: recent.map((round) => round.id),
    estimatedTokens: estimateMessagesTokens(messages),
    compacted: true,
    fits: estimateMessagesTokens(messages) <= (options.maxTokens ?? Infinity),
  }
}

/** 把已持久化的压缩记录套到当前路径上：最新一条覆盖前缀的摘要生效。 */
export function applyStoredCompaction(
  snapshot: ConversationSnapshot,
  options: BuildContextOptions = {},
): ConversationMessage[] {
  const path = pathFromSnapshot(snapshot, options.branchId)
  const pathIds = path.map((round) => round.id)
  const applicable = [...snapshot.compactions].reverse().find((record) => {
    if (options.branchId && record.branchId !== options.branchId) {
      return false
    }
    if (record.branchId !== snapshot.activeBranchId && !options.branchId) {
      return false
    }
    const prefixLength = record.coveredRoundIds.length
    return (
      prefixLength > 0 &&
      record.coveredRoundIds.every((id, index) => pathIds[index] === id)
    )
  })

  const messages: ConversationMessage[] = []
  if (options.systemPrompt) {
    messages.push({ role: 'system', content: options.systemPrompt })
  }
  if (!applicable) {
    messages.push(...messagesFromPath(path))
    return messages
  }
  const covered = new Set(applicable.coveredRoundIds)
  messages.push({ role: 'system', content: applicable.summary })
  messages.push(...messagesFromPath(path.filter((round) => !covered.has(round.id))))
  return messages
}
