import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Conversation,
  ConversationConflictError,
  ConversationRegistry,
  ConversationStore,
  FileKvStorage,
  LocalStorageKvStorage,
  MemoryKvStorage,
  buildContext,
  estimateTokens,
  migrateLegacy,
  pathFromSnapshot,
  conversationKey,
  type ConversationMessage,
  type PendingTurnRecord,
  type Responder,
} from '../src/conversation'
import * as ollamaPackage from '../src/index'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ollama-conversation-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 在内存存储上建一个带 n 轮完整问答的对话。 */
function seedConversation(
  id = 'seed',
  rounds = 4,
): {
  storage: MemoryKvStorage
  store: ConversationStore
  conversation: Conversation
  roundIds: string[]
} {
  const storage = new MemoryKvStorage()
  const store = new ConversationStore(storage, id)
  const conversation = new Conversation(store)
  const roundIds: string[] = []
  for (let index = 1; index <= rounds; index += 1) {
    const round = store.appendRound({
      user: `问题${index}`,
      assistant: `旧答案${index}`,
    })
    roundIds.push(round.id)
  }
  return { storage, store, conversation, roundIds }
}

const echoResponder: Responder = async (messages) =>
  `应答：${messages[messages.length - 1]?.content ?? ''}`

describe('对话保存 · 重答只开新支线，旧支线保留', () => {
  it('追加的问答形成线性路径并可按轮读取', () => {
    const { store } = seedConversation('linear', 3)
    const path = store.getActivePath()
    expect(path.map((round) => round.user.content)).toEqual(['问题1', '问题2', '问题3'])
    expect(path.map((round) => round.assistant.content)).toEqual([
      '旧答案1',
      '旧答案2',
      '旧答案3',
    ])
    expect(path[2].position).toBe(3)
    expect(path[2].parentId).toBe(path[1].id)
  })

  it('重答中间一轮：新支线从该问的前一轮分叉，旧支线四轮全部保留', async () => {
    const { store, conversation, roundIds } = seedConversation('fork-middle', 4)
    const mainBranchId = store.state.activeBranchId
    const target = store.getRound(roundIds[1]) as NonNullable<
      ReturnType<ConversationStore['getRound']>
    >
    const sharedPrefix = store.getRound(roundIds[0]) as NonNullable<
      ReturnType<ConversationStore['getRound']>
    >

    const fork = await conversation.reanswerAt(target.id, {
      userText: '改口后的问题2',
      answer: '新答案2',
    })

    // 活动路径变成“共享第一问 + 新第二问”，被替换位置之后的旧串不在活动路径上。
    expect(store.state.activeBranchId).toBe(fork.branchId)
    expect(store.state.activeHeadId).toBe(fork.id)
    expect(store.getActivePath().map((round) => round.user.content)).toEqual([
      '问题1',
      '改口后的问题2',
    ])
    expect(store.getActivePath()[1].assistant.content).toBe('新答案2')

    // 新轮与旧轮共享问题槽位，记录取代关系与岔口来源。
    expect(fork.slotId).toBe(target.slotId)
    expect(fork.replacesRoundId).toBe(target.id)
    expect(fork.parentId).toBe(sharedPrefix.id)
    expect(store.state.branches[fork.branchId].parentBranchId).toBe(mainBranchId)
    expect(store.state.branches[fork.branchId].forkFromRoundId).toBe(sharedPrefix.id)

    // 旧支线原样可读：四轮问答与后续内容都在。
    const oldBranch = store.listBranches().find((view) => view.branch.id === mainBranchId)
    expect(oldBranch).toBeTruthy()
    expect(oldBranch?.rounds.map((round) => round.user.content)).toEqual([
      '问题1',
      '问题2',
      '问题3',
      '问题4',
    ])
    expect(oldBranch?.rounds.map((round) => round.assistant.content)).toEqual([
      '旧答案1',
      '旧答案2',
      '旧答案3',
      '旧答案4',
    ])

    // 快照里同时存在 4 个旧轮 + 1 个新轮，没有任何删除。
    expect(Object.keys(store.state.rounds)).toHaveLength(5)
    expect(store.state.branches).toHaveProperty(fork.branchId)
  })

  it('在新支线上继续提问只延长新支线，不污染旧支线', async () => {
    const { store, conversation, roundIds } = seedConversation('fork-continue', 4)
    const mainBranchId = store.state.activeBranchId
    const targetId = roundIds[1]
    const fork = await conversation.reanswerAt(targetId, {
      userText: '新问题2',
      answer: '新答案2',
    })

    const next = store.appendRound({ user: '新支线第3问', assistant: '新支线第3答' })
    expect(next.branchId).toBe(fork.branchId)
    expect(next.parentId).toBe(fork.id)
    expect(store.getBranchPath(fork.branchId)).toHaveLength(3)

    const oldPath = store.getBranchPath(mainBranchId)
    expect(oldPath).toHaveLength(4)
    expect(oldPath[oldPath.length - 1].id).toBe(roundIds[3])
    expect(oldPath.map((round) => round.user.content)).not.toContain('新支线第3问')
  })

  it('重答第一问产生从根分出的支线，旧根支线仍完整', async () => {
    const { store, conversation, roundIds } = seedConversation('fork-first', 3)
    const mainBranchId = store.state.activeBranchId
    const fork = await conversation.reanswerAt(roundIds[0], {
      userText: '全新的第一问',
      answer: '全新的第一答',
    })
    expect(store.state.branches[fork.branchId].forkFromRoundId).toBeNull()
    expect(fork.parentId).toBeNull()
    expect(store.getActivePath()).toHaveLength(1)
    expect(store.getBranchPath(mainBranchId)).toHaveLength(3)
  })

  it('切回旧支线后可以从旧岔口继续，新支线保持不动', async () => {
    const { store, conversation, roundIds } = seedConversation('switch-back', 4)
    const mainBranchId = store.state.activeBranchId
    const fork = await conversation.reanswerAt(roundIds[1], {
      userText: '新第二问',
      answer: '新第二答',
    })
    store.appendRound({ user: '新支线追问', assistant: '新支线追问答' })

    store.switchBranch(mainBranchId)
    expect(store.state.activeBranchId).toBe(mainBranchId)
    const continued = store.appendRound({ user: '旧支线续问', assistant: '旧支线续答' })
    expect(continued.branchId).toBe(mainBranchId)

    const mainPath = store.getBranchPath(mainBranchId)
    expect(mainPath).toHaveLength(5)
    expect(mainPath[mainPath.length - 1].user.content).toBe('旧支线续问')

    const newPath = store.getBranchPath(fork.branchId)
    expect(newPath.map((round) => round.user.content)).toEqual([
      '问题1',
      '新第二问',
      '新支线追问',
    ])
  })

  it('带 responder 的重答只带共享前缀与新问题请求模型，定稿后分叉', async () => {
    const { store, conversation } = seedConversation('fork-responder', 3)
    const target = store.getActivePath()[1]
    const seenMessages: ConversationMessage[][] = []

    const round = await conversation.reanswerAt(target.id, {
      userText: '全新的第二问',
      responder: async (messages) => {
        seenMessages.push(messages)
        return '全新第二答'
      },
    })

    expect(round.assistant.content).toBe('全新第二答')
    expect(seenMessages[0].map((message) => message.content)).toEqual([
      '问题1',
      '旧答案1',
      '全新的第二问',
    ])
    expect(store.getActivePath().map((item) => item.id)).toEqual([
      store.getActivePath()[0]?.id,
      round.id,
    ])
  })

  it('过期 revision 的提交被乐观锁拒绝且不产生写入', () => {
    const storage = new MemoryKvStorage()
    const store = new ConversationStore(storage, 'conflict')
    store.appendRound({ user: 'q1', assistant: 'a1' })
    const staleRevision = store.revision
    store.appendRound({ user: 'q2', assistant: 'a2' })

    expect(() =>
      store.appendRound({ user: 'q3', assistant: 'a3', expectedRevision: staleRevision }),
    ).toThrow(ConversationConflictError)

    try {
      store.appendRound({ user: 'q3', assistant: 'a3', expectedRevision: staleRevision })
      throw new Error('应当抛出冲突')
    } catch (error) {
      expect(error).toBeInstanceOf(ConversationConflictError)
      expect((error as ConversationConflictError).currentRevision).toBe(store.revision)
    }
    expect(store.getActivePath()).toHaveLength(2)

    const committed = store.appendRound({
      user: 'q3',
      assistant: 'a3',
      expectedRevision: store.revision,
    })
    expect(committed.position).toBe(3)
  })
})

describe('对话保存 · 重开应用恢复轮次位置与岔口', () => {
  it('文件存储重启后恢复活动支线、当前轮与分叉来源，并可继续', async () => {
    const dir = tempDir()
    const registryOne = new ConversationRegistry(new FileKvStorage(dir))
    const conversation = registryOne.create({ id: 'conv-restart', title: '重启测试' })
    for (let index = 1; index <= 3; index += 1) {
      conversation.store.appendRound({ user: `问题${index}`, assistant: `旧答${index}` })
    }
    const secondRound = conversation.activePath[1]
    const fork = await conversation.reanswerAt(secondRound.id, {
      userText: '分叉问题2',
      answer: '分叉答案2',
    })
    conversation.store.appendRound({ user: '分叉后追问', assistant: '分叉后回答' })

    // 模拟应用重启：全新的注册表/存储实例重读同一目录。
    const registryTwo = new ConversationRegistry(new FileKvStorage(dir))
    const meta = registryTwo.list().find((item) => item.id === 'conv-restart')
    expect(meta).toBeTruthy()
    expect(meta?.activeBranchId).toBe(fork.branchId)
    expect(meta?.title).toBe('重启测试')

    const reopened = registryTwo.open('conv-restart')
    expect(reopened.state.activeBranchId).toBe(fork.branchId)
    expect(reopened.activePath.map((round) => round.user.content)).toEqual([
      '问题1',
      '分叉问题2',
      '分叉后追问',
    ])
    const restoredBranch = reopened.state.branches[fork.branchId]
    expect(restoredBranch.parentBranchId).toBe('branch-main')
    expect(restoredBranch.forkFromRoundId).toBe(reopened.activePath[0]?.id)

    const oldMain = reopened
      .listBranches()
      .find((view) => view.branch.id === 'branch-main')
    expect(oldMain?.rounds.map((round) => round.assistant.content)).toContain('旧答2')

    const next = await reopened.ask('重启后的新问题', echoResponder)
    expect(next.branchId).toBe(fork.branchId)
    expect(reopened.activePath).toHaveLength(4)
    expect(reopened.activePath[3]?.user.content).toBe('重启后的新问题')
  })

  it('注册表可以列出多个对话并各自打开', () => {
    const storage = new MemoryKvStorage()
    const registry = new ConversationRegistry(storage)
    const first = registry.create({ id: 'a', title: '对话A' })
    first.store.appendRound({ user: 'A问', assistant: 'A答' })
    const second = registry.create({ id: 'b', title: '对话B' })
    second.store.appendRound({ user: 'B问', assistant: 'B答' })

    const list = registry.list()
    expect(list.map((meta) => meta.id).sort()).toEqual(['a', 'b'])
    expect(registry.open('a').activePath[0]?.assistant.content).toBe('A答')
    expect(registry.open('b').activePath[0]?.assistant.content).toBe('B答')
    expect(() => registry.open('missing')).toThrow(/不存在/)
  })
})

describe('对话保存 · 两个标签页共享同一段对话', () => {
  it('左边改口分叉后，右边通过存储事件自动切到新支线，不再沿作废旧串继续', async () => {
    const [tabAStorage, tabBStorage] = MemoryKvStorage.createPair()
    const storeA = new ConversationStore(tabAStorage, 'c-tabs')
    const storeB = new ConversationStore(tabBStorage, 'c-tabs')
    const tabA = new Conversation(storeA)
    const tabB = new Conversation(storeB)

    for (let index = 1; index <= 4; index += 1) {
      storeA.appendRound({ user: `同段问题${index}`, assistant: `同段旧答${index}` })
    }
    // A 的每次写入都经总线通知 B，B 已追平四轮。
    expect(storeB.getActivePath()).toHaveLength(4)

    const changeSources: string[] = []
    storeB.on('change', ({ source }) => changeSources.push(source))
    const staleRevision = storeB.revision
    const target = storeA.getActivePath()[1]

    // 左边标签改口重答第二问 → 分叉并落盘。
    const fork = await tabA.reanswerAt(target.id, {
      userText: '左边改口的问题2',
      answer: '左边新答2',
    })

    // 右边标签收到跨标签变更并热同步。
    expect(changeSources).toContain('external')
    expect(storeB.state.activeBranchId).toBe(fork.branchId)
    expect(tabB.activePath.map((round) => round.user.content)).toEqual([
      '同段问题1',
      '左边改口的问题2',
    ])

    // 右边仍能看到被作废的旧支线完整链路。
    const oldBranch = tabB
      .listBranches()
      .find((view) => view.branch.id === target.branchId)
    expect(oldBranch?.rounds.map((round) => round.user.content)).toEqual([
      '同段问题1',
      '同段问题2',
      '同段问题3',
      '同段问题4',
    ])

    // 右边手里的旧 revision 写入被乐观锁拦下，且没有落任何轮次。
    expect(() =>
      storeB.appendRound({
        user: '陈旧标签写入',
        assistant: 'x',
        expectedRevision: staleRevision,
      }),
    ).toThrow(ConversationConflictError)
    expect(tabB.activePath).toHaveLength(2)

    // 右边同步后继续提问，必须落在左边分出的新支线上。
    const bRound = await tabB.ask('右边接着问', async () => '右边的回答')
    expect(bRound.branchId).toBe(fork.branchId)
    expect(bRound.parentId).toBe(fork.id)

    // A 也收到 B 的写入并追到新链尾。
    expect(storeA.state.activeHeadId).toBe(bRound.id)

    // 被作废的旧串没有被右边续写。
    const oldPathAfter = storeA.getBranchPath(target.branchId)
    expect(oldPathAfter).toHaveLength(4)
    expect(oldPathAfter.map((round) => round.user.content)).not.toContain('右边接着问')
  })

  it('LocalStorageKvStorage 只响应其他上下文派发的 storage 事件', () => {
    const backing = new Map<string, string>()
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => void backing.set(key, value),
      removeItem: (key: string) => void backing.delete(key),
    } as unknown as Storage
    const handlers = new Set<(event: { key: string | null }) => void>()
    const fakeTarget = {
      addEventListener: (
        _type: string,
        handler: (event: { key: string | null }) => void,
      ) => handlers.add(handler),
      removeEventListener: (
        _type: string,
        handler: (event: { key: string | null }) => void,
      ) => handlers.delete(handler),
    }

    const storage = new LocalStorageKvStorage(fakeStorage, fakeTarget)
    const observed: string[] = []
    const unsubscribe = storage.subscribe('ollama-js:conversation:x', (key) =>
      observed.push(key),
    )

    storage.setItem('ollama-js:conversation:x', '{}')
    expect(observed).toEqual([])

    for (const handler of [...handlers]) {
      handler({ key: 'ollama-js:conversation:x' })
    }
    expect(observed).toEqual(['ollama-js:conversation:x'])

    unsubscribe()
    for (const handler of [...handlers]) {
      handler({ key: 'ollama-js:conversation:x' })
    }
    expect(observed).toHaveLength(1)
  })
})

describe('对话保存 · 断流当作没发生', () => {
  it('流式回答中途断开：半成品不提交，重启后没有空回应空位，随后可正常续问', async () => {
    const dir = tempDir()
    const storage = new FileKvStorage(dir)
    const conversation = Conversation.create(storage, { id: 'c-broken-stream' })
    await conversation.ask('第一个问题', async () => '第一个完整答案')
    await conversation.ask('第二个问题', async () => '第二个完整答案')
    const revisionAfterSeed = conversation.revision
    const pendingKey = conversationKey('c-broken-stream') + ':pending'

    const brokenResponder: Responder = async function* () {
      yield '已经流出的半截内容'
      await Promise.resolve()
      throw new Error('connection reset by peer（请求断流）')
    }

    await expect(conversation.ask('断流的第三个问题', brokenResponder)).rejects.toThrow(
      /断流/,
    )

    expect(conversation.currentPending).toBeNull()
    expect(storage.getItem(pendingKey)).toBeNull()
    expect(conversation.revision).toBe(revisionAfterSeed)
    expect(conversation.activePath).toHaveLength(2)
    expect(
      conversation.activePath.every((round) => round.assistant.content.length > 0),
    ).toBe(true)
    expect(conversation.activePath.map((round) => round.user.content)).toEqual([
      '第一个问题',
      '第二个问题',
    ])

    // 重启：新存储实例重读目录。
    const reopened = Conversation.open(new FileKvStorage(dir), 'c-broken-stream')
    expect(reopened.activePath).toHaveLength(2)
    expect(reopened.activePath[1]?.assistant.content).toBe('第二个完整答案')
    expect(new FileKvStorage(dir).getItem(pendingKey)).toBeNull()

    const next = await reopened.ask('恢复后的问题', echoResponder)
    expect(next.position).toBe(3)
    expect(reopened.activePath).toHaveLength(3)
    expect(reopened.activePath[2]?.assistant.content).toContain('恢复后的问题')
  })

  it('AbortSignal 中止请求同样回滚 pending', async () => {
    const { conversation } = seedConversation('abort', 1)
    const controller = new AbortController()
    const responder: Responder = (_messages, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'))
        })
      })

    const pending = conversation.ask('会被中止的问题', {
      responder,
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(conversation.currentPending).toBeNull()
    expect(conversation.activePath).toHaveLength(1)
  })

  it('重启时回收崩溃残留的 pending 标记，快照不多出空位', () => {
    const dir = tempDir()
    const storage = new FileKvStorage(dir)
    const store = new ConversationStore(storage, 'c-crash-pending')
    store.appendRound({ user: '已完成的问题', assistant: '已完成的回答' })
    store.stagePending({ user: '请求发出后崩溃的问题', mode: 'append' })
    expect(
      storage.getItem(conversationKey('c-crash-pending') + ':pending'),
    ).not.toBeNull()

    // 新实例构造即执行 load + recoverPending。
    const restarted = new ConversationStore(new FileKvStorage(dir), 'c-crash-pending')
    expect(restarted.readPending()).toBeNull()
    expect(restarted.getActivePath()).toHaveLength(1)
    expect(
      restarted.getActivePath().some((round) => round.user.content.includes('崩溃')),
    ).toBe(false)

    // 回收事件与手动 recover 路径。
    restarted.stagePending({ user: '另一个残留' })
    const recovered: PendingTurnRecord[] = []
    restarted.on('pending-recovered', ({ pending }) => recovered.push(pending))
    const pending = restarted.recoverPending()
    expect(pending?.user.content).toBe('另一个残留')
    expect(recovered).toHaveLength(1)
    expect(restarted.readPending()).toBeNull()
  })

  it('流式增量会拼接成完整回答后一次性提交', async () => {
    const conversation = new Conversation(
      new ConversationStore(new MemoryKvStorage(), 'c-stream-ok'),
    )
    const round = await conversation.ask('流式问题', {
      responder: async function* () {
        yield '你好，'
        yield '我是'
        yield '助手'
      },
    })
    expect(round.assistant.content).toBe('你好，我是助手')
    expect(conversation.activePath).toHaveLength(1)
    expect(conversation.currentPending).toBeNull()
  })
})

describe('对话保存 · 早期整串写法可读取', () => {
  it('迁移旧版 messages 整串数组，升级为 v1 并可接续', () => {
    const legacy = JSON.stringify([
      { role: 'user', content: '旧问题1' },
      { role: 'assistant', content: '旧答案1' },
      { role: 'user', content: '旧问题2' },
      { role: 'assistant', content: '旧答案2' },
    ])
    const storage = new MemoryKvStorage()
    storage.setItem(conversationKey('legacy-messages'), legacy)

    const store = new ConversationStore(storage, 'legacy-messages')
    const path = store.getActivePath()
    expect(path.map((round) => round.user.content)).toEqual(['旧问题1', '旧问题2'])
    expect(path[1]?.assistant.content).toBe('旧答案2')
    expect(store.state.format).toBe('ollama-js.conversation')
    expect(storage.getItem(conversationKey('legacy-messages') + ':legacy-backup')).toBe(
      legacy,
    )

    const conversation = new Conversation(store)
    expect(conversation.toMessages().map((message) => message.content)).toContain(
      '旧答案2',
    )

    const next = store.appendRound({ user: '升级后的新问题', assistant: '新回答' })
    expect(next.position).toBe(3)
  })

  it('识别问答对数组的多种字段别名', () => {
    const snapshot = migrateLegacy([
      { question: 'Q1?', answer: 'A1!' },
      { q: 'Q2?', a: 'A2!' },
      { prompt: 'Q3?', response: 'R3' },
      { query: 'Q4?', reply: 'R4' },
    ]).snapshot
    const path = pathFromSnapshot(snapshot)
    expect(path).toHaveLength(4)
    expect(path[0]?.user.content).toBe('Q1?')
    expect(path[0]?.assistant.content).toBe('A1!')
    expect(path[2]?.assistant.content).toBe('R3')
    expect(path[3]?.user.content).toBe('Q4?')
  })

  it('解析带角色标记的整串文本（中英文标记）', () => {
    const text = [
      '用户：第一问？',
      '助手：第一答。',
      'User: second question',
      'Assistant: second answer',
    ].join('\n')
    const path = pathFromSnapshot(migrateLegacy(text).snapshot)
    expect(path).toHaveLength(2)
    expect(path[0]?.user.content).toBe('第一问？')
    expect(path[0]?.assistant.content).toBe('第一答。')
    expect(path[1]?.assistant.content).toBe('second answer')
  })

  it('解包包装对象并处理双重 JSON 编码', () => {
    const wrapped = JSON.stringify({
      messages: [
        { role: 'user', content: '包装内问题' },
        { role: 'assistant', content: '包装内回答' },
      ],
    })
    expect(pathFromSnapshot(migrateLegacy(wrapped).snapshot)[0]?.user.content).toBe(
      '包装内问题',
    )

    const doubleEncoded = JSON.stringify(
      JSON.stringify([
        { role: 'user', content: '双重编码问题' },
        { role: 'assistant', content: '双重编码回答' },
      ]),
    )
    const path = pathFromSnapshot(migrateLegacy(doubleEncoded).snapshot)
    expect(path[0]?.user.content).toBe('双重编码问题')
    expect(path[0]?.assistant.content).toBe('双重编码回答')
  })

  it('旧数据尾部未回应的半截问题被丢弃，不留空回答位', () => {
    const result = migrateLegacy([
      { role: 'user', content: '完整问题' },
      { role: 'assistant', content: '完整回答' },
      { role: 'user', content: '没有回应的半截问题' },
    ])
    expect(pathFromSnapshot(result.snapshot)).toHaveLength(1)
    expect(result.warnings.join(' ')).toMatch(/半截|未回应/)
  })

  it('迁移结果再次加载是 v1 且幂等不重复', () => {
    const storage = new MemoryKvStorage()
    const first = new ConversationStore(storage, 'idem-legacy')
    first.importLegacy([
      { role: 'user', content: '幂等问题' },
      { role: 'assistant', content: '幂等回答' },
    ])
    const revision = first.revision

    const second = new ConversationStore(storage, 'idem-legacy')
    expect(second.getActivePath()).toHaveLength(1)
    expect(second.revision).toBe(revision)
  })
})

describe('对话保存 · 长度触顶压缩最远轮且保护最近轮', () => {
  function longContents(index: number): { user: string; assistant: string } {
    const padding = '长'.repeat(100)
    return {
      user: `问${index}${padding}标${index}尾`,
      assistant: `答${index}${padding}记${index}尾`,
    }
  }

  function seedLongRounds(count: number): ConversationStore {
    const store = new ConversationStore(new MemoryKvStorage(), `compact-${count}`)
    for (let index = 1; index <= count; index += 1) {
      const contents = longContents(index)
      store.appendRound(contents)
    }
    return store
  }

  it('触顶时压缩最旧前缀，最近两轮原文保留，存储轮次一条不删', () => {
    const store = seedLongRounds(8)
    const pathBefore = store.getActivePath()

    const built = store.buildContext({
      maxTokens: 700,
      keepRecentRounds: 2,
      summarizer: () => '摘要内容',
    })
    expect(built.compacted).toBe(true)
    expect(built.fits).toBe(true)
    // 每轮约 208 token：压缩前 5 轮后，剩余第 6 轮 + 最近 2 轮进入上限。
    expect(built.coveredRoundIds).toHaveLength(5)
    expect(built.coveredRoundIds[0]).toBe(pathBefore[0]?.id)
    expect(built.keptRoundIds).toHaveLength(3)

    const flat = built.messages.map((message) => message.content).join('\n')
    expect(flat).toContain('摘要内容')
    expect(flat).toContain('标6尾')
    expect(flat).toContain('标7尾')
    expect(flat).toContain('标8尾')
    expect(flat).not.toContain('标1尾')
    expect(flat).not.toContain('记1尾')

    // 持久化压缩记录后，toMessages 套用摘要。
    const record = store.compact({
      maxTokens: 700,
      keepRecentRounds: 2,
      summarizer: () => '摘要内容',
    })
    expect(record).not.toBeNull()
    expect(store.state.compactions).toHaveLength(1)
    const context = new Conversation(store).toMessages()
    const storedFlat = context.map((message) => message.content).join('\n')
    expect(storedFlat).toContain('摘要内容')
    expect(storedFlat).toContain('标8尾')
    expect(storedFlat).not.toContain('标1尾')

    // 权威存储里 8 轮完整保留，分支路径不受压缩影响。
    expect(store.getActivePath()).toHaveLength(8)
    expect(Object.keys(store.state.rounds)).toHaveLength(8)
  })

  it('ask 组装模型上下文时自动压缩，最近轮标记仍带给模型', async () => {
    const store = seedLongRounds(8)
    const conversation = new Conversation(store)
    let received: ConversationMessage[] | null = null

    await conversation.ask('第九问', {
      maxTokens: 700,
      keepRecentRounds: 2,
      summarizer: () => '摘要内容',
      responder: async (messages) => {
        received = messages
        return '第九答'
      },
    })

    const sent = (received ?? []).map((message) => message.content).join('\n')
    expect(sent).toContain('摘要内容')
    expect(sent).toContain('标8尾')
    expect(sent).not.toContain('标1尾')
    expect(sent).toContain('第九问')
  })

  it('未触顶时返回全量消息', () => {
    const store = new ConversationStore(new MemoryKvStorage(), 'compact-full')
    store.appendRound({ user: '短问', assistant: '短答' })
    const built = buildContext(store.state, { maxTokens: 100000 })
    expect(built.compacted).toBe(false)
    expect(built.summary).toBeNull()
    expect(built.messages).toHaveLength(2)
  })

  it('上限极小也绝不丢弃最近轮（只标记超限）', () => {
    const store = seedLongRounds(6)
    const built = store.buildContext({ maxTokens: 20, keepRecentRounds: 2 })
    const flat = built.messages.map((message) => message.content).join('')
    expect(built.compacted).toBe(true)
    expect(flat).toContain('标6尾')
    expect(flat).toContain('记6尾')
  })

  it('token 估计对中文按字、对拉丁按约 4 字符/token', () => {
    expect(estimateTokens('一二三四')).toBe(4)
    expect(estimateTokens('aaaa')).toBe(1)
    expect(estimateTokens('abcdefgh')).toBe(2)
  })
})

describe('对话保存 · 包入口导出', () => {
  it('从 ollama-js 主入口以 conversation 命名空间导出全部能力', () => {
    expect(ollamaPackage.conversation.ConversationStore).toBeTypeOf('function')
    expect(ollamaPackage.conversation.Conversation).toBeTypeOf('function')
    expect(ollamaPackage.conversation.ConversationRegistry).toBeTypeOf('function')
    expect(ollamaPackage.conversation.MemoryKvStorage).toBeTypeOf('function')
    expect(ollamaPackage.conversation.FileKvStorage).toBeTypeOf('function')
    expect(ollamaPackage.conversation.migrateLegacy).toBeTypeOf('function')
    expect(ollamaPackage.conversation.buildContext).toBeTypeOf('function')
  })
})
