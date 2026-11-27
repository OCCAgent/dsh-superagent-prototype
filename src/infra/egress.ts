/**
 * Destination allow-list for the Feishu calls a Ticket's worker makes.
 * Each Ticket directory carries the chats, users and messages its Mandate came from; the `lark-cli` shim checks every
 * send and reply against that file, refuses anything else, and appends a receipt to a per-Ticket ledger. The check runs
 * per call, so a destination cannot be swapped after acceptance. Like the other command shims this is a guardrail for the
 * worker environment, not an OS-level boundary: an absolute path to a lark-cli configuration still runs.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ChannelRef } from '../core/index.ts'

export const EGRESS_DIRECTORY = '.dsh-occ-superagent'
export const EGRESS_POLICY = 'destinations.json'
export const EGRESS_LEDGER = 'egress.jsonl'
export const EGRESS_GUARD = 'lark-egress.mjs'

/**
 * The destinations one Ticket may write to. `chats` and `users` come from the Channels the Ticket was accepted from;
 * `messages` are the messages it may reply to. An empty list is a Ticket that may not send at all.
 */
export interface DestinationPolicy {
  ticket: string
  chats: string[]
  users: string[]
  messages: string[]
  at: string
}

export const egressDirectory = (directory: string): string => join(directory, EGRESS_DIRECTORY)
export const policyFile = (directory: string): string => join(egressDirectory(directory), EGRESS_POLICY)
export const ledgerFile = (directory: string): string => join(egressDirectory(directory), EGRESS_LEDGER)

/**
 * Builds the policy of a Ticket from the Channels it was accepted from. Only Feishu Channels contribute: a Ticket that
 * started in another Source has no Feishu destination in its Mandate, so its worker cannot send to Feishu at all.
 */
export function destinationsOf(ticket: string, channels: readonly ChannelRef[], at = new Date().toISOString()): DestinationPolicy {
  const chats = new Set<string>(), users = new Set<string>(), messages = new Set<string>()
  for (const channel of channels) {
    if (channel.source !== 'feishu') continue
    const { address } = channel
    const chat = address.chatId ?? address.chat, user = address.userId ?? address.openId, message = address.messageId
    if (chat) chats.add(chat)
    if (user) users.add(user)
    if (message) messages.add(message)
  }
  return { ticket, chats: [...chats].sort(), users: [...users].sort(), messages: [...messages].sort(), at }
}

/** Writes the policy into the Ticket directory, where the guard finds it from the worker's working directory. */
export async function writeDestinations(directory: string, policy: DestinationPolicy): Promise<void> {
  await mkdir(egressDirectory(directory), { recursive: true })
  await writeFile(policyFile(directory), `${JSON.stringify(policy, null, 2)}\n`, { mode: 0o644 })
}

/**
 * The guard the `lark-cli` shim runs before the real CLI. It is plain JavaScript because it runs in the worker's shell,
 * outside the TypeScript build: it finds the nearest Ticket directory, decides the call, appends a receipt without
 * message text, and only then execs the real CLI.
 */
export const EGRESS_GUARD_SOURCE = `#!/usr/bin/env node
// Written by dsh-occ-superagent on every start; edits are lost.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const [cli, ...args] = process.argv.slice(2)
const flag = names => {
  for (const name of names) for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (word === name) return args[index + 1]
    if (word.startsWith(name + '=')) return word.slice(name.length + 1)
  }
  return undefined
}
const find = () => {
  let directory = process.cwd()
  for (let depth = 0; depth < 64; depth++) {
    try {
      const text = readFileSync(join(directory, '${EGRESS_DIRECTORY}', '${EGRESS_POLICY}'), 'utf8')
      return { directory, policy: JSON.parse(text) }
    } catch {}
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
  return undefined
}
const decide = () => {
  const [group, command] = args
  if (group !== 'im') return { action: 'other', allowed: true }
  if (command === '+messages-send') {
    const target = flag(['--chat-id', '--user-id', '--open-id'])
    return target ? { action: 'send', target } : { action: 'send', allowed: false, reason: 'a send must name --chat-id, --user-id or --open-id' }
  }
  if (command === '+messages-reply' || command === '+messages-edit') {
    const target = flag(['--message-id'])
    return target ? { action: 'reply', target } : { action: 'reply', allowed: false, reason: 'a reply must name --message-id' }
  }
  if (command === '+chat-create' || (command === 'chats' && args[2] === 'create')) return { action: 'create-chat', allowed: false, reason: 'creating a chat is not a destination of this Ticket' }
  return { action: 'other', allowed: true }
}
const found = find()
const decision = decide()
if (found && decision.action !== 'other') {
  const { policy } = found
  const permitted = decision.action === 'send' ? policy.chats.includes(decision.target) || policy.users.includes(decision.target)
    : decision.action === 'reply' ? policy.messages.includes(decision.target) : false
  if (!permitted) {
    const reason = decision.reason ?? (decision.action === 'send' ? 'destination is not in this Ticket\\'s allow-list' : 'message is not one this Ticket may reply to')
    const known = [...policy.chats, ...policy.users].join(', ') || 'none'
    try {
      appendFileSync(join(found.directory, '${EGRESS_DIRECTORY}', '${EGRESS_LEDGER}'), JSON.stringify({ at: new Date().toISOString(), ticket: policy.ticket, action: decision.action, target: decision.target, allowed: false, reason }) + '\\n')
    } catch {}
    console.error('lark-cli: refused ' + decision.action + ' to ' + (decision.target ?? 'an unnamed destination') + ': ' + reason + ' (allowed: ' + known + ').')
    process.exit(1)
  }
  try {
    appendFileSync(join(found.directory, '${EGRESS_DIRECTORY}', '${EGRESS_LEDGER}'), JSON.stringify({ at: new Date().toISOString(), ticket: policy.ticket, action: decision.action, target: decision.target, allowed: true }) + '\\n')
  } catch {}
}
const child = spawn(cli, args, { stdio: 'inherit', env: process.env })
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1) })
`
