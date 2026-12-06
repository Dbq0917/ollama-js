# conversation — 可分支、可续接、可恢复的多轮对话保存层

针对“改口重答覆盖旧支线、重启/换标签丢位置、双标签互相作废、断流留空位、
旧版整串读不出、上下文越拖越慢”六类问题的存储层。纯 TypeScript、无运行时依赖，
Node 与浏览器均可使用；测试见 `test/conversation.test.ts`（27 个用例）。

## 需求与实现对照

| 原始问题 | 本层做法 | 测试 |
| --- | --- | --- |
| 改口重答把旧支线覆盖掉，误删轮次找不回 | 一轮问答是不可变树节点；重答在同一问题槽位（`slotId`）长出新 `Branch`，新轮 `replacesRoundId` 指向旧轮，旧支线与后续轮原样保留；活动指针切到新支线 | `重答中间一轮…旧支线四轮全部保留`、`在新支线上继续提问…不污染旧支线`、`切回旧支线后…从旧岔口继续` |
| 应用重开后丢了第几轮、从哪个岔口分出 | 快照持久化 `branches`（含 `parentBranchId`、`forkFromRoundId`）与 `activeBranchId/activeHeadId`；`FileKvStorage` 原子写盘，新实例重读即恢复；`ConversationRegistry.list/open` 恢复多对话列表 | `文件存储重启后恢复活动支线、当前轮与分叉来源`、`注册表可以列出多个对话并各自打开` |
| 两个标签同开一段对话，左边改口右边沿作废串继续 | `KvStorage.subscribe` 跨标签变更事件（内存总线模拟、浏览器 `localStorage` 的 `storage` 事件）；收到外部写入即重载并广播 `change`；写操作带 `expectedRevision` 乐观锁，过期提交抛 `ConversationConflictError` | `左边改口分叉后，右边…自动切到新支线`、`过期 revision 的提交被乐观锁拒绝`、`LocalStorageKvStorage 只响应其他上下文…` |
| 断流请求只发一半，重启多出无回应空位 | 回合开始只写独立 `pending` key（不在快照里）；只有回答定稿才原子提交完整 `Round`；流中途报错/中止调用 `failTurn` 清掉 pending；加载时 `recoverPending` 回收崩溃残留 | `流式回答中途断开…重启后没有空回应空位`、`AbortSignal 中止…回滚`、`重启时回收崩溃残留的 pending`、`流式增量会拼接…一次性提交` |
| 早期只落一整串问答，升级接不上 | `migrateLegacy` 识别角色消息数组、问答对数组（`question/answer`、`q/a`、`prompt/response` 等别名）、带 `用户:/助手:` 标记的纯文本、`{messages|history|turns|…}` 包装、双重 JSON 编码；统一迁成 v1 主线并备份原文件；尾部未回应半截丢弃 | `迁移旧版 messages 整串数组…`、`识别问答对数组…`、`解析带角色标记的整串文本`、`解包包装对象并处理双重 JSON`、`尾部…半截问题被丢弃`、`迁移结果…幂等` |
| 对话越长每轮全量带模型，首字变慢 | 存储永远保留全文；`buildContext`/`Conversation.toMessages` 按 `maxTokens` 从活动路径最旧轮开始压缩成摘要，最近 `keepRecentRounds`（默认 4 轮）始终原文；`Conversation.compact` 可把摘要持久化 | `触顶时压缩最旧前缀，最近两轮原文保留，存储轮次一条不删`、`ask 组装模型上下文时自动压缩`、`上限极小也绝不丢弃最近轮` |

## 数据模型（v1 快照）

```ts
ConversationSnapshot {
  format: 'ollama-js.conversation'
  version: 1
  id, title, createdAt, updatedAt, revision   // revision 单调递增，跨标签乐观锁
  activeBranchId, activeHeadId               // 当前续接的支线与链尾
  branches: Record<branchId, BranchRecord>   // parentBranchId / forkFromRoundId / rootRoundId / headRoundId
  rounds:   Record<roundId, RoundRecord>     // slotId / branchId / parentId / position / user / assistant / replacesRoundId
  compactions: CompactionRecord[]             // 摘要只作用于上下文，不删轮次
}
```

磁盘/存储布局（以 `FileKvStorage(dir)` 为例，key 会做文件名转义）：

- `ollama-js:conversation:<id>` —— v1 权威快照（临时文件 + rename 原子替换）
- `ollama-js:conversation:<id>:pending` —— 进行中回合暂存，提交/失败即删，重启回收
- `ollama-js:conversation:<id>:legacy-backup` —— 迁移前的旧格式原文
- `ollama-js:conversation-index` —— 多对话索引（`ConversationRegistry`）

## 快速使用

```ts
import {
  Conversation,
  ConversationRegistry,
  FileKvStorage,
  MemoryKvStorage,
} from './src/conversation' // 或包入口：import { conversation } from 'ollama'

// Node：文件存储，重启后同目录即可恢复
const storage = new FileKvStorage('/tmp/my-conversations')
const registry = new ConversationRegistry(storage)
const chat = registry.create({ id: 'chat-1', title: '助手对话' })

// 正常一轮：responder 可以返回字符串，也可以返回异步增量流
await chat.ask('帮我写个排序', async (messages) => {
  return ollama.chat({ model: 'qwen', messages, stream: true }) // 任意 AsyncIterable 都行
})

// 改口重答第 2 轮：旧支线保留，自动长出新支线并切过去
const second = chat.activePath[1]
const newRound = await chat.reanswerAt(second.id, {
  userText: '换成 TypeScript 版本',
  responder: async (messages) => '……',
})

// 翻旧答案：切回旧支线继续（旧支线后续轮次都还在）
chat.switchBranch('branch-main')

// 长度治理：触顶压缩最远轮，最近 4 轮原文保护
chat.compact({ maxTokens: 6000, keepRecentRounds: 4 })
const messages = chat.toMessages() // 已套用摘要；chat.ask({ maxTokens }) 也会实时压缩

// 双标签：两个 Conversation 挂在共享存储总线上即可（浏览器用 LocalStorageKvStorage）
const [tabA, tabB] = MemoryKvStorage.createPair()
const left = new Conversation(new ConversationStore(tabA, 'chat-1'))
const right = new Conversation(new ConversationStore(tabB, 'chat-1'))
// left 分叉后，right 的 store 自动收到 external change 并重载
```

### 直接使用存储层

```ts
const store = new ConversationStore(new MemoryKvStorage(), 'chat-1')
store.appendRound({ user: '你好', assistant: '你好！' })
store.forkReanswer(roundId, { user: '改口', assistant: '新答案', expectedRevision: store.revision })
store.on('change', ({ source, snapshot }) => console.log(source, snapshot.revision))
store.on('conflict', (error) => console.warn(error.message))
```

## 验证

```bash
npm run test:conversation          # 只跑对话那组（27 个用例）
scripts/verify-conversation.sh     # 对话组 + 全量测试 + tsc + lint
npx vitest --run                   # 仓库全部 vitest 用例
```
