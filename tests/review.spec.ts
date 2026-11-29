/** Review Gate: four rubrics, evidence-backed checks, soft-gate review records, overrides, and Today exceptions. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { Store } from '../src/app/store.ts'
import { getReview, overrideReview, reviewProblems, runReview } from '../src/app/review.ts'
import { today } from '../src/app/today.ts'
import { detectReviewRubric, REVIEW_RUBRICS } from '../src/review-rubrics.ts'
import type { Ticket } from '../src/core/index.ts'

let directory: string, store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-review-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({}))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const at = '2026-11-27T08:50:00.000Z'
const ticket = (id: string, fields: Partial<Ticket> = {}): Ticket => ({
  id, title: id, decisionId: 'd', channels: [], undelivered: [], createdAt: at, updatedAt: at,
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_a' }, scope: '' },
  origin: { triggerId: 'e0', triggerIds: ['e0'] }, assignments: [], inputs: [], ...fields,
})
const text = (value: string) => ({ id: 'i', kind: 'text' as const, text: value, at })
const ready = (summary: string) => ({ id: 'a', state: 'running' as const, createdAt: at, startedAt: at,
  report: { state: 'ready' as const, summary, at } })
function host() {
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind); sources.register(githubKind)
  return { store, sources, links: () => ({ url: undefined }) as never }
}

it('ships four rubrics and detects the right family from the title', () => {
  expect(Object.keys(REVIEW_RUBRICS)).toEqual(['capital', 'legal', 'content', 'code'])
  expect(REVIEW_RUBRICS.capital.checks.map(check => check.id)).toContain('numbers')
  expect(detectReviewRubric('中天宏信估值与三情景模型')).toBe('capital')
  expect(detectReviewRubric('跨境 Finder Agreement 条款复核')).toBe('legal')
  expect(detectReviewRubric('插件发布前的 typecheck')).toBe('code')
  expect(detectReviewRubric('《7 月风暴》公众号文章')).toBe('content')
})

it('fails a code review when tests and evidence are missing, and passes the quoted checks it can verify', () => {
  store.tickets.save(ticket('插件发布', { title: '插件发布', assignments: [ready('准备发布')] }))
  const review = runReview(store, '插件发布', 'code', Date.parse(at))!
  expect(review.result).toBe('fail')
  expect(review.blockers).toContain('tests')
  expect(review.checks.find(check => check.id === 'tests')?.status).toBe('missing')
  expect(review.checks.find(check => check.id === 'artifact')?.status).toBe('missing')
  expect(review.reviewer).toEqual({ role: 'Critic', runtime: 'rule-scanner', model: 'v1' })

  const work = join(directory, 'work'); mkdirSync(work)
  writeFileSync(join(work, 'agent-output.md'), '测试：vitest 全部通过。\nbuild：通过。\n日志：/tmp/review.log')
  store.tickets.save(ticket('code2', { title: '代码改动', execution: { name: 'code2', directory: work, assignment: '' },
    inputs: [text('测试：vitest 70 文件通过\nbuild：通过\n日志：/tmp/review.log')] }))
  const withEvidence = runReview(store, 'code2', 'code', Date.parse(at) + 1)!
  expect(withEvidence.checks.find(check => check.id === 'tests')).toMatchObject({ status: 'pass' })
  expect(withEvidence.checks.find(check => check.id === 'artifact')).toMatchObject({ status: 'pass' })
  expect(withEvidence.result).not.toBe('fail')
})

it('blocks content with unsourced numbers and legal text missing parties or termination', () => {
  store.tickets.save(ticket('文章', { title: '公众号文章', inputs: [text('合资规模 2000 万美元，估值 3 亿美元。')] }))
  const content = runReview(store, '文章', 'content', Date.parse(at))!
  expect(content.result).toBe('fail')
  expect(content.blockers).toContain('numbers')
  expect(content.checks.find(check => check.id === 'numbers')?.evidence).toContain('无来源')

  store.tickets.save(ticket('合同', { title: '合同复核', inputs: [text('本协议由双方签署，具体事项另行约定。')] }))
  const legal = runReview(store, '合同', 'legal', Date.parse(at))!
  expect(legal.result).toBe('fail')
  expect(legal.blockers).toEqual(expect.arrayContaining(['parties', 'termination']))
})

it('passes a capital sample when every number cites a source and the three scenarios are present', () => {
  store.tickets.save(ticket('估值', { title: '估值模型', inputs: [text([
    '投资规模：2000 万美元，来源：董事会文件。',
    '基准情景：收入 1200 万美元，来源：财务模型 v3。',
    '乐观情景：收入 1800 万美元，来源：财务模型 v3。',
    '悲观情景：收入 800 万美元，来源：财务模型 v3。',
    '假设：毛利率 60%，来源：管理层访谈。',
    '股权结构：创始人持股 55%，来源：cap table。',
  ].join('\n'))] }))
  const review = runReview(store, '估值', 'capital', Date.parse(at))!
  expect(review.result).toBe('pass')
  expect(review.blockers).toEqual([])
})

it('records an override with a reason and removes the Today exception', () => {
  store.tickets.save(ticket('失败稿', { title: '公众号文章', assignments: [ready('初稿')],
    inputs: [text('规模 2000 万美元。')] }))
  expect(runReview(store, '失败稿', 'content', Date.parse(at))?.result).toBe('fail')
  expect(reviewProblems(store).map(problem => problem.ticketId)).toEqual(['失败稿'])
  expect(today(host(), {}, 'v', { running: 0, queued: 0 }).exceptions.map(item => item.kind)).toContain('review-blocker')
  expect(overrideReview(store, 'missing', '任何理由')).toBeUndefined()
  expect(() => overrideReview(store, '失败稿', '   ', 'panel', Date.parse(at))).toThrow('Override reason is required')
  const accepted = overrideReview(store, '失败稿', '数字已人工核对', 'panel', Date.parse(at) + 1)!
  expect(accepted.override).toMatchObject({ reason: '数字已人工核对', by: 'panel' })
  expect(reviewProblems(store)).toEqual([])
  expect(getReview(store, '失败稿')?.override?.reason).toBe('数字已人工核对')
})
