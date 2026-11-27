/** Obsidian Source tests: note translation, folder polls and snapshots, replies, thread context, plugin registration. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, key, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { apply as applyObsidian, obsidianKind, obsidianSend, obsidianTrigger, pollFolders, replyPathFor } from '../src/sources/obsidian.ts'

function vault(): string {
  return mkdtempSync(join(tmpdir(), 'obsidian-vault-'))
}

function host(overrides: Partial<SourceContextDeps> = {}, folders: { id: string; path: string; listen?: 'tasks' | 'all' }[] = []) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'obsidian-')), 'db.sqlite'))
  const settings = SettingsSchema.parse({
    policy: { sources: { obsidian: { allowed: [{ id: 'alice', name: 'Alice' }] } } },
    eval: { mode: 'auto' },
    sources: { obsidian: { enabled: true, config: { folders: folders.map(folder => ({ id: folder.id, path: folder.path, listen: folder.listen ?? 'tasks' })), pollSeconds: 10 } } },
  })
  store.saveSettings(settings)
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(obsidianKind)
  const deployment = testDeployment()
  const assessor = { request: vi.fn(async () => {}) }
  const executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const value = { ...parts, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) }
  const context = sourceContextOf(parts, obsidianKind)
  return { ...value, ...context, store, engine, receive, health: board.all, config: settings.sources.obsidian!.config as never }
}

afterEach(() => { vi.restoreAllMocks() })

describe('obsidianTrigger', () => {
  const note = (over: Partial<Parameters<typeof obsidianTrigger>[0]> = {}) =>
    obsidianTrigger({ folder: 'inbox', path: '需求.md', text: '---\ntask: true\nauthor: Alice\n---\n\n帮我整理这段材料。', mtimeMs: 1_700_000_000_000, absPath: '/tmp/vault/需求.md', ...over })

  it('maps a note onto a stable Trigger on the note\'s Thread, with the author as the actor', () => {
    const trigger = note()
    expect(trigger.id).toBe(key('obsidian', 'inbox/需求.md', '1700000000000'))
    expect(trigger).toMatchObject({ source: 'obsidian', threads: [{ source: 'obsidian', id: 'inbox:需求.md' }],
      actor: { source: 'obsidian', id: 'Alice' }, human: true, addressed: 'direct', at: '2023-11-14T22:13:20.000Z',
      channel: { source: 'obsidian', thread: 'obsidian:inbox:需求.md', address: { folder: 'inbox', note: '需求.md', path: '/tmp/vault/需求.md' } },
      meta: { folder: 'inbox', note: '需求.md', path: '/tmp/vault/需求.md', task: true, author: 'Alice' } })
    expect(trigger.url).toContain('obsidian://open?path=')
    // Equal inputs produce the same id; a new mtime is a new Trigger on the same Thread.
    expect(note().id).toBe(trigger.id)
    expect(note({ mtimeMs: 1_700_000_000_001 }).id).not.toBe(trigger.id)
    expect(note({ mtimeMs: 1_700_000_000_001 }).threads[0]!.id).toBe(trigger.threads[0]!.id)
  })

  it('marks @superagent mentions as addressed, and plain notes as not addressed', () => {
    expect(note({ text: '请 @superagent 总结一下这章。' }).addressed).toBe('direct')
    expect(note({ text: '随手记：今天读了第三章。' }).addressed).toBeUndefined()
    expect(note({ text: '随手记：今天读了第三章。' }).meta.task).toBe(false)
  })

  it('defaults the actor to obsidian when the note names no author', () => {
    expect(note({ text: '---\ntask: true\n---\n\n内容' }).actor).toEqual({ source: 'obsidian', id: 'obsidian' })
  })
})

describe('pollFolders', () => {
  it('takes in new notes once, excludes reply files and hidden files, and moves the snapshot after them', async () => {
    const dir = vault()
    const h = host({}, [{ id: 'inbox', path: dir }])
    writeFileSync(join(dir, 'a.md'), '---\ntask: true\nauthor: Alice\n---\n\n第一个任务')
    writeFileSync(join(dir, 'b.md'), '随手记：不是任务')
    writeFileSync(join(dir, 'a.reply.md'), '<!-- dsh-reply:m1 -->\n\n已处理')
    writeFileSync(join(dir, '.hidden.md'), '隐藏')
    writeFileSync(join(dir, 'c.txt'), '不是笔记')

    const first = await pollFolders(h, h.config, new AbortController().signal)
    expect(first).toEqual({ watched: 1, changed: 2, missing: [] })
    expect(await h.receive.mock.results[0]!.value).toBe('stored')
    // A plain note in a tasks folder is listened to but observed by nobody: it is stored, yet it never becomes a candidate.
    expect(await h.receive.mock.results[1]!.value).toBe('stored')
    expect(h.receive).toHaveBeenCalledTimes(2)
    const snapshot = h.store.get(KV.obsidian.snapshot('inbox'))!
    expect(Object.keys(snapshot).sort()).toEqual(['a.md', 'b.md'])
    const plainId = key('obsidian', 'inbox/b.md', String(snapshot['b.md']!.mtimeMs))
    expect(h.engine.candidate(key('obsidian', 'inbox/a.md', String(snapshot['a.md']!.mtimeMs)))?.strength).toBe('explicit')
    expect(h.engine.candidate(plainId)).toBeUndefined()

    // An unchanged folder makes no round-trip through the Engine.
    const second = await pollFolders(h, h.config, new AbortController().signal)
    expect(second.changed).toBe(0)
    expect(h.receive).toHaveBeenCalledTimes(2)

    // A changed note is a new Trigger on the same Thread; a reply file never triggers.
    utimesSync(join(dir, 'a.md'), new Date(), new Date())
    writeFileSync(join(dir, 'a.md'), '---\ntask: true\nauthor: Alice\n---\n\n第一个任务（补充了要求）')
    const third = await pollFolders(h, h.config, new AbortController().signal)
    expect(third.changed).toBe(1)
    expect(h.receive).toHaveBeenCalledTimes(3)
    const stored = await h.receive.mock.results[2]!.value
    expect(stored).toBe('stored')
    expect(h.store.threads.get('obsidian:inbox:a.md')).toBeDefined()
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps working when one folder is missing, and answers an abort by throwing', async () => {
    const dir = vault()
    const h = host({}, [{ id: 'inbox', path: dir }, { id: 'ghost', path: join(dir, 'nope') }])
    writeFileSync(join(dir, 'a.md'), '---\ntask: true\n---\n\n任务')
    const round = await pollFolders(h, h.config, new AbortController().signal)
    expect(round).toEqual({ watched: 1, changed: 1, missing: ['ghost'] })

    const controller = new AbortController()
    controller.abort()
    await expect(pollFolders(h, h.config, controller.signal)).rejects.toThrow('stopped during the read')
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('in an all folder an unaddressed note is observed, so the admission table decides it', async () => {
    const dir = vault()
    const h = host({}, [{ id: 'daily', path: dir, listen: 'all' }])
    writeFileSync(join(dir, 'd.md'), '随手记')
    const round = await pollFolders(h, h.config, new AbortController().signal)
    expect(round.changed).toBe(1)
    // Alice is allowed and the note is in an observed folder, but the note does not address the agent:
    // it is listed unaddressed, so it does not create an explicit request.
    const result = await h.receive.mock.results[0]!.value
    expect(['stored', 'filtered']).toContain(result)
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('obsidianSend', () => {
  const message = (id: string, path: string, text = '好的，已经整理成笔记结构。'): OutboundMessage =>
    ({ id, channel: { source: 'obsidian', thread: `obsidian:inbox:${path.split('/').at(-1)}`, address: { folder: 'inbox', note: path.split('/').at(-1)!, path } },
      text, kind: 'reply' })

  it('appends one block per message id to the reply file, idempotently', async () => {
    const dir = vault()
    const note = join(dir, 'a.md')
    writeFileSync(note, '---\ntask: true\n---\n\n任务')
    expect(await obsidianSend({ commands: undefined as never }, message('m1', note))).toBe('sent')
    const reply = replyPathFor(note)
    expect(existsSync(reply)).toBe(true)
    const first = (await import('node:fs')).readFileSync(reply, 'utf8')
    expect(first).toContain('<!-- dsh-reply:m1 -->')
    // A retried send with the same message id writes nothing new.
    expect(await obsidianSend({ commands: undefined as never }, message('m1', note))).toBe('sent')
    expect((await import('node:fs')).readFileSync(reply, 'utf8')).toBe(first)
    // A different message id appends a second block.
    expect(await obsidianSend({ commands: undefined as never }, message('m2', note, '第二条回复'))).toBe('sent')
    const grown = (await import('node:fs')).readFileSync(reply, 'utf8')
    expect(grown).toContain('<!-- dsh-reply:m2 -->')
    expect(grown).toContain('第二条回复')
    expect(grown.length).toBeGreaterThan(first.length)
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers gone when the note no longer exists', async () => {
    expect(await obsidianSend({ commands: undefined as never }, message('m3', join(vault(), 'gone.md')))).toBe('gone')
  })
})

describe('threadContext and environment', () => {
  it('reads the note and the reply file as the Thread context, and names the note as its own message', async () => {
    const dir = vault()
    const h = host({}, [{ id: 'inbox', path: dir }])
    const note = join(dir, 'a.md')
    writeFileSync(note, '---\ntask: true\nauthor: Alice\n---\n\n任务正文')
    writeFileSync(replyPathFor(note), '<!-- dsh-reply:m1 -->\n\n已完成')
    await pollFolders(h, h.config, new AbortController().signal)
    const trigger = h.receive.mock.calls[0]![0] as Trigger
    expect(trigger).toBeDefined()
    const context = h.sources.threadContext(trigger)!
    expect(context.messageId).toBe('a.md')
    const part = await context.read(h.commands, 'thread', undefined)
    expect(part.messages).toHaveLength(2)
    expect(part.messages[0]).toMatchObject({ id: 'a.md', from: 'Alice' })
    expect(part.messages[1]).toMatchObject({ id: 'a.reply.md', from: 'dsh-occ-superagent', bot: true })
    expect(part.messages[0]!.text).toContain('任务正文')
    h.store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('declares the executor variables and fills them from the Trigger', () => {
    const trigger = obsidianTrigger({ folder: 'inbox', path: '需求.md', text: '---\ntask: true\n---\n\n内容', mtimeMs: 1, absPath: '/tmp/vault/需求.md' })
    const values = obsidianKind.environment!.values({ deployment: testDeployment(), config: obsidianKind.schema.parse({}), trigger })
    expect(values).toEqual({ DSH_SUPERAGENT_OBSIDIAN_FOLDER: 'inbox', DSH_SUPERAGENT_OBSIDIAN_NOTE: '需求.md', DSH_SUPERAGENT_OBSIDIAN_PATH: '/tmp/vault/需求.md' })
    const foreign = obsidianKind.environment!.values({ deployment: testDeployment(), config: obsidianKind.schema.parse({}), trigger: undefined })
    expect(foreign).toEqual({ DSH_SUPERAGENT_OBSIDIAN_FOLDER: '', DSH_SUPERAGENT_OBSIDIAN_NOTE: '', DSH_SUPERAGENT_OBSIDIAN_PATH: '' })
    expect(obsidianKind.environment!.variables.map(variable => variable.key)).toEqual([
      'DSH_SUPERAGENT_OBSIDIAN_FOLDER', 'DSH_SUPERAGENT_OBSIDIAN_NOTE', 'DSH_SUPERAGENT_OBSIDIAN_PATH'])
  })
})

describe('policy and plugin', () => {
  it('lists an admission row per folder with the cells its listen mode allows', () => {
    const config = obsidianKind.schema.parse({ folders: [{ id: 'inbox', path: '/tmp/vault', listen: 'tasks' }, { id: 'daily', path: '/tmp/daily', listen: 'all' }] })
    const rows = obsidianKind.policy!.rows!(config)
    expect(rows.map(row => row.id)).toEqual(['inbox', 'daily'])
    expect(rows[0]!.cells).toEqual({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
    expect(rows[1]!.cells).toEqual({ listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true })
  })

  it('registers its kind, reports setupPending while setup waits, and unregisters on disposal', async () => {
    const run = async (overrides: Partial<SourceContextDeps> = {}) => {
      const value = host(overrides)
      // A fresh registry and board so the plugin's own registration and health show, separate from the fixture's.
      const board = new HealthBoard()
      const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
      const disposers: (() => unknown)[] = []
      applyObsidian({ orchestrator: { sources, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf({ ...value, sources }, kind) },
        effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      await vi.waitFor(() => expect(sources.kind('obsidian')).toBeDefined())
      await vi.waitFor(() => expect(board.all.obsidian).toBeDefined())
      const registered = sources.kind('obsidian')
      const health = { ...board.all }
      for (const dispose of disposers) await dispose()
      return { registered, unregistered: sources.kind('obsidian'), health }
    }
    const waiting = await run({ configured: () => false })
    expect(waiting.registered).toBe(obsidianKind)
    expect(waiting.health.obsidian).toEqual({ state: 'paused', detail: 'Waiting for the deployment check', code: 'setupPending' })
    // After disposal the kind is unregistered and its health entries are released.
    const stopped = await run()
    expect(stopped.registered).toBe(obsidianKind)
    expect(stopped.unregistered).toBeUndefined()
  })
})
