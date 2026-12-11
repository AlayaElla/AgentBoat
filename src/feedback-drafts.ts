import type { Attention, LiveAgent } from './model'
import type { FeedbackItem } from './store'
import type { DelegatedFeedback } from './links'

export type FeedbackAttachment = { id: string; name: string; size: number; sha256: string }
export type FeedbackTarget = { projectId: string; taskId: string; itemId: string; itemRevision: number; kind?: 'acceptance' | 'decision'; presentationRevision?: number }
export const feedbackFileCount = 10, feedbackFileBytes = 25 * 1024 ** 2, feedbackBatchBytes = 100 * 1024 ** 2
export const feedbackPartBytes = 48_000, delegatedFeedbackFileBytes = 96 * 1024
export function feedbackFileUnavailable(report: { attachmentFeedback?: true; decisionAttachments?: true } | undefined, kind: FeedbackTarget['kind']) {
  if (kind === 'decision') return report?.decisionAttachments ? '' : '对方工作间暂不支持决定附件，请在项目所在工作间处理'
  return report?.attachmentFeedback ? '' : '对方工作间暂不支持验收附件，请在项目所在工作间处理'
}

export type Draft = FeedbackItem & { signature: string; title: string; superseded?: true }
export type InboxRow = { id: string; title: string; projectId?: string; taskId?: string; kind: Attention['kind'] | 'agent'; count?: number; replied?: boolean; submittedAt?: string; agent?: LiveAgent }
export type Attempt = { signature: string; input?: DelegatedFeedback; keys?: string[]; rows?: InboxRow[]; reason?: string; rejected?: boolean; checkingUntil?: number; autoChecked?: boolean }
export const feedbackFailure = (a?: Attempt) => a?.reason && JSON.stringify([a.input?.requestId ?? a.signature, !!a.rejected, a.rejected ? a.reason : ''])
type Sheet = { entries: Record<string, Draft>; attempt?: Attempt; dismissed?: string; versions: Record<string, number>; floor: number }
export type Sheets = Record<string, Sheet>
export type Delta = { projectId: string; exact?: boolean; items: { key: string; version: number; value?: Draft | null }[]; attempt?: { version: number; value: Attempt | null }; dismiss?: string }
export const emptySheet = (): Sheet => ({ entries: {}, versions: {}, floor: 0 })
export const versionOf = (sheet: Sheet, key: string) => sheet.versions[key] ?? sheet.floor
export function staleCleanupDelta(sheets: Sheets, projectId: string, isStale: (draft: Draft, key: string) => boolean): Delta | undefined {
  const sheet = sheets[projectId]
  if (!sheet) return
  const clearDismissedRejected = !!sheet.attempt?.rejected && sheet.dismissed === feedbackFailure(sheet.attempt)
  if (sheet.attempt && !clearDismissedRejected) return
  const items = Object.entries(sheet.entries)
    .filter(([key, draft]) => draft.superseded || isStale(draft, key))
    .map(([key]) => ({ key, version: versionOf(sheet, key), value: null as null }))
  if (!items.length && !clearDismissedRejected) return
  return { projectId, items, ...(clearDismissedRejected ? { attempt: { version: versionOf(sheet, 'attempt'), value: null } } : {}) }
}
export function applyDelta(sheets: Sheets, change: Delta) {
  const { projectId, items, attempt } = change
  if (typeof projectId !== 'string' || !projectId || Object.hasOwn(Object.prototype, projectId) || !Array.isArray(items)) throw Error('草稿格式不正确')
  const sheet = sheets[projectId] ?? emptySheet()
  const check = (key: string, version: number) => {
    if (version !== versionOf(sheet, key)) throw Error('选择已在另一个面板更新，请刷新后核对')
  }
  if (new Set(items.map(item => item.key)).size !== items.length) throw Error('草稿编号重复')
  if (change.exact && (items.length !== Object.keys(sheet.entries).length || items.some(item => !Object.hasOwn(sheet.entries, item.key)))) throw Error('选择已在另一个面板更新，请刷新后核对')
  for (const item of items) {
    if (typeof item.key !== 'string' || !item.key.startsWith('[')) throw Error('草稿编号不正确')
    check(item.key, item.version)
  }
  if (!attempt && sheet.attempt?.input && !sheet.attempt.rejected && items.some(item => item.value !== undefined)) throw Error('上次提交还没确认，请先重试核对')
  if (attempt) check('attempt', attempt.version)
  sheets[projectId] = sheet
  for (const { key, value } of items) if (value !== undefined) {
    if (value === null) delete sheet.entries[key]
    else sheet.entries[key] = value
    sheet.versions[key] = versionOf(sheet, key) + 1
  }
  if (attempt) {
    if (attempt.value === null) delete sheet.attempt
    else sheet.attempt = attempt.value
    if (!sheet.attempt || sheet.dismissed !== feedbackFailure(sheet.attempt)) delete sheet.dismissed
    sheet.versions.attempt = attempt.version + 1
  }
  if (change.dismiss && change.dismiss === feedbackFailure(sheet.attempt)) sheet.dismissed = change.dismiss
  if (!sheet.attempt) {
    for (const [key, entry] of Object.entries(sheet.entries)) if (entry.superseded) {
      delete sheet.entries[key]
      sheet.versions[key] = versionOf(sheet, key) + 1
    }
  }
  if (!sheet.attempt && !Object.keys(sheet.entries).length && (attempt || Object.keys(sheet.versions).length > 64)) {
    sheet.floor = Math.max(sheet.floor, ...Object.values(sheet.versions)) + 1
    sheet.versions = {}
  }
}
