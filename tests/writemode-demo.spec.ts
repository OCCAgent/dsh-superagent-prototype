/**
 * 真机 demo：把三种 writeMode 在真实目录里跑一遍，留下能直接用 Obsidian 打开的文件。
 * 输出目录由 DEMO_OUT 决定（默认 /tmp/writemode-demo），幂等，可反复跑。
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { obsidianSend, promoteReply, readSelfWrites } from '../src/sources/obsidian.ts'

const target = process.env.DEMO_OUT ?? '/tmp/writemode-demo'

describe('writeMode 可视化 demo', () => {
  it('生成 reply / draft / direct 三份结果', async () => {
    rmSync(target, { recursive: true, force: true })
    const notes = join(target, '01-选题池')
    mkdirSync(notes, { recursive: true })

    const make = (name: string, head: string) => {
      const abs = join(notes, name)
      writeFileSync(abs, `---\ntask: true\nsource: dsh-writemode-demo\n---\n\n${head}\n`)
      return abs
    }
    const send = (mode: 'reply' | 'draft' | 'direct', abs: string, id: string, text: string) => obsidianSend({} as never, {
      id, channel: { source: 'obsidian', thread: `obsidian:picks:${basename(abs)}`, address: {
        folder: 'picks', note: basename(abs), path: abs, root: target, writeMode: mode, draftsDir: '_dsh/drafts', backupDir: '_dsh/backup' } },
      text,
    } as never)

    const replyNote = make('reply-示例.md', '# 选题：用 Obsidian 当票池入口')
    const draftNote = make('draft-示例.md', '# 选题：飞书工单复用同一契约')
    const directNote = make('direct-示例.md', '# 选题：钉钉群消息也能开票')

    await send('reply', replyNote, 'demo-reply', 'reply 模式：原笔记一行不动，结论写在旁边的 .reply.md。')
    await send('draft', draftNote, 'demo-draft', 'draft 模式：先落在 _dsh/drafts，等你点头再提升为 .reply.md。')
    await send('direct', directNote, 'demo-direct', 'direct 模式：直接追加进原笔记，写前已备份，并登记自写账本防自激循环。')
    const promoted = promoteReply(target, `01-选题池/${basename(draftNote)}`)

    const lines: string[] = []
    const walk = (dir: string, prefix = ''): void => {
      for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (item.isDirectory()) { lines.push(`${prefix}${item.name}/`); walk(join(dir, item.name), `${prefix}  `) }
        else lines.push(`${prefix}${item.name}  (${statSync(join(dir, item.name)).size}B)`)
      }
    }
    walk(target)
    console.log(`\n${lines.join('\n')}\npromote → ${promoted}\nledger → ${JSON.stringify(readSelfWrites(target))}`)

    expect(promoted).toBe('promoted')
    expect(readFileSync(directNote, 'utf8')).toContain('demo-direct')
    expect(readFileSync(draftNote, 'utf8')).not.toContain('demo-draft')
    expect(readFileSync(join(notes, 'reply-示例.reply.md'), 'utf8')).toContain('demo-reply')
    expect(readFileSync(join(notes, 'draft-示例.reply.md'), 'utf8')).toContain('demo-draft')
  })
})
