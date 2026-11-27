/** Watchdog Source kind: deterministic stall/infrastructure detection over open tickets, shadow-first (CS329A Lab11, Phase 1).
 *
 * The watchdog never creates Triggers or Tickets: it patrols `tickets.open()` on a timer, records incidents in
 * Source-scoped KV, and reports one `watchdog` health entry. Shadow phase (default) records only; nudge phase
 * additionally sends one evidence note per new finding through `engine.note`. See docs/003 for the liveness layer
 * it complements, and the Lab11 SPEC for the calibrated thresholds.
 */
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { record } from '../kv.ts'
import type { Ticket } from '../core/index.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

const ConfigSchema = z.object({
  phase: z.enum(['shadow', 'nudge']).default('shadow'),
  patrolSeconds: z.number().int().min(60).max(3600).default(300),
  turnIdleMinutes: z.number().int().min(5).max(1440).default(30),
  activeOutlierMinutes: z.number().int().min(60).max(43200).default(1000),
  failRun: z.number().int().min(2).max(10).default(3),
}).strict()
export type WatchdogConfig = z.infer<typeof ConfigSchema>

interface WatchdogIncident {
  signature: string
  severity: 'warn' | 'critical'
  firstSeenAt: string
  lastSeenAt: string
  evidence: string[]
  state: 'open' | 'mitigated'
}
const INCIDENTS = record<Record<string, WatchdogIncident>>('watchdog-incidents')

export interface WatchdogFinding { ticketId: string; signature: string; severity: 'warn' | 'critical'; evidence: string[] }

/** Deterministic rules over one open Ticket; ported from the Phase 0 sidecar (Lab11 SPEC §3, calibrated on real history).
 *
 * S1 `stall:turn-idle` — a running assignment whose worker stopped ending turns beyond the calibrated idle window
 * (the worker's own `idleAt`/`deliveredAt` is the turn-level signal; a `waiting`/`ready` handoff is not a stall).
 * S5 `stall:age-outlier` — active duration beyond the historical p99 (calibrated 1000 minutes on the 2026-11 history).
 * L1 `live:executor-fail` — `failRun` consecutive failed reports with the same normalized signature, or a prepare
 * command failure (network/credentials), which the docs/003 retry layer already exhausted.
 */
export function watchdogFindings(ticket: Ticket, now: Date, config: WatchdogConfig): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  if (ticket.ended) return findings
  const active = [...ticket.assignments].reverse().find(a => a.state !== 'ended')
  if (active && active.state === 'running') {
    const lastTurn = active.idleAt ?? active.deliveredAt ?? active.startedAt
    const idle = lastTurn ? (now.getTime() - new Date(lastTurn).getTime()) / 60_000 : Number.POSITIVE_INFINITY
    const dur = active.startedAt ? (now.getTime() - new Date(active.startedAt).getTime()) / 60_000 : 0
    const handoff = active.report?.state === 'waiting' || active.report?.state === 'ready'
    if (!handoff && idle > config.turnIdleMinutes)
      findings.push({ ticketId: ticket.id, signature: 'stall:turn-idle', severity: 'warn',
        evidence: [`idle_min=${Math.round(idle)}`, `active_min=${Math.round(dur)}`] })
    if (!handoff && dur > config.activeOutlierMinutes)
      findings.push({ ticketId: ticket.id, signature: 'stall:age-outlier', severity: 'warn',
        evidence: [`active_min=${Math.round(dur)}`, `calibrated_p99=${config.activeOutlierMinutes}`] })
  }
  const fails = ticket.assignments.filter(a => a.report?.state === 'failed')
  const signatureOf = (a: (typeof fails)[number]) => (a.report?.summary ?? '').slice(0, 60).trim()
  const last = fails[fails.length - 1]
  if (last) {
    const signature = signatureOf(last)
    let run = 0
    for (let i = fails.length - 1; i >= 0 && signatureOf(fails[i]) === signature; i--) run++
    if (run >= config.failRun || signature.startsWith('Error: The prepare command failed'))
      findings.push({ ticketId: ticket.id, signature: 'live:executor-fail', severity: 'critical',
        evidence: [`signature=${signature}`, `run=${run}`] })
  }
  return findings
}

export function nudgeText(finding: WatchdogFinding): string {
  if (finding.signature === 'live:executor-fail')
    return '[watchdog] 该工单连续出现同类失败：请检查基础设施（网络/凭证/配额）或换方法，并报告 blocked。'
  return '[watchdog] 该工单长时间无产出增量：确认没有卡死；若重复同一失败路径，请换方法或报告 blocked。'
}

/** The watchdog may act through exactly two Engine methods; kept narrow on purpose (Lab11 DESIGN §3). */
interface EngineSlice { note(ticketId: string, text: string): unknown; requestStatus(ticketId: string): boolean }

async function watch(ctx: SourceContext, signal: AbortSignal, engine: EngineSlice | undefined): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report('watchdog', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WatchdogConfig>('watchdog')
    if (!config) ctx.report('watchdog', health('paused', 'sourceOff'))
    else {
      try {
        const { flagged, open } = patrol(ctx, config, engine)
        failures = 0
        ctx.report('watchdog', { state: 'ready',
          detail: `open=${open} flagged=${flagged} phase=${config.phase}`, at: new Date().toISOString() })
      } catch (error) {
        failures += 1
        // One failing pass is retried on the next round; three in a row need a person.
        if (!signal.aborted && failures >= 3)
          ctx.report('watchdog', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
    }
    await delay((config?.patrolSeconds ?? 300) * 1000, undefined, { signal }).catch(() => {})
  }
}

function patrol(ctx: SourceContext, config: WatchdogConfig, engine: EngineSlice | undefined): { flagged: number; open: number } {
  const now = new Date()
  const open = ctx.tickets.open()
  const incidents = ctx.state.get(INCIDENTS) ?? {}
  let flagged = 0
  for (const ticket of open) {
    for (const finding of watchdogFindings(ticket, now, config)) {
      const key = `${ticket.id}:${finding.signature}`
      const prev = incidents[key]
      incidents[key] = { signature: finding.signature, severity: finding.severity,
        firstSeenAt: prev?.firstSeenAt ?? now.toISOString(), lastSeenAt: now.toISOString(),
        evidence: finding.evidence, state: 'open' }
      flagged++
      // Shadow records only; nudge sends one evidence note per new finding (cooldown via firstSeen semantics).
      if (config.phase === 'nudge' && engine && prev === undefined)
        engine.note(ticket.id, nudgeText(finding))
    }
  }
  ctx.state.set(INCIDENTS, incidents)
  return { flagged, open: open.length }
}

export const watchdogKind: SourceKind = {
  kind: 'watchdog',
  title: { zh: 'Watchdog 看门狗', en: 'Watchdog' },
  description: {
    zh: '对开放工单做确定性停滞/故障检测；默认影子模式只记录不动作。',
    en: 'Deterministic stall/failure detection over open tickets; shadow mode records without acting by default.' },
  schema: ConfigSchema,
  fields: [
    { key: 'phase', type: 'select', label: { zh: '阶段', en: 'Phase' }, options: [
      { value: 'shadow', label: { zh: '影子（只记录）', en: 'Shadow (record only)' } },
      { value: 'nudge', label: { zh: '提示（允许 nudge）', en: 'Nudge' } }] },
    { key: 'patrolSeconds', type: 'number', advanced: true, min: 60, max: 3600,
      label: { zh: '巡检间隔 / 秒', en: 'Patrol interval / seconds' } },
    { key: 'turnIdleMinutes', type: 'number', advanced: true, min: 5, max: 1440,
      label: { zh: 'turn 空转阈值 / 分钟', en: 'Turn-idle threshold / minutes' } },
    { key: 'activeOutlierMinutes', type: 'number', advanced: true, min: 60, max: 43200,
      label: { zh: '时长离群阈值 / 分钟', en: 'Duration-outlier threshold / minutes' } },
    { key: 'failRun', type: 'number', advanced: true, min: 2, max: 10,
      label: { zh: '失败连击阈值', en: 'Failure streak threshold' } },
  ],
  health: ['watchdog'],
}

export const name = 'dsh-occ-superagent-watchdog'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(watchdogKind), 'watchdog: source kind')
  ctx.effect(() => {
    // The orchestrator service is the Runtime; the watchdog may act through exactly two Engine methods.
    const engine = (ctx.orchestrator as unknown as { engine?: EngineSlice }).engine
    const context = sourceContext(ctx.orchestrator, watchdogKind)
    const controller = new AbortController()
    const running = watch(context, controller.signal, engine)
      .catch((error: unknown) => { context.report('watchdog', health('error', 'pollFailures', { count: '1', error: String(error) })) })
    return async () => { controller.abort(); await running }
  })
}
