/**
 * Review Gate rubrics: the four v1 check families and the deterministic checks each one requires.
 * These are structural checks, not an LLM judgement: every result must point to quoted evidence or an explicit missing item.
 */
export const REVIEW_RUBRIC_IDS = ['capital', 'legal', 'content', 'code'] as const
export type ReviewRubricId = typeof REVIEW_RUBRIC_IDS[number]
export type ReviewSeverity = 'blocker' | 'warning'
export type ReviewCheckId =
  | 'numbers' | 'scenarios' | 'assumptions' | 'capTable'
  | 'parties' | 'termination' | 'obligations' | 'liability' | 'governingLaw' | 'notice'
  | 'absolutes' | 'counterview'
  | 'artifact' | 'tests' | 'build' | 'reproducibility'

export interface ReviewCheckSpec { id: ReviewCheckId; severity: ReviewSeverity }
export interface ReviewRubric {
  id: ReviewRubricId
  version: 'v1'
  /** Title and body terms used only when the caller does not name a rubric. */
  keywords: RegExp
  checks: ReviewCheckSpec[]
}

/** The four rubric families, their versions, and the checks run in order. */
export const REVIEW_RUBRICS: Record<ReviewRubricId, ReviewRubric> = {
  capital: { id: 'capital', version: 'v1', keywords: /资本|估值|融资|财务|投资|董事会|交易|股权|IRR|NPV|模型|一页纸|董事会|投资人/,
    checks: [{ id: 'numbers', severity: 'blocker' }, { id: 'scenarios', severity: 'warning' },
      { id: 'assumptions', severity: 'warning' }, { id: 'capTable', severity: 'warning' }] },
  legal: { id: 'legal', version: 'v1', keywords: /合同|协议|条款|法务|律师|签署|MOU|NDA|保密|合规|管辖/,
    checks: [{ id: 'parties', severity: 'blocker' }, { id: 'termination', severity: 'blocker' },
      { id: 'obligations', severity: 'warning' }, { id: 'liability', severity: 'warning' },
      { id: 'governingLaw', severity: 'warning' }, { id: 'notice', severity: 'warning' }] },
  content: { id: 'content', version: 'v1', keywords: /文章|公众号|标题|稿件|内容|品牌|选题|题图|发布|推文|口播/,
    checks: [{ id: 'numbers', severity: 'blocker' }, { id: 'absolutes', severity: 'warning' },
      { id: 'counterview', severity: 'warning' }] },
  code: { id: 'code', version: 'v1', keywords: /代码|插件|仓库|PR|pull request|typecheck|build|部署|发布|接口|测试|迁移/,
    checks: [{ id: 'tests', severity: 'blocker' }, { id: 'build', severity: 'warning' },
      { id: 'artifact', severity: 'warning' }, { id: 'reproducibility', severity: 'warning' }] },
}

/** Rubric metadata sent to the panel; checks stay on the host. */
export const REVIEW_RUBRIC_META = REVIEW_RUBRIC_IDS.map(id => ({ id, version: REVIEW_RUBRICS[id].version }))

/** Pick a rubric from the ticket title and body, defaulting to content for prose-like work. */
export function detectReviewRubric(title: string, text = ''): ReviewRubricId {
  const sample = `${title}\n${text.slice(0, 2000)}`
  for (const id of ['code', 'legal', 'capital', 'content'] as const) if (REVIEW_RUBRICS[id].keywords.test(sample)) return id
  return 'content'
}
