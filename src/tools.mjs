/**
 * 记忆卡工具：读、写、遗忘、提议常驻。
 *
 * 与「记忆宫殿」那套工具的分工（别混）：
 *   · 这里读写的是 **ActMem 活跃记忆卡** —— 有衰减、有清晰度、有常驻位的
 *     「当下记得的事」。归 `service.actmem` 门面所有（docs/architecture.md
 *     §9.2：所有活跃记忆写入都经它，面板与模型工具不得绕过）。
 *   · 记忆宫殿那一套是**长期归档与知识图谱**（`memory_search` /
 *     `memory_browse` / `memory_fact`），属于另一个组件，两者不得互相 import。
 *
 * 常驻（`pinned`）为什么只能提议不能直接写：
 *   `pinned` 是卡里唯一的永久豁免，配额只有 5 条，而且历史踩过坑——
 *   `card-engine.mjs:1773` 记着「一句 111 就能占住永远不会忘的」，
 *   自动 pin 的路径因此被主动删掉。所以模型侧只开放 `propose_pin`，
 *   批准走 `service.decidePin`（面板或用户明确指令）。
 *
 * @module dsh-local-memory/tools
 */

const MAX_TOOL_TEXT = 12_000

const outputSchema = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'Model-facing summary of the result.' },
    data: { description: 'Structured result for diagnostics and UI consumers.' },
  },
  required: ['text'],
  additionalProperties: false,
}

function parameters(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * 写卡必须盖当前会话的锚点（主人 2026-11-30 定的不变式：所有 ActMem 记录都能
 * 索引回原会话）。DSH 的 `execute(args, exec)` 第二个参数带着 `exec.agent`，
 * `agent.id` 就是 `session-<uuid>`，与 `card-engine.sessionAnchor()` 的规整规则
 * 对得上（→ `session:<id>`）。
 *
 * 只声明 `execute(args)` 会让每条模型写入的卡都退化成 `manual:<hash>` —— 那只是
 * 内容哈希，「来自哪次对话」这条信息根本没记下来，事后补不回来。
 */
function sessionIdOf(exec) {
  const id = exec?.agent?.id
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined
}

// DSH 调用 output.render(exec.arguments, value)：**参数在前、值在后**。
// 只声明一个形参时它绑定到调用参数，工具会静默渲染成空字符串（isError 仍是 false）。
// 同仓库的归档端工具包里有同一段注释与正确的写法可对照。
function render(_args, value) {
  return [{ type: 'text', text: String(value?.text ?? '') }]
}

function result(text, data) {
  return data === undefined ? { text } : { text, data }
}

function truncate(text, limit = MAX_TOOL_TEXT) {
  return text.length > limit
    ? `${text.slice(0, limit)}\n...[truncated at ${limit} characters; use the 记忆卡片 panel for the full result]`
    : text
}

function invalid(message) {
  const error = new Error(`INVALID_ARGS: ${message}`)
  error.code = 'INVALID_ARGS'
  throw error
}

function wrapError(error) {
  const message = error instanceof Error ? error.message : String(error)
  const hint = typeof error?.hint === 'string' && error.hint.length > 0 ? ` — ${error.hint}` : ''
  return new Error(`${message}${hint}`)
}

function requireString(args, name, { max = 4_000 } = {}) {
  const value = typeof args?.[name] === 'string' ? args[name].trim() : ''
  if (!value) invalid(`"${name}" must be a non-empty string`)
  if (value.length > max) invalid(`"${name}" exceeds ${max} characters`)
  return value
}

function optionalString(args, name, { max = 200 } = {}) {
  if (args?.[name] === undefined || args?.[name] === null) return ''
  if (typeof args[name] !== 'string') invalid(`"${name}" must be a string`)
  const value = args[name].trim()
  if (value.length > max) invalid(`"${name}" exceeds ${max} characters`)
  return value
}

function optionalNumber(args, name, { min = -Infinity, max = Infinity } = {}) {
  if (args?.[name] === undefined || args?.[name] === null) return undefined
  const value = Number(args[name])
  if (!Number.isFinite(value)) invalid(`"${name}" must be a number`)
  if (value < min || value > max) invalid(`"${name}" must be between ${min} and ${max}`)
  return value
}

const CLARITY_LABEL = { vivid: '清晰', clear: '清楚', fuzzy: '模糊', trace: '只剩印象', forgotten: '已遗忘' }

function line(record) {
  const marks = [
    record.pinned === true ? '常驻' : '',
    CLARITY_LABEL[record.clarity] ?? String(record.clarity ?? ''),
    Number.isFinite(Number(record.importance)) ? `重要度 ${record.importance}` : '',
  ].filter(Boolean).join(' · ')
  const when = typeof record.createdAt === 'string' ? record.createdAt.slice(0, 10) : ''
  return `- [${record.id}] ${when ? `${when} ` : ''}${record.title || String(record.text ?? '').slice(0, 40)}${marks ? `（${marks}）` : ''}\n  ${String(record.text ?? '').slice(0, 200)}`
}

/**
 * Build the memory-card tool definitions bound to one service instance.
 * @param {object} service - the memory service (`service.actmem` facade lives on it).
 * @returns {Array<Record<string, unknown>>}
 */
export function createCardTools(service) {
  const definitions = [
    {
      name: 'memory_card_recall',
      description:
        'Read the agent\'s own active memory card — what she currently remembers, with each entry\'s id, clarity and '
        + 'importance. Use it before claiming you remember something, and to find the id you need for '
        + 'memory_card_forget or memory_card_propose_pin. Optionally filter by keyword.',
      parameters: parameters({
        query: { type: 'string', description: 'Optional keyword; matches title or text.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Entries to return (default 15, max 50).' },
        include_pinned: { type: 'boolean', description: 'Include pinned (permanent) entries; default true.' },
      }, []),
      output: { schema: outputSchema, render },
      async execute(args) {
        try {
          const query = optionalString(args, 'query', { max: 200 }).toLowerCase()
          const limit = optionalNumber(args, 'limit', { min: 1, max: 50 }) ?? 15
          const includePinned = args?.include_pinned !== false
          const snapshot = await service.snapshot()
          // 已退役（被压缩/被容量挤掉）的条目不该出现在召回里；`retiredAt` 可能是
          // 空串、null 或缺失，三者都算「没退役」。
          const all = (snapshot.records ?? []).filter(record => !record.retiredAt)
          const visible = includePinned ? all : all.filter(record => record.pinned !== true)
          const matched = query
            ? visible.filter(record => `${record.title ?? ''}\n${record.text ?? ''}`.toLowerCase().includes(query))
            : visible
          const shown = matched.slice(0, limit)
          if (shown.length === 0) {
            return result(query ? `记忆卡里没有匹配 "${query}" 的条目。` : '记忆卡是空的。', { count: 0, query })
          }
          const pinnedCount = all.filter(record => record.pinned === true).length
          const header = `## 记忆卡（${shown.length}/${matched.length} 条${query ? `，匹配「${query}」` : ''}；常驻 ${pinnedCount}/5）`
          return result(truncate([header, '', ...shown.map(line)].join('\n')), {
            count: shown.length, total: matched.length, pinned: pinnedCount, query,
          })
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_card_remember',
      description:
        'Write one durable memory into the agent\'s active memory card. Use it sparingly: for something you would '
        + 'otherwise lose and would genuinely need later — not for progress updates or things already in the files. '
        + 'The entry decays over time unless it is later approved as permanent (memory_card_propose_pin).',
      parameters: parameters({
        text: { type: 'string', description: 'What to remember, stated as a durable fact (max 600 characters).' },
        title: { type: 'string', description: 'Optional short title; defaults to the first characters of the text.' },
        importance: { type: 'integer', minimum: 1, maximum: 100, description: '1-100; below 50 it can be forgotten after 60 days (default 60).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags (max 8).' },
      }, ['text']),
      output: { schema: outputSchema, render },
      async execute(args, exec) {
        try {
          const text = requireString(args, 'text', { max: 600 })
          const title = optionalString(args, 'title', { max: 80 })
          const sessionId = sessionIdOf(exec)
          const importance = optionalNumber(args, 'importance', { min: 1, max: 100 })
          const tags = Array.isArray(args?.tags)
            ? args.tags.slice(0, 8).map(tag => String(tag).trim()).filter(Boolean)
            : []
          const outcome = await service.actmem.add({
            scope: 'local',
            text,
            ...(title ? { title } : {}),
            ...(importance === undefined ? {} : { importance: Math.round(importance) }),
            ...(tags.length === 0 ? {} : { tags }),
            ...(sessionId === undefined ? {} : { sessionId }),
          })
          return result(`已记下：${title || text.slice(0, 40)}`, { ...outcome, sessionId: sessionId ?? null })
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_card_forget',
      description:
        'Forget one entry from the active memory card. Pinned (permanent) entries cannot be forgotten this way — '
        + 'they must be unpinned first. Use the id from memory_card_recall.',
      parameters: parameters({
        id: { type: 'string', description: 'The memory id to forget.' },
      }, ['id']),
      output: { schema: outputSchema, render },
      async execute(args) {
        try {
          const id = requireString(args, 'id', { max: 120 })
          await service.actmem.forget({ id })
          return result(`已遗忘 ${id}。`, { id })
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
    {
      name: 'memory_card_propose_pin',
      description:
        'Propose that one memory be kept permanently ("永远不会忘的"). This only QUEUES a proposal: it does not pin '
        + 'anything, and the user must approve it. There are only 5 permanent slots, so use it for something that '
        + 'should outlive every project — a standing preference, a hard boundary, a fact about the user. The reason '
        + 'must explain why it deserves to survive.',
      parameters: parameters({
        id: { type: 'string', description: 'The memory id to propose as permanent.' },
        reason: { type: 'string', description: 'Why this deserves a permanent slot (at least 10 characters).' },
      }, ['id', 'reason']),
      output: { schema: outputSchema, render },
      async execute(args) {
        try {
          const recordId = requireString(args, 'id', { max: 120 })
          const reason = requireString(args, 'reason', { max: 500 })
          const outcome = await service.actmem.proposePin({ recordId, reason, proposedBy: 'agent' })
          if (!outcome.created) {
            return result(`这条记忆已经有一个待批准的常驻提案（${outcome.proposal.id}），没有重复入队。`, outcome)
          }
          return result(
            `已提交常驻提案 ${outcome.proposal.id}，等待用户批准。**它现在还不是常驻**——批准后才会进入「永远不会忘的」。`,
            outcome,
          )
        } catch (error) {
          throw wrapError(error)
        }
      },
    },
  ]

  return definitions
}

/**
 * Register the card tools on the composing context.
 * @param ctx - Cordis context carrying the tool registry.
 * @param service - the memory service.
 */
export function applyCardTools(ctx, service) {
  for (const definition of createCardTools(service)) ctx.tools.register(definition)
}
