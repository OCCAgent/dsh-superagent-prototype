/** Obsidian Source kind: watches folders of an Obsidian vault and turns new or changed notes into Triggers.
 *
 * Each watched folder is a receiving scope; every top-level `.md` note in it is polled by mtime + size against a
 * per-folder snapshot in Source-scoped KV. A note maps to one Trigger on the Thread of its note path, so an edit
 * (a new mtime) arrives as a new Trigger on the same Thread, like a follow-up message. The agent's replies are
 * appended to a sibling `<note>.reply.md` file with an idempotency marker per message; reply files are never
 * Triggered, so a reply can never re-trigger its own note. A note is `addressed: 'direct'` when its frontmatter
 * has `task: true` or its text mentions `@superagent`; its `author` frontmatter (or `obsidian`) is the actor.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, posix, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, SourceKind } from './kind.ts'
import { resolveCaseAware, resolveInside } from '../vault/paths.ts'

const ConfigSchema = z.object({
  folders: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    path: z.string().min(1),
    listen: z.enum(['tasks', 'all']).default('tasks'),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
  /** 回复落在哪：reply=同目录 .reply.md（默认）、draft=先落 _dsh/drafts 待确认、direct=直接追加进原笔记。 */
  writeMode: z.enum(['reply', 'draft', 'direct']).default('reply'),
  /** draft 模式的草稿目录（相对监视文件夹）。 */
  draftsDir: z.string().default('_dsh/drafts'),
  /** direct 模式覆盖前的备份目录（相对监视文件夹）。 */
  backupDir: z.string().default('_dsh/backup'),
}).strict()
export type ObsidianConfig = z.infer<typeof ConfigSchema>

const REPLY_SUFFIX = /\.reply\.md$/
const MAX_TEXT = 100_000
const REPLY_MARK = (id: string) => `<!-- dsh-reply:${id} -->`
const SELF_WRITE_FILE = 'selfwrites.json'

/** direct 模式会改原笔记的 mtime，若不在轮询里识别自己的写入，会形成"回复→触发→再回复"的自激循环。 */
export function sha1(text: string): string { return createHash('sha1').update(text).digest('hex') }
function ledgerFile(root: string): string { return posix.join('_dsh', SELF_WRITE_FILE) }
export function readSelfWrites(root: string): Record<string, string> {
  try { return JSON.parse(readFileSync(resolveInside(root, ledgerFile(root)), 'utf8')) as Record<string, string> }
  catch { return {} }
}
function recordSelfWrite(root: string, noteRel: string, content: string): void {
  const entries = readSelfWrites(root)
  entries[noteRel] = sha1(content)
  const target = resolveInside(root, ledgerFile(root))
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(entries, null, 2))
}
function vaultRel(root: string, abs: string): string { return relative(root, abs).split(sep).join('/') }
/** 写入目标解析：已存在（含大小写/Unicode 变体）就落到真实拼写，避免绕过覆盖保护。 */
function writeTarget(root: string, rel: string): { abs: string; existed: boolean } {
  const hit = resolveCaseAware(root, rel)
  return hit.exists ? { abs: hit.abs, existed: true } : { abs: resolveInside(root, rel), existed: false }
}
/**
 * 幂等追加：同一 message id 只写一次。返回是否真的写了。
 * heading 存在时写成人类可读的一节（direct 追加进正文用），标记退到末尾当隐藏脚注；
 * 否则标记在首行（.reply.md / 草稿这类机器文件用）。
 */
export function appendOnce(abs: string, mark: string, text: string, heading?: string): boolean {
  const current = existsSync(abs) ? readFileSync(abs, 'utf8') : ''
  if (current.includes(mark)) return false
  const base = current.replace(/\n+$/, '')
  const block = heading ? `## ${heading}\n\n${text}\n\n${mark}` : `${mark}\n\n${text}`
  const next = base ? `${base}\n\n${block}\n` : `${block}\n`
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, next)
  return true
}
/** 本地时间戳，给 direct 模式的回复小标题用。 */
export function replyHeading(at: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `dsh 回复 · ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** Parses a note's YAML-ish frontmatter into a flat string map (the only fields the Source reads are scalar). */
export function frontmatter(text: string): Record<string, string> {
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1]
  if (!block) return {}
  return Object.fromEntries(block.split(/\r?\n/).flatMap(line => {
    const pair = line.match(/^([A-Za-z_-]+):\s*(.*?)\s*$/)
    return pair ? [[pair[1]!, pair[2]!]] : []
  }))
}

/** A note addresses the agent when its frontmatter says `task: true` or its text mentions `@superagent`. */
export function isTaskNote(text: string): boolean {
  if (/^(true|yes|1)$/i.test(frontmatter(text).task ?? '')) return true
  return /@superagent/i.test(text)
}

/** The Trigger of one new or changed note; a changed mtime makes a new Trigger on the note's Thread. */
export function obsidianTrigger(
  note: { folder: string; path: string; text: string; mtimeMs: number; absPath: string },
  options: { root?: string; writeMode?: 'reply' | 'draft' | 'direct'; draftsDir?: string; backupDir?: string } = {},
): Trigger {
  const front = frontmatter(note.text)
  const author = front.author?.trim() || 'obsidian'
  const task = isTaskNote(note.text)
  return {
    id: key('obsidian', `${note.folder}/${note.path}`, String(note.mtimeMs)),
    source: 'obsidian',
    threads: [{ source: 'obsidian', id: `${note.folder}:${note.path}` }],
    actor: { source: 'obsidian', id: author },
    human: true,
    ...(task ? { addressed: 'direct' as const } : {}),
    at: new Date(note.mtimeMs).toISOString(),
    text: note.text.length > MAX_TEXT ? `${note.text.slice(0, MAX_TEXT)}\n…（笔记过长，已截断）` : note.text,
    channel: { source: 'obsidian', thread: `obsidian:${note.folder}:${note.path}`,
      address: { folder: note.folder, note: note.path, path: note.absPath, root: options.root ?? dirname(note.absPath),
        writeMode: options.writeMode ?? 'reply', draftsDir: options.draftsDir ?? '_dsh/drafts',
        backupDir: options.backupDir ?? '_dsh/backup' } },
    url: `obsidian://open?path=${encodeURIComponent(note.absPath)}`,
    meta: { folder: note.folder, note: note.path, path: note.absPath, task, ...(front.author ? { author: front.author.trim() } : {}) },
  }
}

/** The reply file of a note: a sibling `<stem>.reply.md`, one appended block per message id. */
export function replyPathFor(notePath: string): string {
  return notePath.replace(/\.md$/, '') + '.reply.md'
}

/**
 * Writes the reply back, honoring the note's `writeMode`:
 *  - reply（默认）：同目录 `<stem>.reply.md`，原笔记不动；
 *  - draft：落到 `<draftsDir>/<stem>.reply.md`，人确认后由 promoteReply 提升；
 *  - direct：以 `<!-- dsh-reply:<id> -->` 区块追加进原笔记，写前备份、写后记 self-write ledger
 *    防止"回复改 mtime → 触发 → 再回复"的自激循环。
 * 所有写入都经 vault 路径守卫（越界、大小写/Unicode 变体一律解析到真实拼写）。
 */
export async function obsidianSend(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { note, path, root, writeMode, draftsDir, backupDir } = message.channel.address
  if (!note || !path) throw new Error('Missing obsidian reply target')
  if (!existsSync(path)) return 'gone'

  const vaultRoot = root || dirname(path)
  const mode = writeMode === 'draft' || writeMode === 'direct' ? writeMode : 'reply'
  const mark = REPLY_MARK(message.id)

  if (mode === 'reply' || mode === 'draft') {
    const replyAbs = replyPathFor(path)
    const replyRel = vaultRel(vaultRoot, replyAbs)
    const rel = mode === 'draft' ? posix.join(draftsDir || '_dsh/drafts', replyRel) : replyRel
    const target = writeTarget(vaultRoot, rel)
    appendOnce(target.abs, mark, message.text)
    return 'sent'
  }

  // direct：先备份一次（同一 message id 只备份一次），再追加。
  const noteRel = vaultRel(vaultRoot, path)
  const current = readFileSync(path, 'utf8')
  if (!current.includes(mark)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupRel = posix.join(backupDir || '_dsh/backup', stamp, noteRel)
    const backupAbs = writeTarget(vaultRoot, backupRel).abs
    mkdirSync(dirname(backupAbs), { recursive: true })
    copyFileSync(path, backupAbs)
    appendOnce(path, mark, message.text, replyHeading())
    recordSelfWrite(vaultRoot, noteRel, readFileSync(path, 'utf8'))
  }
  return 'sent'
}

/**
 * 人工确认后把 draft 提升为笔记旁的正式 reply 文件。
 * 返回: 'promoted' | 'missing' | 'exists'（目标已存在且未允许覆盖）。
 */
export function promoteReply(
  root: string,
  noteRel: string,
  options: { draftsDir?: string; overwrite?: boolean } = {},
): 'promoted' | 'missing' | 'exists' {
  const draftsDir = options.draftsDir || '_dsh/drafts'
  const replyRel = noteRel.replace(/\.md$/i, '.reply.md')
  const draftAbs = resolveInside(root, posix.join(draftsDir, replyRel))
  if (!existsSync(draftAbs)) return 'missing'
  const target = writeTarget(root, replyRel)
  if (target.existed && !options.overwrite) return 'exists'
  renameSync(draftAbs, target.abs)
  // 提升后顺手清掉 drafts 里的空目录，避免库里留一堆空壳
  let dir = dirname(draftAbs)
  while (dir.startsWith(root) && dir !== root) {
    try { readdirSync(dir); rmdirSync(dir) } catch { break }
    dir = dirname(dir)
  }
  return 'promoted'
}

export const obsidianKind: SourceKind<ObsidianConfig> = {
  kind: 'obsidian',
  title: { zh: 'Obsidian 笔记库', en: 'Obsidian vault' },
  description: {
    zh: '监视 Obsidian 库里这些文件夹：新建或修改的笔记成为工单；回复按 writeMode 选择写回方式（.reply.md / 草稿 / 追加进原笔记）。',
    en: 'Watches these folders of an Obsidian vault: new or changed notes become tickets; replies follow writeMode (.reply.md / draft / appended into the note).' },
  schema: ConfigSchema,
  fields: [
    { key: 'folders', type: 'rows', label: { zh: '监视的文件夹', en: 'Watched folders' }, columns: [
      { key: 'id', type: 'text', label: { zh: '标识', en: 'ID' }, pattern: '[a-z0-9-]+' },
      { key: 'path', type: 'text', label: { zh: '文件夹绝对路径', en: 'Folder absolute path' } },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'tasks', label: { zh: '仅任务笔记', en: 'Task notes' } }, { value: 'all', label: { zh: '全部笔记', en: 'All notes' } }] },
    ] },
    { key: 'writeMode', type: 'select', label: { zh: '回写方式', en: 'Write mode' }, options: [
      { value: 'reply', label: { zh: '仅 .reply.md（默认）', en: 'Side .reply.md (default)' } },
      { value: 'draft', label: { zh: '先写草稿待确认', en: 'Draft first' } },
      { value: 'direct', label: { zh: '追加进原笔记', en: 'Append into note' } },
    ] },
    { key: 'draftsDir', type: 'text', advanced: true, label: { zh: '草稿目录', en: 'Drafts directory' } },
    { key: 'backupDir', type: 'text', advanced: true, label: { zh: '备份目录', en: 'Backup directory' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['obsidian'],
  scope({ meta }, config) {
    const folder = config.folders.find(item => item.id === meta.folder)
    if (!folder) return { listened: false, reason: 'folder_not_listed' }
    return { listened: true, observed: folder.listen === 'all', row: folder.id }
  },
  channel: {
    allowed: (address, config) => config.folders.some(item => item.id === address.folder) && existsSync(address.path ?? ''),
    send: obsidianSend,
    link: address => ({ url: address.path ? `obsidian://open?path=${encodeURIComponent(address.path)}` : '',
      label: { zh: `笔记 ${address.note ?? ''}`, en: `Note ${address.note ?? ''}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.note ?? ''),
    // A note Thread is flat: the note itself, then the agent's appended reply file.
    read: async (_commands, trigger, _part, _cursor, config) => {
      const folder = config.folders.find(item => item.id === trigger.meta.folder)
      const note = String(trigger.meta.note ?? '')
      const abs = folder ? join(folder.path, note) : String(trigger.meta.path ?? '')
      const messages: ContextMessage[] = []
      if (abs && existsSync(abs)) {
        const stat = statSync(abs)
        messages.push({ id: note, from: String(trigger.meta.author ?? 'obsidian'), at: new Date(stat.mtimeMs).toISOString(),
          text: readFileSync(abs, 'utf8') })
      }
      const reply = abs ? replyPathFor(abs) : ''
      if (reply && existsSync(reply)) {
        const stat = statSync(reply)
        messages.push({ id: basename(reply), from: 'dsh-occ-superagent', bot: true, at: new Date(stat.mtimeMs).toISOString(),
          text: readFileSync(reply, 'utf8') })
      }
      return { messages, body: { messages } }
    },
  },
  find: query => ({
    threads: [],
    terms: [...new Set((query.match(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g) ?? []).map(link => link.replace(/^\[\[|\]\]$/g, '').split('|')[0]!.trim()))],
  }),
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict())
      .default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的作者', en: 'Authors who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '作者', en: 'Author' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单里的作者在笔记里标记 task: true 或写 @superagent。', en: 'A listed author marks the note `task: true` or writes @superagent in it.' },
    rows: stored => ConfigSchema.parse(stored).folders.map(folder => {
      const all = folder.listen === 'all'
      return { id: folder.id, label: folder.id, note: all ? { zh: '全部笔记', en: 'All notes' } : { zh: '仅任务笔记', en: 'Task notes only' },
        cells: { listedUnaddressed: all, unlistedAddressed: true, unlistedUnaddressed: all } }
    }),
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_OBSIDIAN_FOLDER', description: {
        zh: '接下工单的 Obsidian 文件夹标识；工单不是从这个来源来的时为空',
        en: 'The watched folder id that started the ticket; empty when the ticket did not start on this Source' } },
      { key: 'DSH_SUPERAGENT_OBSIDIAN_NOTE', description: {
        zh: '触发工单的笔记相对路径；工单不是从这个来源来的时为空',
        en: 'The note path that started the ticket; empty when the ticket did not start on this Source' } },
      { key: 'DSH_SUPERAGENT_OBSIDIAN_PATH', description: {
        zh: '触发工单的笔记绝对路径，可直接读写；工单不是从这个来源来的时为空',
        en: 'The note absolute path, readable and writable; empty when the ticket did not start on this Source' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_OBSIDIAN_FOLDER: trigger?.source === 'obsidian' ? String(trigger.meta.folder ?? '') : '',
      DSH_SUPERAGENT_OBSIDIAN_NOTE: trigger?.source === 'obsidian' ? String(trigger.meta.note ?? '') : '',
      DSH_SUPERAGENT_OBSIDIAN_PATH: trigger?.source === 'obsidian' ? String(trigger.meta.path ?? '') : '',
    }),
  },
}

/** Reads every configured folder once: new or changed notes become Triggers, then the snapshot records their versions. */
export async function pollFolders(ctx: SourceContext, config: ObsidianConfig, signal: AbortSignal):
Promise<{ watched: number; changed: number; missing: string[] }> {
  let changed = 0
  const missing: string[] = []
  let watched = 0
  for (const folder of config.folders) {
    if (signal.aborted) throw new Error('The obsidian Source stopped during the read')
    const record = KV.obsidian.snapshot(folder.id)
    const snapshot = ctx.state.get(record) ?? {}
    const next: Record<string, { mtimeMs: number; size: number }> = {}
    try {
      const notes = readdirSync(folder.path, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.') && !REPLY_SUFFIX.test(entry.name))
      const selfWrites = readSelfWrites(folder.path)
      for (const entry of notes) {
        const abs = join(folder.path, entry.name)
        const stat = statSync(abs)
        next[entry.name] = { mtimeMs: stat.mtimeMs, size: stat.size }
        const text = readFileSync(abs, 'utf8')
        // direct 模式下我们自己追加的回复也会改 mtime；内容哈希对上就不算"变更"，避免自激循环。
        if (selfWrites[entry.name] === sha1(text)) continue
        const prev = snapshot[entry.name]
        if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue
        const trigger = obsidianTrigger({ folder: folder.id, path: entry.name, text, mtimeMs: stat.mtimeMs, absPath: abs },
          { root: folder.path, writeMode: config.writeMode, draftsDir: config.draftsDir, backupDir: config.backupDir })
        await ctx.receive(trigger)
        for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), {
          label: entry.name.replace(/\.md$/, ''), url: trigger.url,
          facts: { folder: { label: { zh: '文件夹', en: 'Folder' }, value: folder.id } } })
        changed++
      }
      watched++
      ctx.state.set(record, next)
    } catch (error) {
      // A missing folder waits for the operator; other folders still make their round.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing.push(folder.id)
      else throw error
    }
  }
  return { watched, changed, missing }
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-occ-superagent once it resolves the accounts; until then the Source reads nothing.
  if (!ctx.configured()) { ctx.report('obsidian', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<ObsidianConfig>('obsidian')
    if (!config) ctx.report('obsidian', health('paused', 'sourceOff'))
    else {
      const at = new Date().toISOString()
      try {
        const { watched, changed, missing } = await pollFolders(ctx, config, signal)
        failures = 0
        const detail = `${watched}/${config.folders.length} folders, ${changed} new or changed` +
          (missing.length ? `, missing: ${missing.join(', ')}` : '')
        if (config.folders.length > 0 && missing.length === config.folders.length)
          ctx.report('obsidian', { state: 'error', detail: `every folder is missing: ${missing.join(', ')}`, at })
        else ctx.report('obsidian', { state: 'ready', detail, at })
      } catch (error) {
        failures += 1
        // One failing round is retried on the next round; three in a row need a person.
        if (!signal.aborted && failures >= 3)
          ctx.report('obsidian', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
    }
    await delay((config?.pollSeconds ?? 30) * 1000, undefined, { signal }).catch(() => {})
  }
}

export const name = 'dsh-occ-superagent-obsidian'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(obsidianKind), 'obsidian: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, obsidianKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('obsidian', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
