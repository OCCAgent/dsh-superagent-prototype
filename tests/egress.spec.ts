import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { destinationsOf, ledgerFile, writeDestinations, type DestinationPolicy } from '../src/infra/egress.ts'
import { workerBin, writeEnvironment } from '../src/infra/environment.ts'
import type { ChannelRef } from '../src/core/index.ts'
import { testDeployment } from './fixtures/deployment.ts'

// Each case starts node twice (the guard and the CLI); under a parallel suite that exceeds the 5 s default.
vi.setConfig({ testTimeout: 45_000 })

const exec = promisify(execFile)
let dir: string
let ticket: string
const policy = (overrides: Partial<DestinationPolicy> = {}): DestinationPolicy => ({ ticket: 't1', chats: ['oc_allowed'], users: [], messages: ['om_allowed'], at: '2026-11-12T00:00:00.000Z', ...overrides })
const run = (args: string[], cwd = ticket) => exec(join(workerBin(dir), 'lark-cli'), args, { cwd, timeout: 20_000 })
const ledger = (): { allowed: boolean; action: string; target?: string; reason?: string }[] =>
  readFileSync(ledgerFile(ticket), 'utf8').trim().split('\n').map(line => JSON.parse(line) as never)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'egress-'))
  ticket = join(dir, 'ticket')
  mkdirSync(ticket)
  const cli = join(dir, 'lark-bot')
  writeFileSync(cli, '#!/bin/sh\necho "lark $@"\n')
  chmodSync(cli, 0o755)
  await writeEnvironment(testDeployment({ stateDir: dir, feishu: { ...testDeployment().feishu!, cli } }), [])
  await writeDestinations(ticket, policy())
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('destination policy', () => {
  it('takes only Feishu Channels, deduplicated', () => {
    const channels: ChannelRef[] = [
      { source: 'feishu', thread: 'feishu:oc_a:om_1', address: { chatId: 'oc_a', messageId: 'om_1', userId: 'ou_1' } },
      { source: 'feishu', thread: 'feishu:oc_a:om_2', address: { chatId: 'oc_a', messageId: 'om_2' } },
      { source: 'wecom', thread: 'wecom:group:g1', address: { chat: 'g1', message: 'm1' } },
    ]
    expect(destinationsOf('t1', channels, '2026-11-12T00:00:00.000Z')).toEqual({ ticket: 't1', chats: ['oc_a'], users: ['ou_1'], messages: ['om_1', 'om_2'], at: '2026-11-12T00:00:00.000Z' })
  })
})

describe('lark-cli guard', () => {
  it('lets a send to the Ticket\'s own chat through and records it', async () => {
    const { stdout } = await run(['im', '+messages-send', '--chat-id', 'oc_allowed', '--text', 'hi'])
    expect(stdout.trim()).toBe('lark im +messages-send --chat-id oc_allowed --text hi')
    expect(ledger()).toEqual([expect.objectContaining({ action: 'send', target: 'oc_allowed', allowed: true })])
  })
  it('refuses a send to another chat, names the allow-list, and records the refusal', async () => {
    await expect(run(['im', '+messages-send', '--chat-id', 'oc_other', '--text', 'hi'])).rejects.toMatchObject({ code: 1 })
    const failure = await run(['im', '+messages-send', '--chat-id', 'oc_other', '--text', 'hi']).catch(error => error as { stderr: string })
    expect(failure.stderr).toContain('refused send to oc_other')
    expect(failure.stderr).toContain('allowed: oc_allowed')
    expect(ledger().every(entry => !entry.allowed && entry.target === 'oc_other')).toBe(true)
  })
  it('checks replies by message id and refuses replies to other messages', async () => {
    await expect(run(['im', '+messages-reply', '--message-id', 'om_allowed', '--text', 'ok'])).resolves.toMatchObject({ stdout: expect.stringContaining('om_allowed') })
    await expect(run(['im', '+messages-reply', '--message-id', 'om_other', '--text', 'ok'])).rejects.toMatchObject({ code: 1 })
  })
  it('refuses creating a chat and sends that name no destination', async () => {
    await expect(run(['im', 'chats', 'create', '--name', 'new'])).rejects.toMatchObject({ code: 1 })
    await expect(run(['im', '+chat-create', '--name', 'new'])).rejects.toMatchObject({ code: 1 })
  })
  it('leaves other commands alone and does not record them', async () => {
    const { stdout } = await run(['im', '+chat-list'])
    expect(stdout.trim()).toBe('lark im +chat-list')
    expect(() => readFileSync(ledgerFile(ticket))).toThrow()
  })
  it('allows calls outside a Ticket directory, such as the host\'s own', async () => {
    await expect(run(['im', '+messages-send', '--chat-id', 'oc_other', '--text', 'hi'], dir)).resolves.toMatchObject({ stdout: expect.stringContaining('oc_other') })
  })
})
