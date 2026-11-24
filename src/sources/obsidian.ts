/** Obsidian Source kind: watches folders of an Obsidian vault and turns new or changed notes into Triggers.
 *
 * Each watched folder is a receiving scope; every top-level `.md` note in it is polled by mtime + size against a
 * per-folder snapshot in Source-scoped KV. A note maps to one Trigger on the Thread of its note path, so an edit
 * (a new mtime) arrives as a new Trigger on the same Thread, like a follow-up message. The agent's replies are
 * appended to a sibling `<note>.reply.md` file with an idempotency marker per message; reply files are never
 * Triggered, so a reply can never re-trigger its own note. A note is `addressed: 'direct'` when its frontmatter
 * has `task: true` or its text mentions `@superagent`; its `author` frontmatter (or `obsidian`) is the actor.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, SourceKind } from './kind.ts'

const ConfigSchema = z.object({
  folders: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    path: z.string().min(1),
    listen: z.enum(['tasks', 'all']).default('tasks'),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
}).strict()
export type ObsidianConfig = z.infer<typeof ConfigSchema>

const REPLY_SUFFIX = /\.reply\.md$/
const MAX_TEXT = 100_000
const REPLY_MARK = (id: string) => `<!-- dsh-reply:${id} -->`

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
export function obsidianTrigger(note: { folder: string; path: string; text: string; mtimeMs: number; absPath: string }): Trigger {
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
      address: { folder: note.folder, note: note.path, path: note.absPath } },
    url: `obsidian://open?path=${encodeURIComponent(note.absPath)}`,
    meta: { folder: note.folder, note: note.path, path: note.absPath, task, ...(front.author ? { author: front.author.trim() } : {}) },
  }
}

/** The reply file of a note: a sibling `<stem>.reply.md`, one appended block per message id. */
export function replyPathFor(notePath: string): string {
  return notePath.replace(/\.md$/, '') + '.reply.md'
}

/** Appends the reply to the note's reply file once per message id; `gone` when the note is no longer there. */
export async function obsidianSend(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { folder, note, path } = message.channel.address
  if (!folder || !note || !path) throw new Error('Missing obsidian reply target')
  if (!existsSync(path)) return 'gone'
  const reply = replyPathFor(path)
  const mark = REPLY_MARK(message.id)
  const current = existsSync(reply) ? readFileSync(reply, 'utf8') : ''
  if (current.includes(mark)) return 'sent'
  const header = `${current}${current ? '\n\n---\n' : ''}${mark}\n\n${message.text}\n`
  writeFileSync(reply, header.endsWith('\n') ? header : `${header}\n`)
  return 'sent'
}

export const obsidianKind: SourceKind<ObsidianConfig> = {
  kind: 'obsidian',
  title: { zh: 'Obsidian 笔记库', en: 'Obsidian vault' },
  description: {
    zh: '监视 Obsidian 库里这些文件夹：新建或修改的笔记成为工单，回复写回笔记旁的 .reply.md 文件。',
    en: 'Watches these folders of an Obsidian vault: new or changed notes become tickets, and replies are written back next to the note.' },
  schema: ConfigSchema,
  fields: [
    { key: 'folders', type: 'rows', label: { zh: '监视的文件夹', en: 'Watched folders' }, columns: [
      { key: 'id', type: 'text', label: { zh: '标识', en: 'ID' }, pattern: '[a-z0-9-]+' },
      { key: 'path', type: 'text', label: { zh: '文件夹绝对路径', en: 'Folder absolute path' } },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'tasks', label: { zh: '仅任务笔记', en: 'Task notes' } }, { value: 'all', label: { zh: '全部笔记', en: 'All notes' } }] },
    ] },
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
        messages.push({ id: basename(reply), from: 'dsh-superagent', bot: true, at: new Date(stat.mtimeMs).toISOString(),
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
      for (const entry of notes) {
        const abs = join(folder.path, entry.name)
        const stat = statSync(abs)
        next[entry.name] = { mtimeMs: stat.mtimeMs, size: stat.size }
        const prev = snapshot[entry.name]
        if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue
        const trigger = obsidianTrigger({ folder: folder.id, path: entry.name, text: readFileSync(abs, 'utf8'), mtimeMs: stat.mtimeMs, absPath: abs })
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
  // Setup restarts dsh-superagent once it resolves the accounts; until then the Source reads nothing.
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

export const name = 'dsh-superagent-obsidian'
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
