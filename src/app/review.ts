/**
 * Review Gate v1: deterministic soft-gate checks over a Ticket and its `agent-output.md`.
 * A review never changes the Ticket lifecycle. It records evidence, blockers and warnings, and a person can override it with a reason.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { latestReport, type Ticket } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import { REVIEW_RUBRIC_IDS, REVIEW_RUBRICS, detectReviewRubric, type ReviewCheckId, type ReviewRubricId,
  type ReviewSeverity } from '../review-rubrics.ts'

export type ReviewStatus = 'pass' | 'conditional' | 'fail'
export type ReviewCheckStatus = 'pass' | 'missing' | 'fail'
export interface ReviewCheck {
  id: ReviewCheckId
  severity: ReviewSeverity
  status: ReviewCheckStatus
  /** The quoted line or URL that supports the result, or the missing item. */
  evidence: string
  note?: string
}
export interface ReviewOverride { by: string; at: string; reason: string }
export interface Review {
  reviewId: string
  ticketId: string
  rubricId: ReviewRubricId
  rubricVersion: 'v1'
  result: ReviewStatus
  checks: ReviewCheck[]
  blockers: ReviewCheckId[]
  warnings: ReviewCheckId[]
  reviewer: { role: 'Critic'; runtime: 'rule-scanner'; model: 'v1' }
  reviewedAt: string
  override?: ReviewOverride
}
/** One failing review surfaced in Today's exception queue. */
export interface ReviewProblem {
  kind: 'review-blocker'
  ticketId: string
  title: string
  reviewId: string
  blockers: ReviewCheckId[]
}

const ARTIFACT = 'agent-output.md'
const MAX_TEXT = 128 * 1024
const clip = (text: string, max = 220): string => text.replace(/\s+/g, ' ').trim().slice(0, max)
const line = (text: string, index: number): string => text.split('\n')[index] ?? clip(text)

function artifactOf(ticket: Ticket): { path: string; text: string } | undefined {
  const directory = ticket.execution?.directory
  if (!directory) return undefined
  const path = join(directory, ARTIFACT)
  try {
    if (!existsSync(path) || statSync(path).size === 0) return undefined
    return { path, text: readFileSync(path, 'utf8').slice(0, MAX_TEXT) }
  } catch { return undefined }
}

function check(id: ReviewCheckId, severity: ReviewSeverity, text: string, artifact: { path: string; text: string } | undefined): ReviewCheck {
  const pass = (evidence: string, note?: string): ReviewCheck => ({ id, severity, status: 'pass', evidence: clip(evidence),
    ...note ? { note } : {} })
  const missing = (evidence: string): ReviewCheck => ({ id, severity, status: 'missing', evidence })
  const fail = (evidence: string): ReviewCheck => ({ id, severity, status: 'fail', evidence: clip(evidence) })
  const term = (pattern: RegExp, label: string): ReviewCheck => {
    const match = pattern.exec(text)
    return match ? pass(`${label}：${line(text, text.slice(0, match.index).split('\n').length - 1)}`) : missing(`未找到${label}`)
  }
  const outcome = (pattern: RegExp, success: RegExp, label: string): ReviewCheck => {
    const lines = text.split('\n').filter(item => pattern.test(item))
    if (!lines.length) return missing(`未找到${label}`)
    const failed = lines.find(item => /失败|未通过|not pass|failed|红/.test(item))
    if (failed) return fail(failed)
    const green = lines.find(item => success.test(item))
    return green ? pass(green) : missing(`${label}已提到，但没有明确的结果`)
  }

  switch (id) {
    case 'numbers': {
      const numbered = text.split('\n').filter(item => /\d+(?:[.,]\d+)?\s*(?:%|％|亿|万|百万|千万|元|美元|港元|USD|HKD|倍|x)/i.test(item))
      if (!numbered.length) return missing('未发现带单位或币种的数字，无法核对来源')
      const unsourced = numbered.filter(item => !/来源|source|据|截至|Dossier|https?:\/\//i.test(item))
      if (unsourced.length) return fail(`无来源：${unsourced.slice(0, 2).join(' / ')}`)
      return pass(numbered[0]!)
    }
    case 'scenarios': return term(/基准|乐观|悲观|中性|情景|scenario|base case|bull|bear/i, '情景')
    case 'assumptions': return term(/假设|口径|assumption/i, '假设与口径')
    case 'capTable': return term(/cap table|股权结构|持股|稀释|dilution/i, '股权结构')
    case 'parties': return term(/甲方|乙方|丙方|买方|卖方|委托人|受托人|有限公司|Limited|Ltd|Inc|Party [A-Z]/i, '当事方')
    case 'termination': return term(/终止|解除|termination|terminate|退出机制/i, '终止或解除条款')
    case 'obligations': return term(/义务|责任|应(?:当)?|须|shall|must|负责/i, '义务条款')
    case 'liability': return term(/责任上限|赔偿上限|liability cap|limited to|责任限制/i, '责任上限')
    case 'governingLaw': return term(/管辖|适用法律|governing law|jurisdiction/i, '管辖与适用法律')
    case 'notice': return term(/通知|notice/i, '通知条款')
    case 'absolutes': {
      const match = /最(?:好|佳|大|高|低|强|重要)|唯一|必然|百分之百|100%|always|never/i.exec(text)
      return match ? fail(`绝对化：${line(text, text.slice(0, match.index).split('\n').length - 1)}`) : pass('未发现绝对化表述')
    }
    case 'counterview': return term(/反方|反面|风险|限制|然而|但是|另一方面|counter|critic|risk|limitation/i, '反方视角或限制')
    case 'artifact': return artifact ? pass(`产物：${artifact.path}`) : missing(`未找到 ${ARTIFACT} 或文件为空`)
    case 'tests': return outcome(/测试|test|vitest|spec|pytest/i, /通过|pass|全绿|green/i, '测试')
    case 'build': return outcome(/typecheck|build|构建|编译/i, /通过|pass|成功|success/i, '构建或类型检查')
    case 'reproducibility': return term(/日志|log|复现|repro|命令|command/i, '日志或复现命令')
  }
  throw new Error(`Unknown review check: ${String(id)}`)
}

/** Run one rubric against a Ticket, replacing its previous review. `undefined` when the Ticket is missing. */
export function runReview(store: Store, ticketId: string, rubricId?: ReviewRubricId, now = Date.now()): Review | undefined {
  const ticket = store.tickets.get(ticketId)
  if (!ticket) return undefined
  const artifact = artifactOf(ticket)
  const inputs = ticket.inputs.flatMap(input => input.kind === 'text' || input.kind === 'note' ? [input.text] : [])
  const body = [ticket.title, ...inputs, latestReport(ticket)?.summary ?? '', artifact?.text ?? ''].filter(Boolean).join('\n\n')
  const rubric = REVIEW_RUBRICS[rubricId ?? detectReviewRubric(ticket.title, body)]
  const checks = rubric.checks.map(spec => check(spec.id, spec.severity, body, artifact))
  const blockers = checks.filter(item => item.severity === 'blocker' && item.status !== 'pass').map(item => item.id)
  const warnings = checks.filter(item => item.severity === 'warning' && item.status !== 'pass').map(item => item.id)
  const result: ReviewStatus = blockers.length ? 'fail' : warnings.length ? 'conditional' : 'pass'
  const review: Review = { reviewId: `rv:${ticketId}:${rubric.id}:${now}`, ticketId, rubricId: rubric.id,
    rubricVersion: rubric.version, result, checks, blockers, warnings, reviewer: { role: 'Critic', runtime: 'rule-scanner',
      model: 'v1' }, reviewedAt: new Date(now).toISOString() }
  store.set(KV.review.ticket(ticketId), review)
  return review
}

/** Latest review for a Ticket. */
export function getReview(store: Store, ticketId: string): Review | undefined {
  return store.get(KV.review.ticket(ticketId))
}

/** Accept a failing or conditional review, recording who, when and why. `undefined` when there is no review. */
export function overrideReview(store: Store, ticketId: string, reason: string, by = 'panel', now = Date.now()): Review | undefined {
  const review = getReview(store, ticketId)
  if (!review) return undefined
  const trimmed = reason.trim()
  if (!trimmed) throw new Error('Override reason is required')
  const next: Review = { ...review, override: { by, at: new Date(now).toISOString(), reason: trimmed } }
  store.set(KV.review.ticket(ticketId), next)
  return next
}

/** Open Tickets whose latest review still fails and has not been overridden. */
export function reviewProblems(store: Store): ReviewProblem[] {
  return store.tickets.open().flatMap(ticket => {
    const review = getReview(store, ticket.id)
    if (!review || review.override || review.result !== 'fail') return []
    return [{ kind: 'review-blocker' as const, ticketId: ticket.id, title: ticket.title, reviewId: review.reviewId,
      blockers: review.blockers }]
  })
}

/** Rubric metadata for the panel. */
export const reviewRubrics = REVIEW_RUBRIC_IDS.map(id => ({ id, version: REVIEW_RUBRICS[id].version }))
