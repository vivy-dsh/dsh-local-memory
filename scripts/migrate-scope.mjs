#!/usr/bin/env node
/**
 * 一次性数据迁移：把「绑不到任何 QQ 会话」的 legacy 记录从 `qq` 改到 `local`。
 *
 * 为什么需要（2026-11-30 主人拍板「59 条历史简报，做所有的迁移」）：
 *   归队简报早期以 `scope:'qq'` + 空 `conversationKey` 落盘。空 key 意味着它
 *   绑不到任何具体群/私聊，而 QQ 会话渲染时一定带着 key，所以这批记录在
 *   QQ 侧永远匹配不上；`local` 又只放行自己那份记录 —— 结果是**谁都看不到**。
 *   改到 `local` 后，它们成为「本机可见、不绑会话」的普通记忆。
 *
 * 判据只认一条，不猜内容：`scope === 'qq'` 且 `conversationKey` 为空。
 * 这是可证明的「在 QQ 侧不可达」，与它是 event 还是 emotion 无关。
 *
 * 审计：`normalizeRecord` 是白名单式的，自定义字段会被静默丢掉，所以迁移痕迹
 *   写进 `card.meta.scopeMigration`（meta 原样保留），并先做一份完整备份。
 *
 * 用法：
 *   node scripts/migrate-scope.mjs --dry-run          # 只报数，不写盘
 *   node scripts/migrate-scope.mjs --apply            # 备份 → 迁移 → 重写派生文件
 *   node scripts/migrate-scope.mjs --revert <备份文件>  # 回滚到某份备份
 *   --dir <记忆数据目录>                                # 默认本仓 .artifacts/dsh-home/memory/data
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  loadMemoryCard,
  normalizeMemoryCardConfig,
  resolveMemoryCardPaths,
  saveMemoryCardOutputs,
} from '../src/card-engine.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')

function parseArgs(argv) {
  const out = { dryRun: false, apply: false, revert: '', dir: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--apply') out.apply = true
    else if (arg === '--revert') { out.revert = argv[index + 1] ?? ''; index += 1 }
    else if (arg === '--dir') { out.dir = argv[index + 1] ?? ''; index += 1 }
    else throw new Error(`未知参数：${arg}`)
  }
  if (!out.dryRun && !out.apply && !out.revert) throw new Error('必须给 --dry-run / --apply / --revert 之一')
  return out
}

/** 与 service.mjs 的 config() 保持一致：读 memory/config.json 的 memoryCard 段。 */
function cardConfig(memoryRoot) {
  const file = path.join(memoryRoot, 'config.json')
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    return normalizeMemoryCardConfig(saved.memoryCard ?? {})
  } catch {
    return normalizeMemoryCardConfig({ notifyOwner: false })
  }
}

function backupPath(memoryRoot, card) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = path.join(memoryRoot, 'backups')
  return { dir, file: path.join(dir, `memory-card-${stamp}-${randomUUID()}.json`) }
}

function stamp() {
  return new Date().toISOString()
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const memoryDir = args.dir
    ? path.resolve(args.dir)
    : path.join(repoRoot, '.artifacts', 'dsh-home', 'memory', 'data')
  const memoryRoot = path.dirname(memoryDir)
  const paths = resolveMemoryCardPaths(memoryDir)

  if (args.revert) {
    const source = path.resolve(args.revert)
    if (!existsSync(source)) throw new Error(`备份不存在：${source}`)
    const restored = JSON.parse(readFileSync(source, 'utf8'))
    const pathsNow = resolveMemoryCardPaths(memoryDir)
    // 回滚也先留一份现场，保证「回滚」本身可回滚。
    const current = loadMemoryCard(pathsNow)
    if (current) {
      const { dir, file } = backupPath(memoryRoot)
      copyFileSync(pathsNow.json, file)
      console.log(`已备份当前卡 → ${path.relative(repoRoot, file)}`)
      void dir
    }
    saveMemoryCardOutputs(pathsNow, restored, cardConfig(memoryRoot))
    console.log(`已回滚：${path.relative(repoRoot, source)} → memory-card.json（派生文件已重写）`)
    return
  }

  const card = loadMemoryCard(paths)
  if (!card) throw new Error(`记忆卡读不出来（不存在或损坏）：${paths.json}`)

  const targets = card.records.filter(record => record.scope === 'qq' && !record.conversationKey)
  console.log(`卡内记录 ${card.records.length} 条；命中迁移判据（scope=qq 且 conversationKey 为空）${targets.length} 条。`)
  for (const record of targets.slice(0, 5)) {
    console.log(`  · ${record.createdAt}  ${record.kind}  ${String(record.text ?? '').slice(0, 50)}`)
  }
  if (targets.length > 5) console.log(`  … 其余 ${targets.length - 5} 条略`)

  if (args.dryRun) {
    console.log('--dry-run：未写任何文件。')
    return
  }
  if (targets.length === 0) {
    console.log('没有需要迁移的记录（幂等，可直接重复执行）。')
    return
  }

  const { dir, file } = backupPath(memoryRoot)
  copyFileSync(paths.json, file)
  console.log(`备份 → ${path.relative(repoRoot, file)}`)

  const at = stamp()
  for (const record of targets) record.scope = 'local'
  card.meta.scopeMigration = {
    at,
    from: 'qq',
    to: 'local',
    count: targets.length,
    reason: 'legacy recap 无 conversationKey，QQ 侧不可达；主人 2026-11-30 决定全部迁移',
    recordIds: targets.map(record => record.id),
  }
  card.updatedAt = at
  saveMemoryCardOutputs(paths, card, cardConfig(memoryRoot))

  const after = loadMemoryCard(paths)
  const remaining = (after?.records ?? []).filter(record => record.scope === 'qq' && !record.conversationKey).length
  const byScope = {}
  for (const record of after?.records ?? []) byScope[record.scope] = (byScope[record.scope] ?? 0) + 1
  console.log(`迁移完成：${targets.length} 条 → local。复查 scope 分布 ${JSON.stringify(byScope)}；残留未迁移 ${remaining} 条。`)
  console.log(`派生文件已按同一套原子写重写（memory-card.md / memory-card-prompt-qq.md / memory-card-prompt-bili.md）。`)
}

main()
