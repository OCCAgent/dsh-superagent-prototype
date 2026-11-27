/**
 * writeMode 三态验证：reply / draft / direct。
 * 真机（APFS）跑，断言的是"文件最后长什么样"，不是函数返回值。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { obsidianSend, obsidianTrigger, promoteReply, readSelfWrites, replyPathFor, sha1 } from '../src/sources/obsidian.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** 建一个假 vault，返回 notes 目录与根。 */
function vault(): { root: string; notes: string } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-writemode-'))
  roots.push(root)
  const notes = join(root, 'notes')
  mkdirSync(notes, { recursive: true })
  return { root, notes }
}

type Mode = 'reply' | 'draft' | 'direct'
const send = (opts: { root: string; path: string; mode?: Mode; id: string; text: string; draftsDir?: string; backupDir?: string }) =>
  obsidianSend({} as never, {
    id: opts.id,
    channel: { source: 'obsidian', thread: 'obsidian:f:x', address: {
      folder: 'f', note: basename(opts.path), path: opts.path, root: opts.root,
      writeMode: opts.mode ?? 'reply', draftsDir: opts.draftsDir ?? '_dsh/drafts', backupDir: opts.backupDir ?? '_dsh/backup',
    } },
    text: opts.text,
  } as never)

describe('writeMode=reply（默认行为不变）', () => {
  it('只写 .reply.md，原笔记一个字节都不动', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, '---\ntask: true\n---\n原笔记\n')
    const before = readFileSync(note, 'utf8')
    expect(await send({ root, path: note, id: 'm1', text: '第一条回复' })).toBe('sent')
    const reply = readFileSync(replyPathFor(note), 'utf8')
    expect(reply).toContain('<!-- dsh-reply:m1 -->')
    expect(reply).toContain('第一条回复')
    expect(readFileSync(note, 'utf8')).toBe(before)
    expect(readdirSync(notes).sort()).toEqual(['task.md', 'task.reply.md'])
  })

  it('同一个 message id 再发一次不重复追加', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await send({ root, path: note, id: 'm1', text: 'hi' })
    const once = readFileSync(replyPathFor(note), 'utf8')
    await send({ root, path: note, id: 'm1', text: 'hi' })
    expect(readFileSync(replyPathFor(note), 'utf8')).toBe(once)
  })

  it('笔记被删掉时返回 gone，而不是造一个孤儿 reply 文件', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'gone.md')
    expect(await send({ root, path: note, id: 'm1', text: 'hi' })).toBe('gone')
    expect(existsSync(replyPathFor(note))).toBe(false)
  })
})

describe('writeMode=draft（先落草稿，人确认再提升）', () => {
  it('笔记旁边不出现任何东西，草稿落在 _dsh/drafts 下', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await send({ root, path: note, mode: 'draft', id: 'm1', text: '草稿内容' })
    expect(readdirSync(notes)).toEqual(['task.md'])
    const draft = join(root, '_dsh/drafts/notes/task.reply.md')
    expect(readFileSync(draft, 'utf8')).toContain('草稿内容')
  })

  it('promoteReply 提升为笔记旁的 reply，二次提升报 missing，已有目标且不允许覆盖报 exists', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await send({ root, path: note, mode: 'draft', id: 'm1', text: '待确认' })
    expect(promoteReply(root, 'notes/task.md')).toBe('promoted')
    expect(readFileSync(join(notes, 'task.reply.md'), 'utf8')).toContain('待确认')
    expect(promoteReply(root, 'notes/task.md')).toBe('missing')
    await send({ root, path: note, mode: 'draft', id: 'm2', text: '第二轮' })
    expect(promoteReply(root, 'notes/task.md')).toBe('exists')
    expect(promoteReply(root, 'notes/task.md', { overwrite: true })).toBe('promoted')
    expect(readFileSync(join(notes, 'task.reply.md'), 'utf8')).toContain('第二轮')
  })
})

describe('writeMode=direct（追加进原笔记 + 备份 + 自写账本）', () => {
  it('写前备份原文，追加带幂等标记，并在 selfwrites 记录内容哈希', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, '---\ntask: true\n---\n原笔记\n')
    const before = readFileSync(note, 'utf8')
    await send({ root, path: note, mode: 'direct', id: 'm1', text: '直接改' })
    const after = readFileSync(note, 'utf8')
    expect(after).toContain(before.trimEnd())
    expect(after).toContain('<!-- dsh-reply:m1 -->')
    expect(after).toContain('直接改')

    const backups = readdirSync(join(root, '_dsh/backup'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(root, '_dsh/backup', backups[0], 'notes/task.md'), 'utf8')).toBe(before)

    const ledger = readSelfWrites(root)
    expect(ledger['notes/task.md']).toBe(sha1(after))
    // 轮询判据 selfWrites[name] === sha1(text) 成立 → 视为自己写的，不产生新 Trigger
    expect(ledger['notes/task.md']).toBe(sha1(readFileSync(note, 'utf8')))
  })

  it('同一 id 重发不再追加，也不会多备份一次', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await send({ root, path: note, mode: 'direct', id: 'm1', text: '一次' })
    const size = statSync(note).size
    await send({ root, path: note, mode: 'direct', id: 'm1', text: '一次' })
    expect(statSync(note).size).toBe(size)
    expect(readdirSync(join(root, '_dsh/backup'))).toHaveLength(1)
  })

  it('用户之后真的改了笔记，哈希对不上 → 应当重新触发', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await send({ root, path: note, mode: 'direct', id: 'm1', text: '一次' })
    writeFileSync(note, `${readFileSync(note, 'utf8')}\n用户补了一句\n`)
    expect(readSelfWrites(root)['notes/task.md']).not.toBe(sha1(readFileSync(note, 'utf8')))
  })
})

describe('路径守卫（写入侧）', () => {
  it('draftsDir 想逃出 vault 直接被拒', async () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, 'x\n')
    await expect(send({ root, path: note, mode: 'draft', draftsDir: '../escape', id: 'm1', text: 'x' })).rejects.toThrow()
    expect(existsSync(join(root, 'escape'))).toBe(false)
  })

  it('大小写变体落到磁盘真实拼写，不产生第二个 reply 文件（APFS）', async () => {
    const { root, notes } = vault()
    writeFileSync(join(notes, 'task.md'), 'x\n')
    writeFileSync(join(notes, 'task.reply.md'), '既有回复\n')
    await send({ root, path: join(notes, 'TASK.md'), id: 'm1', text: '新回复' })
    const replies = readdirSync(notes).filter(name => name.endsWith('.reply.md'))
    expect(replies).toEqual(['task.reply.md'])
    expect(readFileSync(join(notes, 'task.reply.md'), 'utf8')).toContain('新回复')
  })

  it('Unicode NFD/NFC 变体命中同一文件，不重复新建（APFS 归一化）', async () => {
    const { root, notes } = vault()
    const nfc = 'caf\u00e9.md'; const nfd = 'cafe\u0301.md'
    writeFileSync(join(notes, nfc), 'x\n')
    writeFileSync(join(notes, 'caf\u00e9.reply.md'), '既有\n')
    await send({ root, path: join(notes, nfd), id: 'm1', text: '新回复' })
    const replies = readdirSync(notes).filter(name => name.endsWith('.reply.md'))
    expect(replies).toHaveLength(1)
    expect(readFileSync(join(notes, replies[0]), 'utf8')).toContain('新回复')
  })
})

describe('Trigger 携带回写上下文', () => {
  it('address 里带 root / writeMode，send 端不必再读配置', () => {
    const { root, notes } = vault()
    const note = join(notes, 'task.md'); writeFileSync(note, '---\ntask: true\n---\n')
    const trigger = obsidianTrigger({ folder: 'f', path: 'task.md', text: '---\ntask: true\n---\n', mtimeMs: 1, absPath: note },
      { root, writeMode: 'draft', draftsDir: '_dsh/drafts' })
    expect(trigger.channel.address).toMatchObject({ root, writeMode: 'draft', draftsDir: '_dsh/drafts', path: note })
  })
})
