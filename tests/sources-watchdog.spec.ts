/** Watchdog rules unit tests (CS329A Lab11 Phase 1, ported from the calibrated Python sidecar). */
import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { nudgeText, watchdogFindings, type WatchdogConfig } from '../src/sources/watchdog.ts'

const BASE = new Date('2026-11-19T12:00:00Z')
const min = (n: number) => new Date(BASE.getTime() + n * 60_000).toISOString()
const config = (): WatchdogConfig => ({ phase: 'shadow', patrolSeconds: 300, turnIdleMinutes: 30,
  activeOutlierMinutes: 1000, failRun: 3 })

const ticket = (over: Partial<Ticket>): Ticket => ({ id: 't1', title: 'T', createdAt: min(0),
  decisionId: 'd', channels: [], inputs: [], assignments: [], ...over } as Ticket)

const assignment = (over: Partial<{ state: string; startedAt: string; endedAt: string; endedReason: string;
  report: { state: string; summary: string; at: string }; idleAt: string; deliveredAt: string }>) => over

describe('watchdogFindings', () => {
  it('flags a running assignment whose worker stopped ending turns (S1 turn-idle)', () => {
    const t = ticket({ assignments: [assignment({ state: 'running', startedAt: min(-120),
      idleAt: min(-45) })] })
    const hits = watchdogFindings(t, BASE, config())
    expect(hits.map(h => h.signature)).toEqual(['stall:turn-idle'])
  })

  it('does not flag fresh turns (healthy deep work)', () => {
    const t = ticket({ assignments: [assignment({ state: 'running', startedAt: min(-120), idleAt: min(-10) })] })
    expect(watchdogFindings(t, BASE, config())).toEqual([])
  })

  it('does not flag a waiting/ready handoff (person stage is not a stall)', () => {
    const t = ticket({ assignments: [assignment({ state: 'running', startedAt: min(-120), idleAt: min(-90),
      report: { state: 'waiting', summary: '', at: min(-90) } })] })
    expect(watchdogFindings(t, BASE, config())).toEqual([])
  })

  it('flags an extreme duration outlier beyond the calibrated p99 (S5)', () => {
    const t = ticket({ assignments: [assignment({ state: 'running', startedAt: min(-2000), idleAt: min(-5) })] })
    const hits = watchdogFindings(t, BASE, config())
    expect(hits.map(h => h.signature)).toEqual(['stall:age-outlier'])
  })

  it('flags failRun consecutive same-signature failures (L1/S3)', () => {
    const t = ticket({ assignments: [
      assignment({ state: 'ended', startedAt: min(-30), endedAt: min(-29),
        report: { state: 'failed', summary: 'LlmError: DeepSeek Messages transport failed', at: min(-29) } }),
      assignment({ state: 'ended', startedAt: min(-20), endedAt: min(-19),
        report: { state: 'failed', summary: 'LlmError: DeepSeek Messages transport failed', at: min(-19) } }),
      assignment({ state: 'ended', startedAt: min(-10), endedAt: min(-9),
        report: { state: 'failed', summary: 'LlmError: DeepSeek Messages transport failed', at: min(-9) } }),
    ] })
    const hits = watchdogFindings(t, BASE, config())
    expect(hits.map(h => h.signature)).toEqual(['live:executor-fail'])
    expect(hits[0].severity).toBe('critical')
  })

  it('does not flag two consecutive failures below the run threshold', () => {
    const t = ticket({ assignments: [
      assignment({ state: 'ended', startedAt: min(-30), endedAt: min(-29),
        report: { state: 'failed', summary: 'LlmError: DeepSeek Messages transport failed', at: min(-29) } }),
      assignment({ state: 'ended', startedAt: min(-20), endedAt: min(-19),
        report: { state: 'failed', summary: 'LlmError: DeepSeek Messages transport failed', at: min(-19) } }),
    ] })
    expect(watchdogFindings(t, BASE, config())).toEqual([])
  })

  it('flags a single prepare-command failure immediately (network/credentials)', () => {
    const t = ticket({ assignments: [assignment({ state: 'ended', startedAt: min(-5), endedAt: min(-4),
      report: { state: 'failed', summary: 'Error: The prepare command failed: fatal: unable to access', at: min(-4) } })] })
    const hits = watchdogFindings(t, BASE, config())
    expect(hits.map(h => h.signature)).toEqual(['live:executor-fail'])
  })

  it('never flags an ended ticket', () => {
    const t = ticket({ ended: { at: min(-10), by: 'executor', outcome: 'completed' },
      assignments: [assignment({ state: 'running', startedAt: min(-2000), idleAt: min(-1990) })] })
    expect(watchdogFindings(t, BASE, config())).toEqual([])
  })

  it('nudge text carries the evidence-bearing instruction', () => {
    expect(nudgeText({ ticketId: 't', signature: 'live:executor-fail', severity: 'critical', evidence: [] }))
      .toContain('基础设施')
    expect(nudgeText({ ticketId: 't', signature: 'stall:turn-idle', severity: 'warn', evidence: [] }))
      .toContain('blocked')
  })
})
