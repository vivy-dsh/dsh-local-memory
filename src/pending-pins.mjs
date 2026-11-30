/**
 * 常驻提案账本（pending pins）——「值得永远记住」的候选人队列。
 *
 * 为什么需要它：`pinned` 是记忆卡里唯一的永久豁免（`targetClarity` 第一行
 * `if (record.pinned) return 'vivid'`，永不衰减、永不淘汰、进「永远不会忘的」）。
 * 配额只有 5 条（`anchors`）。**一个 model 能自己 pin 的系统必然失效**——
 * 历史已经踩过一次：`card-engine.mjs:1773` 记着「一句 111 就能占住永远不会忘的」，
 * 所以自动 pin 的路径被主动删掉了。
 *
 * 因此这里的契约是：模型只能**提议**，人才能**批准**。
 *
 * 为什么是自建账本而不是接 Evolution 的候选表：
 *   · Evolution 的 `CANDIDATE_KINDS` 已经声明了 `active_memory → actmem`，
 *     但 `dream.mjs` 只处理 `skill` / `persona`，`publishOwner` 也只接了 laputa；
 *   · 更关键的是 T4（发布前的四项 checks）**全仓还没有产出方**，
 *     在闸门没装好的情况下再加一道口，风险不对称；
 *   · 自建账本完全隔离，不碰未验收的链路，且以后 AutoDream 也可以写进
 *     **同一份文件**——两份来源、一个队列、一处审批。
 *
 * 文件形状（`$DSH_HOME/memory/data/pending-pins.json`）：
 * ```json
 * { "version": 1, "proposals": [
 *   { "id": "pin_<uuid>", "recordId": "mem_xxx", "reason": "为什么值得常驻",
 *     "proposedBy": "session-…", "proposedAt": "2026-11-30T07:50:00.000Z",
 *     "status": "pending", "decidedAt": null, "decidedBy": null }
 * ] }
 * ```
 *
 * @module dsh-local-memory/pending-pins
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export const PENDING_PINS_FILE = 'pending-pins.json'
export const PENDING_PINS_VERSION = 1

/** 提案在队列里躺超过这么久就标 stale——不自动删，只是不再打扰。 */
export const STALE_AFTER_DAYS = 30

/** 理由的最少字数。太短的「可能有用」不构成一个决定。 */
export const MIN_REASON_CHARS = 10

/** 一次最多回多少条待办，防止某个坏会话把队列撑爆后刷屏。 */
export const MAX_PENDING_LISTED = 20

export class PendingPinError extends Error {
  constructor(code, message, hint) {
    // 错误码写进 message：调用方与测试都按「文本里有没有这个码」判定，
    // 只放在 `code` 字段上会让 message 变成一句无法归类的自由文本。
    super(`${code}: ${message}`)
    this.name = 'PendingPinError'
    this.code = code
    if (hint) this.hint = hint
  }
}

const DAY_MS = 24 * 60 * 60 * 1000

function emptyLedger() {
  return { version: PENDING_PINS_VERSION, proposals: [] }
}

/**
 * 把磁盘内容归一化。
 *
 * 容忍损坏：账本坏掉不该让记忆插件起不来，也不该让已批准的提案被误当成
 * pending 重放——所以整份降级为空，并且只保留结构合法的行。
 *
 * @param raw - 解析前的文件内容，或已解析的对象。
 * @returns 归一化后的账本。
 */
export function normalizeLedger(raw) {
  let parsed = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { return emptyLedger() }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyLedger()
  const proposals = Array.isArray(parsed.proposals) ? parsed.proposals : []
  const seen = new Set()
  const kept = []
  for (const item of proposals) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const id = typeof item.id === 'string' ? item.id : ''
    const recordId = typeof item.recordId === 'string' ? item.recordId : ''
    const reason = typeof item.reason === 'string' ? item.reason : ''
    const status = item.status === 'approved' || item.status === 'rejected' ? item.status : 'pending'
    if (!id || !recordId || !reason) continue
    // 同 id 只认第一条：账本是只追加的，重复 id 说明写坏了。
    if (seen.has(id)) continue
    seen.add(id)
    kept.push({
      id, recordId, reason, status,
      proposedBy: typeof item.proposedBy === 'string' ? item.proposedBy : '',
      proposedAt: typeof item.proposedAt === 'string' ? item.proposedAt : '',
      decidedAt: typeof item.decidedAt === 'string' ? item.decidedAt : null,
      decidedBy: typeof item.decidedBy === 'string' ? item.decidedBy : null,
    })
  }
  return { version: PENDING_PINS_VERSION, proposals: kept }
}

/** 理由够不够格成为一次决定。 */
export function validateReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text.length < MIN_REASON_CHARS) {
    throw new PendingPinError(
      'PIN_REASON_REQUIRED',
      `常驻理由至少 ${MIN_REASON_CHARS} 个字（现在 ${text.length} 个）`,
      '写清楚「为什么这件事值得永远记住」，而不是「可能有用」',
    )
  }
  return text
}

/**
 * 打开一个提案账本。
 * @param options.stateDir - 存放目录（通常是 `$DSH_HOME/memory/data`）。
 * @param options.now - 注入时钟，便于测试。
 * @returns 账本操作集合。
 */
export function createPendingPinStore({ stateDir, now = () => Date.now() } = {}) {
  if (!stateDir) throw new Error('pending pins store needs a stateDir')
  const file = join(stateDir, PENDING_PINS_FILE)

  function readLedger() {
    if (!existsSync(file)) return emptyLedger()
    try { return normalizeLedger(readFileSync(file, 'utf8')) } catch { return emptyLedger() }
  }

  function writeLedger(ledger) {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  }

  /**
   * 入队一条提案。**幂等**：同一个 recordId 已有 pending 时返回既有那条，
   * 不追加第二行——否则模型反复提议会把队列刷满。
   *
   * @param input - `{ recordId, reason, proposedBy, isPinned, recordExists }`。
   * @returns `{ proposal, created }`。
   */
  function propose({ recordId, reason, proposedBy = '', isPinned = false, recordExists = true } = {}) {
    const target = typeof recordId === 'string' ? recordId.trim() : ''
    if (!target) throw new PendingPinError('PIN_RECORD_REQUIRED', '必须指定要提议常驻的记忆 id')
    const text = validateReason(reason)
    if (recordExists !== true) {
      throw new PendingPinError('PIN_RECORD_NOT_FOUND', `记忆 ${target} 不存在或已遗忘`, '先用 memory_card_recall 找到正确的 id')
    }
    if (isPinned === true) {
      throw new PendingPinError('PIN_ALREADY_PINNED', `记忆 ${target} 已经是常驻的了`)
    }
    const ledger = readLedger()
    const existing = ledger.proposals.find(item => item.recordId === target && item.status === 'pending')
    if (existing !== undefined) return { proposal: existing, created: false }
    const proposal = {
      id: `pin_${randomUUID()}`,
      recordId: target,
      reason: text.slice(0, 500),
      proposedBy: String(proposedBy ?? '').slice(0, 120),
      proposedAt: new Date(now()).toISOString(),
      status: 'pending',
      decidedAt: null,
      decidedBy: null,
    }
    ledger.proposals.push(proposal)
    writeLedger(ledger)
    return { proposal, created: true }
  }

  /**
   * 待办列表。超过 `STALE_AFTER_DAYS` 的提案标 `stale` 但**保留在盘上**——
   * 删掉会让「为什么当时想记住它」这段判断一起消失。
   *
   * @returns `{ proposals, total, stale }`。
   */
  function pending() {
    const at = now()
    const all = readLedger().proposals
    const awaiting = all.filter(item => item.status === 'pending')
    const decorated = awaiting.map(item => {
      const age = item.proposedAt ? at - Date.parse(item.proposedAt) : 0
      const stale = Number.isFinite(age) && age > STALE_AFTER_DAYS * DAY_MS
      return { ...item, stale }
    })
    // 新的在前：越近的提议越可能是眼下关心的。
    decorated.sort((a, b) => String(b.proposedAt).localeCompare(String(a.proposedAt)))
    return {
      proposals: decorated.slice(0, MAX_PENDING_LISTED),
      total: awaiting.length,
      stale: decorated.filter(item => item.stale).length,
    }
  }

  /**
   * 裁决一条提案。
   *
   * 这里**只记账**，真正把 `pinned` 改成 true 由调用方（service）在拿到
   * `approved` 之后执行——账本不该知道记忆卡怎么改。
   *
   * @param input - `{ id, decision: 'approved'|'rejected', decidedBy }`。
   * @returns `{ proposal, recordId }`。
   */
  function decide({ id, decision, decidedBy = '' } = {}) {
    const target = typeof id === 'string' ? id.trim() : ''
    if (!target) throw new PendingPinError('PIN_PROPOSAL_REQUIRED', '必须指定提案 id')
    if (decision !== 'approved' && decision !== 'rejected') {
      throw new PendingPinError('PIN_DECISION_INVALID', `裁决必须是 approved 或 rejected，收到 ${String(decision)}`)
    }
    const ledger = readLedger()
    const proposal = ledger.proposals.find(item => item.id === target)
    if (proposal === undefined) {
      throw new PendingPinError('PIN_PROPOSAL_NOT_FOUND', `提案 ${target} 不存在`, '列一下待办，确认 id')
    }
    if (proposal.status !== 'pending') {
      throw new PendingPinError('PIN_PROPOSAL_DECIDED', `提案 ${target} 已经 ${proposal.status}，不能重复裁决`)
    }
    proposal.status = decision
    proposal.decidedAt = new Date(now()).toISOString()
    proposal.decidedBy = String(decidedBy ?? '').slice(0, 120)
    writeLedger(ledger)
    return { proposal: { ...proposal }, recordId: proposal.recordId }
  }

  return { file, readLedger, propose, pending, decide }
}
