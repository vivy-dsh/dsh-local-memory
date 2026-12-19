# dsh-local-memory

> 2026-12-13 注：SurfCore 与 `dsh-surfcore-adapter` 已退役；下文提到的 SurfCore 传输层/适配层为遗留兼容，`SURFCORE_*` 环境变量与路径保留。现行渠道见 `plugins/dsh-surfchannel/`。

`dsh-local-memory` 负责 DSH 里的社交记忆与会话记忆。它从 SurfCore v0.8.6 的
 `src/memory-card.js`、`src/bili-memory.js`、`src/session-map.js`、
 `src/conversation-closure.js`、`src/slang-learner.js`、`src/history-catchup.js`、
 `src/context-snapshot.js` 以及 QQ 桥接中的会话记忆逻辑移植而来，并改为自己持有配置和状态。

## 范围

包含：

- 记忆卡：清晰度、衰减、容量、置顶、合并、遗忘、初次相遇、归档、备份恢复。
- **每轮摘要卡**（2026-12-11）：`[房间 · 时间] #编号 摘要` 一行一张，窗口 5 张进上下文；
  卡不衰减，按 30 天 / 300 张滚动丢弃（正文在 MemPalace 条目与原始问答里）。
  写入路径 `raw: true`：不脱敏、不自动标敏感——主人拍板，原话与命令原文要留着当检索锚点。
- 会话记忆：会话话题、待说事项、待追问、成员印象、版本冲突检测、整库备份。
- 会话映射去重（`/session/dedupe`）。
- 对话收尾：评估、保存、状态、重开、提示词块与唤醒抑制。
- 黑话学习：条目增删、上下文块、抽取/研究提示词、结果回填。
- 上线补历史：水位线、漏消息选择、摘要。
- 上下文快照：从会话存储构建只读视图。
- QQ 公开消息流同步、B 站公开记忆刷新、B 站简报，以及向 QQ 桥接提供注入上下文。

不包含：

- 人格 / 角色 / 桌宠（`persona`、`role`、`pet`、`character-persona`）不迁移，也不在新代码中引用。
  记忆卡里历史数据的 `pet` / `scope: 'pet'` 只是旧数据标签，用于归档和过滤，不是桌宠模块。
- QQ 账号、B 站登录、消息收发、token 预算/守卫/账本原由 SurfCore 传输层负责（SurfCore 已退役，现行渠道见 `dsh-surfchannel`）。
- 问答归属（`question-answers.js`）属于 QQ 交互和权限，原留在 SurfCore（退休后仅作遗留兼容说明）。

## 状态布局

默认根目录来自 `DSH_HOME`，可通过环境变量覆盖：

```text
DSH_HOME/memory/
├── config.json                     # memoryCard / memory / biliSync / ownerAlert / closure / slang / history / archiveOut
├── migration.json                  # 一次性迁移标记、来源路径和 sha256
├── data/
│   ├── memory-card.json|md         # 记忆卡及派生提示词
│   ├── memory-card-prompt-qq.md
│   ├── memory-card-prompt-bili.md
│   ├── memory-card-full.jsonl      # 只追加的全量归档
│   ├── memory-card-full-stats.json
│   ├── memory-card-retired.jsonl   # 退役账本：退色/被淘汰的记忆，MemPalace 的唯一入档来源
│   ├── archive-outbox/             # 归档投递意图、回执与冲突隔离
│   │   ├── state.json              # 扫描偏移、退避与最近错误
│   │   ├── pending/<archive_id>.json
│   │   ├── conflict/<archive_id>.json
│   │   └── receipts.jsonl          # 已确认的归档回执
│   ├── memory-inbox.jsonl(.N)      # 旧版收件箱，可带数字分卷
│   ├── events.jsonl                # 事件日志
│   ├── events-cursor.json
│   ├── session-memory.json         # 会话记忆整库
│   ├── closures.json
│   ├── slang.json
│   ├── history-watermarks.json
│   ├── bili-memory.json|md
│   └── bili-memory-brief.md
├── inbox/
│   ├── qq-public-feed.jsonl        # 公开群消息流（历史上由 SurfCore 写入，插件读取）
│   ├── alignments.json             # 身份对齐
│   └── social-v2.json              # 旧会话记忆来源
├── backups/                        # 记忆卡、B 站分享历史、会话整库等备份
└── runtime.json                    # 插件启动时发布的本机 IPC 地址和令牌（0600）
```

路径可以通过环境变量覆盖，插件只接受绝对路径：

| 变量 | 默认值 |
| --- | --- |
| `DSH_MEMORY_STATE_DIR` | `$DSH_HOME/memory` |
| `DSH_MEMORY_INBOX_DIR` | `$DSH_MEMORY_STATE_DIR/inbox` |
| `DSH_QQ_PUBLIC_FEED` | `$DSH_MEMORY_INBOX_DIR/qq-public-feed.jsonl` |
| `DSH_BILI_DYNAMICS_CACHE` | `$DSH_MEMORY_STATE_DIR/data/bili-dynamics-cache.json` |
| `DSH_ALIGNMENTS_FILE` | `$DSH_MEMORY_INBOX_DIR/alignments.json` |
| `DSH_SESSION_LEGACY_FILE` | `$DSH_MEMORY_INBOX_DIR/social-v2.json` |
| `SURFCORE_CONFIG_FILE` | `$DSH_HOME/surfcore/config.json`（只读 QQ 桥接配置） |
| `SURFCORE_CONSOLE_TOKEN_FILE` | `$DSH_HOME/surfcore/state/console-token`（只读） |

`DSH_HOME` 必须是绝对路径；缺失或状态目录不可写时插件启动失败，不会回退到 SurfCore 目录。
插件不写 `plugins/surfcore/`，公开消息流由传输层写入、记忆插件读取。

## 配置

`config.json` 按段保存，写入使用同目录临时文件 + rename：

- `memoryCard`：容量、衰减、清晰度、注入预算、整理时间、管理员告警等。
- `cardInjection`：记忆卡投递（默认关闭）。`enabled` 开关；`platform` 取 `qq`/`bili`（默认 `qq`，即面向主人的那份）；`excludeSubagents` 默认 `true`（工具型子 agent 不投递）。
- `memory`：会话记忆与成员印象相关参数。
- `biliSync`：B 站公开记忆定期刷新开关和间隔（默认关闭）。
- `ownerAlert`：管理员私聊容量告警（默认关闭）。
- `closure`：对话收尾开关、阈值、冷却和重开策略。
- `slang`：黑话开关、条目上限、注入上限。
- `history`：补历史开关、回看窗口、条数上限。
- `archiveOut`：归档投递（默认开启）。`batchLimit` 50、`batchBytes` 200000、`statusLimit` 200、`baseDelayMs` 60000、`maxDelayMs` 1800000、`maxAttempts` 0（不限次）、`maxPending` 10000；`enabled: false` 只停止投递，不影响本地归档。

`cardInjection.enabled: true` 后，记忆卡会作为 runtime context（`actmem:card`）进所有 agent 的会话：
普通会话、Superagent 执行器（worker）与主 Session（router）都进，只有工具型子 agent 除外。
内容是面向主人的那份卡（`platform: qq`），每次装配同步渲染并做**内容 hash** 缓存 —— 卡的写者
每轮维护都会无条件重写文件，缓存判据如果用 mtime，就会每 10 分钟打掉一次 provider 的前缀缓存。
改配置即时生效（每次装配读 `config.json`）；改代码需重启 DSH。

它不再出现在系统提示词里，而是出现在 `Current runtime context` 快照中（user 角色、尾部追加、
内容变化才发新快照）。配了 `includeRuntimeContext: false` 的 persona 会看不到卡。

损坏的 JSON 不会被静默当成空配置：读取会报错并保留原文件。设置写入与提示词文件生成之间有恢复记录，
中断后下一次读取会先恢复输出。

## HTTP 面板 API

前缀 `/dsh-memory/api`，只接受本机 Host、同源写请求，并经过 DSH `connection` 会话校验。

```text
GET  /card /card/preview /previews /modules /backups
GET  /archive /archive/preview /archive/status /archive/record
GET  /bili/brief /bili/share-history/backups
GET  /qq-sync
POST /qq-sync/settings /qq-sync/run /qq-sync/purge
GET  /closure?key=...
GET  /slang?status=...
GET  /history?key=...
GET  /sessions /session?key=... /session/backups /session/database-backups
POST /settings /sync-settings /owner-alert /owner-alert/check
POST /card (记忆卡操作) /restore
POST /bili/refresh /bili/share-history/restore
POST /session /session/restore /session/database-restore /session/dedupe
POST /settings/module /closure/assess /closure/save /closure/reopen
POST /slang/upsert /slang/delete /slang/apply-extraction /slang/apply-research
GET  /actmem/status /actmem/proposals; POST /actmem/add /actmem/update /actmem/decide-pin
POST /history/catchup /context/snapshot
```

写接口要求 `content-type: application/json`，请求体上限 512 KiB。

## 面板

面板按「概览 / 记忆卡 / 设置」三个标签组织，会话、同步与备份收在设置页。

「记忆卡」页是列表优先的：第一张卡就是「记忆列表」，下面是「批量操作」「记录一条记忆」「常驻提案」
「卡片现状」。列表**严格按 `createdAt` 排序**，默认最新→最早（第一眼就是最近一张卡），可切「最早→最新」
「重要度优先」；翻页在过滤后的数组上做，所以第 N+1 页一定接着第 N 页的时间往下走。筛选有六项：关键词（标题/正文/
回复/房间/编号）、平台、清晰度、归档（`retiredAt`）、标记（置顶/初次互动/管理员/合并/最初）、
每页条数（20/50/100，默认 50）；任何筛选或排序变化都回到第 1 页。行内长文折叠 3 行、回复 2 行，
按行「展开全文/收起」；已入档的行带 `已入档` 徽章。选择和筛选互不影响：已选记录即使被当前筛选挡住
也仍参与批量操作，状态行会写出「其中 M 条不在当前筛选」。这些筛选/排序全在浏览器半边派生，
`snapshot.records` 的服务端顺序与 HTTP 接口没有任何变化。

「常驻提案」卡是常驻（`pinned`）的人工入口：列出待批提案并批准/拒绝，**不能造提案**——
提案只能由模型经 `memory_card_propose_pin` 入队。

概览只读展示记忆状态、归档出站、最近记忆与隐私边界。归档出站来自 `snapshot.archiveOut`，显示待投递、冲突、已确认、无效的数量和最近错误；它不提供全量归档浏览、归档搜索或归档容量上限设置。面板不再调用 `/archive`、`/archive/preview`、`/archive/status` 与 `/archive/record`，这些只读端点保留给本机兼容调用；归档投递仍由内部 ArchiveIntent/回执流程处理。

设置页的数值项只保留衰减卡字数/记录上限、管理员保护阈值、全量卡大小上限与注入/遗忘周期；`fullMaxRecords`、`fullMarkdownMaxBytes` 不再由面板写入。

## 模型工具：记忆卡

四个工具读写的是**活跃记忆卡**（有衰减、有清晰度、有常驻位的那张），不是长期归档。

| 工具 | 作用 |
| --- | --- |
| `memory_card_recall` | 读卡；可按关键词过滤，返回 id / 清晰度 / 重要度 / 是否常驻 |
| `memory_card_remember` | 写一条（`scope` 固定 `local`，可带 `importance`） |
| `memory_card_forget` | 遗忘一条（常驻的拒绝，必须先取消常驻） |
| `memory_card_propose_pin` | **提议**常驻（不生效） |

### 为什么常驻只能提议

`pinned` 是卡里唯一的永久豁免（`targetClarity` 第一行直接 `return 'vivid'`：永不衰减、
永不淘汰、进「永远不会忘的」），而配额只有 5 条（`anchors`）。

**自动 pin 的路径被主动删过**——`card-engine.mjs:1773` 记着这件事：「升级成
`kind:'first'` 并 pin 进永久位 —— 一句 "111" 就能占住「永远不会忘的」」。
所以这里刻意把权限拆开：

```
模型  --memory_card_propose_pin-->  pending-pins.json（只是排队）
用户  --面板 / 明确指令-------->  decidePin(approved) --> 真正 pin
```

模型拿不到任何直达 pin 的工具；`/actmem/pin` 这条 IPC 只服务于人的裁决。

### 提案账本

`$DSH_HOME/memory/data/pending-pins.json`：

```json
{ "version": 1, "proposals": [
  { "id": "pin_<uuid>", "recordId": "mem_xxx", "reason": "为什么值得常驻",
    "proposedBy": "agent", "proposedAt": "2026-11-30T07:50:00.000Z",
    "status": "pending", "decidedAt": null, "decidedBy": null }
] }
```

规则：

- **理由必填**，至少 10 个字（`MIN_REASON_CHARS`）；「可能有用」不构成一个决定
- **同一 `recordId` 幂等**：已有 pending 就不再追加，否则反复提议会刷满队列
- 已常驻的、不存在的记录一律拒绝（`PIN_ALREADY_PINNED` / `PIN_RECORD_NOT_FOUND`）
- 待办列表默认最多回 20 条（`MAX_PENDING_LISTED`），新的在前
- 超过 `STALE_AFTER_DAYS`（30 天）的提案标 `stale` 但**保留在盘上**——删掉会连
  「当时为什么想记住它」这段判断一起消失
- 已裁决的提案不能翻转（`PIN_PROPOSAL_DECIDED`）：否则一次拒绝可以被事后改成批准
- 账本损坏时整份降级为空，不让记忆插件起不来，也不重放历史批准

## 组件内部 API

前缀 `/dsh-memory/internal`，仅回环地址，且要求请求头 `x-component-token` 与
`$DSH_HOME/memory/runtime.json` 中的令牌一致。该接口原供 SurfCore 适配层（已退役）和本地工具调用：

```text
GET  /health
POST /events
POST /session/read /session/write /session/touch-topics /session/dedupe
GET  /context/qq /context/bili /card /modules
GET  /qq-sync/status; POST /qq-sync/run
GET  /bili/brief /bili/status; POST /bili/refresh /bili/record-share
POST /settings/module
POST /closure/assess /closure/gate /closure/save /closure/status /closure/reopen
POST /closure/prompt /closure/suppress
POST /slang/list /slang/upsert /slang/delete /slang/context
POST /slang/extraction-prompt /slang/research-prompt
POST /slang/apply-extraction /slang/apply-research
POST /history/catchup /context/snapshot
GET  /archive-out/status; POST /archive-out/drain
POST /actmem/pin /actmem/propose-pin /actmem/decide-pin; GET /actmem/proposals
```

`/actmem/add` 与 `/actmem/update` 是同一套手动动作的写入口：`add` 走 `addManualMemory`
（`source: manual`，`scope` 由调用方指定，默认 `qq`），`update` 按 id 与 `expectedRevision` 改写已有记录。
`dsh-actmem-recap` 用 `add` 写每轮摘要卡（`scope: local`、`tags: ['card']`、带 `room` 与 `entryId`），
并在同一个请求里带上宫殿条目（`entry`）——插件会**先**把条目追加到归档账本，**再**把卡写进活跃卡。

卡记录的 `raw: true` 会跳过 `redactForMemory`（主人 2026-12-11 拍板：原话、命令、路径要原样留着当检索锚点），
并且不自动打 `sensitive`。旧记录仍按原规则脱敏与标记。

入档条件有两条路：

1. **写穿**（新）：摘要卡对应的宫殿条目在写卡时立刻追加进归档账本，不等退役。
2. **退役**（旧）：清晰度降到 `fuzzy`/`trace`，或被遗忘/压缩/容量挤掉时，追加一行（带 `retiredAt` / `retiredReason`，同一 id 只写一次）。

归档投递从这份账本的持久化偏移生成 ArchiveIntent，先按 `archive_id` 查询归档端状态再补写；回执写入
`archive-outbox/receipts.jsonl` 后才删除意图，冲突项移入 `conflict/` 且不自动重试。未拿到回执前，本地记录不会被报告为已归档。
账本行的 `project` 优先取记录的 `room`（房间名），没有房间的旧记录仍按板块（qq / bili / owner / pet / other）落；
`topic` 取记录的 `kind`（新卡里是模型给的材料类型：报错 / 决定 / 证据 …）。全量归档 `memory-card-full.jsonl`
仍然收下每一条记忆，但它不再直接喂给 MemPalace。

B 站刷新在内部调用中超时为 10 分钟；其余调用默认 65 秒。插件停用时先拒绝新操作，
再等待已排队写入、B 站发布和卡片导入完成。

## 迁移

`npm run setup:components` 在服务停止时执行一次性迁移：

- 旧记忆卡、收件箱、会话状态、B 站记忆、公开消息流和身份对齐复制到 `memory/`。
- 每个文件先复制到备份目录并校验 sha256，再发布到目标目录。
- 目标目录已存在时整体拒绝，不覆盖；已完成时再次执行只补录旧备份。
- `memory/migration.json` 记录来源、时间和备份路径。缺少标记时才读取旧路径。

### 一次性数据修复：legacy 记录的 scope

早期归队简报以 `scope:'qq'` + 空 `conversationKey` 落盘。空 key 绑不到任何群，而 QQ 会话渲染
一定带着 key —— 这批记录在 QQ 侧不可达，`local` 又不收别人那份，结果**谁都看不到**。

```sh
node scripts/migrate-scope.mjs --dry-run            # 只报数
node scripts/migrate-scope.mjs --apply              # 备份 → 迁移 → 重写派生文件
node scripts/migrate-scope.mjs --revert <备份文件>    # 回滚（回滚前也留现场）
```

判据只有一条：`scope === 'qq'` 且 `conversationKey` 为空。追加式、幂等，命中 0 条直接返回。
迁移痕迹写进 `card.meta.scopeMigration`（记录本身是字段白名单，自定义字段会被读盘丢掉）。


## 测试

```sh
node --test tests/memory-*.test.mjs tests/session-memory*.test.mjs tests/component-ipc.test.mjs
```

测试使用隔离状态目录和本地 HTTP/IPC，不访问真实 QQ/B 站，也不修改用户记忆。

## 来源与许可

本仓库原为 `dsh-superagent-template` 工作区中的一个模块，现拆出来独立建仓维护。

- **上游**：
  - [SurfCore](https://github.com/Mieksido/surfcore) v0.8.6 —— `src/memory-card.js`、`src/bili-memory.js`、
    `src/session-map.js`、`src/conversation-closure.js`、`src/slang-learner.js`、`src/history-catchup.js`、
    `src/context-snapshot.js` 的记忆语义
  - QQ 桥接中的会话记忆逻辑
- **原作者**：Derpyu520 and qq-bridge / QSH contributors
- **上游许可**：MIT（版权声明保留在 [LICENSE](LICENSE)）
