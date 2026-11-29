/**
 * Today's attention model: the few decisions and exceptions that need a person, what is moving, what is stalled,
 * and what the person has already snoozed or dismissed.
 *
 * Everything here is derived from the Store and its existing views; no Ticket is changed. Snooze and dismiss write only
 * one Today state record keyed by Ticket and action, so a changed Ticket surfaces again.
 */
import { latestReport, ticketStage, type Ticket, type TicketStage } from '../core/index.ts'
import { KV, type TodayState } from '../kv.ts'
import type { Health } from '../sources/host.ts'
import type { SetupProblem } from '../setup.ts'
import type { Store } from './store.ts'
import { newestFirst, snapshot, type Snapshot, type ViewHost } from './views/records.ts'
import { overview, type OverviewView } from './views/overview.ts'
import { preview } from './views/text.ts'
import { ticketRow, type ExecutorLoad } from './views/tickets.ts'
import { reviewProblems, type ReviewProblem } from './review.ts'

/** The person-stage actions a Today card can represent. */
export type TodayKind = Extract<TicketStage, { stage: 'person' }>['action']
export const TODAY_KINDS = ['review', 'answer', 'blocked', 'failed', 'delivery'] as const satisfies readonly TodayKind[]
/** A decision card: one open Ticket action, with its stable key for snooze and dismiss. */
export interface TodayCard {
  key: string
  ticketId: string
  kind: TodayKind
  title: string
  /** The worker's question when it asked one. */
  question?: string
  /** The latest report, delivery error, or other one-line context. */
  detail?: string
  /** The channel to answer in, when the Ticket has one. */
  reply?: { source: string; url: string }
  /** The detail is a failure, which the UI may style as an error. */
  error?: true
  updatedAt: string
  /** Whole minutes since the Ticket last changed; never negative. */
  ageMinutes: number
  state: 'open' | 'snoozed' | 'dismissed'
  until?: string
}
/** A Ticket in motion; `reason` is present only for one in the watch list. */
export interface TodayTicket { ticket: ReturnType<typeof ticketRow>; reason?: 'idle' | 'stalled' }
/** A card the person asked not to see until it changes or its snooze expires. */
export interface TodayIgnored {
  key: string
  ticketId: string
  title: string
  state: 'snoozed' | 'dismissed'
  at: string
  until?: string
}
/** The Today page's response. Decisions are capped at three; the rest are listed under `deferred`. */
export interface TodayView {
  generatedAt: string
  decisions: TodayCard[]
  deferred: TodayCard[]
  exceptions: (OverviewView['problems'][number] | ReviewProblem)[]
  moving: { items: TodayTicket[]; total: number }
  watch: { items: TodayTicket[]; total: number }
  ignored: TodayIgnored[]
  stats: { open: number; decisions: number; exceptions: number; moving: number; watch: number; ignored: number }
}
const CARD_KEY = /^ticket:([^:/]{1,128}):(review|answer|blocked|failed|delivery)$/
const PRIORITY: Record<TodayKind, number> = { failed: 0, blocked: 1, delivery: 2, answer: 3, review: 4 }
const MAX_CARDS = 3
const MAX_TICKETS = 6
const DAY = 86_400_000
const MINUTE = 60_000

/** Stable key of a person-stage card, from its Ticket and action. */
export const todayKey = (ticketId: string, kind: TodayKind): string => `ticket:${ticketId}:${kind}`
/** Parse a card key sent by the panel; `undefined` when it is not a Today key. */
export function parseTodayKey(value: string): { ticketId: string; kind: TodayKind } | undefined {
  const match = CARD_KEY.exec(value)
  return match ? { ticketId: match[1]!, kind: match[2] as TodayKind } : undefined
}
function stateOf(store: Store, card: Pick<TodayCard, 'key' | 'updatedAt'>, now: number): TodayState | undefined {
  const state = store.get(KV.today.state(card.key))
  if (!state) return undefined
  // A dismissal lasts only as long as the Ticket is unchanged; a snooze lasts until its deadline.
  if (state.state === 'dismissed') return card.updatedAt > state.ticketAt ? undefined : state
  return state.until && Date.parse(state.until) > now ? state : undefined
}
function isPerson(ticket: Ticket): boolean { return ticketStage(ticket).stage === 'person' }
function card(ticket: Ticket, kind: TodayKind, now: number, reply?: { source: string; url: string }): TodayCard {
  const stage = ticketStage(ticket) as Extract<TicketStage, { stage: 'person' }>
  const report = latestReport(ticket)
  const question = stage.action === 'answer' ? ticket.attention?.question : undefined
  const detail = stage.action === 'delivery' ? ticket.delivery?.error
    : stage.action === 'answer' ? report?.summary || ticket.attention?.question
    : report?.summary
  return { key: todayKey(ticket.id, kind), ticketId: ticket.id, kind, title: ticket.title,
    ...question ? { question: preview(question, 400) } : {},
    ...detail ? { detail: preview(detail, 240) } : {},
    ...reply ? { reply } : {},
    ...stage.action === 'failed' || stage.action === 'delivery' ? { error: true as const } : {},
    updatedAt: ticket.updatedAt, ageMinutes: Math.max(0, Math.floor((now - Date.parse(ticket.updatedAt)) / MINUTE)),
    state: 'open' }
}
function group(store: Store, view: Snapshot, tickets: Ticket[], now: number) {
  const active: TodayCard[] = []
  const hidden: TodayIgnored[] = []
  for (const item of tickets.filter(isPerson)) {
    const kind = (ticketStage(item) as Extract<TicketStage, { stage: 'person' }>).action
    const row = ticketRow(view, item)
    const current = card(item, kind, now, row.reply)
    const state = stateOf(store, current, now)
    if (state) {
      hidden.push({ key: current.key, ticketId: current.ticketId, title: current.title, state: state.state, at: state.at,
        ...state.until ? { until: state.until } : {} })
      continue
    }
    active.push(current)
  }
  active.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.updatedAt.localeCompare(b.updatedAt))
  return { active, hidden }
}
function movingOrWatch(view: Snapshot, tickets: Ticket[], now: number) {
  const moving: TodayTicket[] = [], watch: TodayTicket[] = []
  for (const ticket of tickets) {
    const stage = ticketStage(ticket)
    if (stage.stage === 'person' || stage.stage === 'ended') continue
    const item: TodayTicket = { ticket: ticketRow(view, ticket) }
    if (stage.stage === 'idle' || now - Date.parse(ticket.updatedAt) >= DAY) watch.push({ ...item, reason: stage.stage === 'idle' ? 'idle' : 'stalled' })
    else moving.push(item)
  }
  return { moving, watch }
}
/**
 * Build the Today view for one request.
 * @param host - Store, Sources and channel links used by the existing Ticket views.
 * @param health - Current part health, shown as exceptions exactly as the Overview shows it.
 * @param policyVersionValue - Current Policy version, passed through to the Overview's problems.
 * @param load - Executor slots, passed through to the Overview's problems.
 * @param setup - The setup problem, if any, passed through to the Overview's problems.
 * @param now - Clock used for ages and snooze expiry; defaults to the request time.
 */
export function today(host: ViewHost, health: Record<string, Health>, policyVersionValue: string, load: ExecutorLoad,
  setup?: SetupProblem, now = Date.now()): TodayView {
  const view = snapshot(host)
  const base = overview(host, health, policyVersionValue, load, setup)
  const open = host.store.tickets.open().sort(newestFirst)
  const { active, hidden } = group(host.store, view, open, now)
  const { moving: allMoving, watch: allWatch } = movingOrWatch(view, open, now)
  const exceptions = [...base.problems, ...reviewProblems(host.store)]
  return {
    generatedAt: new Date(now).toISOString(),
    decisions: active.slice(0, MAX_CARDS),
    deferred: active.slice(MAX_CARDS),
    exceptions,
    moving: { items: allMoving.slice(0, MAX_TICKETS), total: allMoving.length },
    watch: { items: allWatch.slice(0, MAX_TICKETS), total: allWatch.length },
    ignored: hidden,
    stats: { open: open.length, decisions: active.length, exceptions: exceptions.length, moving: allMoving.length,
      watch: allWatch.length, ignored: hidden.length },
  }
}
function current(store: Store, key: string): { ticket: Ticket; kind: TodayKind } | undefined {
  const parsed = parseTodayKey(key)
  const ticket = parsed && store.tickets.get(parsed.ticketId)
  if (!parsed || !ticket) return undefined
  const stage = ticketStage(ticket)
  return stage.stage === 'person' && stage.action === parsed.kind ? { ticket, kind: parsed.kind } : undefined
}
/** Snooze one card for `minutes`; returns the new state, or `undefined` when the key no longer names an open card. */
export function snoozeToday(store: Store, key: string, minutes: number, now = Date.now()): TodayState | undefined {
  const card = current(store, key)
  if (!card) return undefined
  const at = new Date(now).toISOString(), until = new Date(now + minutes * MINUTE).toISOString()
  const state: TodayState = { state: 'snoozed', at, until, ticketAt: card.ticket.updatedAt }
  store.set(KV.today.state(key), state)
  return state
}
/** Dismiss one card until its Ticket changes; returns the new state, or `undefined` when the key no longer names an open card. */
export function dismissToday(store: Store, key: string, now = Date.now()): TodayState | undefined {
  const card = current(store, key)
  if (!card) return undefined
  const state: TodayState = { state: 'dismissed', at: new Date(now).toISOString(), ticketAt: card.ticket.updatedAt }
  store.set(KV.today.state(key), state)
  return state
}
/** Remove a snooze or dismissal; `false` when the key is not a Today card key. */
export function restoreToday(store: Store, key: string): boolean {
  if (!current(store, key)) return false
  store.delete(KV.today.state(key))
  return true
}
