import { expect, test } from 'claude-code/testing'

import type { WatchedPr } from '../types'
import {
  ago,
  applyCheck,
  byUrgency,
  parsePrIds,
  isAbandonedList,
  needsAttention,
  isWaitingTooLong,
  notificationFor,
  describe,
  isStale,
  gateVerdict,
  mergedVerdict,
  mergeLists,
  overallState,
  parsePrId,
  parseTimeline,
  pollDelay,
  repoFromRemote,
  reviewerChecks,
  withDetail,
  type PolicyEvaluation,
  type PrDetails,
  type TimelineRecord,
} from './ado'

const WEB = 'https://dev.azure.com/contoso/Contoso/_git/web-app'
const PR: PrDetails = {
  status: 'active',
  title: 't',
  targetRefName: 'refs/heads/master',
  repository: { name: 'web-app', webUrl: WEB, project: { name: 'Contoso' } },
}

const policy = (type: string, status: string, buildId?: number): PolicyEvaluation => ({
  status,
  context: buildId ? { buildId } : null,
  configuration: { isBlocking: true, type: { displayName: type } },
})

const run = (id: number, name: string, status: string, result: string | null) => ({
  id, status, result, sourceVersion: 'abc', definition: { name },
})

const record = (r: Partial<TimelineRecord> & Pick<TimelineRecord, 'id' | 'type' | 'name'>): TimelineRecord => ({
  parentId: null, state: 'completed', result: 'succeeded', order: 1, issues: null, ...r,
})

test('reads the PR id and the repo from the remote', () => {
  expect(parsePrId('{\n  "pullRequestId": 4242\n}')).toBe(4242)
  expect(parsePrId('https://dev.azure.com/contoso/Contoso/_git/x/pullrequest/42')).toBe(42)
  expect(parsePrId('nada aqui')).toBe(undefined)
  expect(repoFromRemote('https://dev.azure.com/contoso/Contoso/_git/web-app\n')).toBe('web-app')
  expect(repoFromRemote('git@ssh.dev.azure.com:v3/contoso/Contoso/api')).toBe('api')
  expect(repoFromRemote('git@github.com:octo-org/x.git')).toBe(undefined)
})

test('reviewers: required without vote is pending, groups by short name, people by first name', () => {
  expect(reviewerChecks([
    { displayName: '[Contoso]\\Code-Reviewers', vote: 0, isRequired: true, isContainer: true },
    { displayName: 'Alice Smith', vote: 10 },
    { displayName: 'Carol', vote: 0 },
    { displayName: 'Bob', vote: -5 },
  ])).toEqual([
    { name: 'Code-Reviewers', state: 'pending' },
    { name: 'Alice', state: 'ok' },
    { name: 'Bob', state: 'warn' },
  ])
})

test('gate: build with link, conflict and PR reviewers', () => {
  const verdict = gateVerdict(
    [policy('Build', 'rejected', 1001), policy('Required reviewers', 'queued')],
    { ...PR, mergeStatus: 'conflicts', reviewers: [{ displayName: 'Alice', vote: 10, isRequired: true }] },
  )
  expect(verdict.checks).toEqual([
    { name: 'build', state: 'fail', href: 'https://dev.azure.com/contoso/Contoso/_build/results?buildId=1001', buildId: 1001 },
    { name: 'conflict', state: 'fail' },
    { name: 'Alice', state: 'ok' },
  ])
  expect(describe(verdict.phase, verdict.checks)).toBe('gate · ✗ build  ✗ conflict  ✓ Alice')
})

test('gate: without reviewers falls back to the review policy', () => {
  const verdict = gateVerdict([policy('Build', 'running'), policy('Required reviewers', 'queued')], PR)
  expect(verdict.checks.map(c => c.name)).toEqual(['build', 'review'])
  expect(overallState(verdict.checks, verdict.phase)).toBe('running')
})

test('post-merge: done only when all runs completed and settled', () => {
  const runs = [run(1, 'CD', 'completed', 'succeeded'), run(2, 'CI', 'completed', 'failed')]
  expect(mergedVerdict(runs, 60_000, WEB).isDone).toBe(false)
  const settled = mergedVerdict(runs, 10 * 60_000, WEB)
  expect(settled.isDone).toBe(true)
  expect(describe(settled.phase, settled.checks)).toBe('merged · ✓ CD  ✗ CI')
})

test('post-merge: keeps the latest run per pipeline and gives up after 6h without runs', () => {
  const verdict = mergedVerdict([run(2, 'CI', 'inProgress', null), run(1, 'CI', 'completed', 'failed')], 60_000, WEB)
  expect(verdict.checks.map(c => c.state)).toEqual(['running'])
  expect(mergedVerdict([], 7 * 60 * 60_000, WEB).isDone).toBe(true)
})

test('timeline: ordered stages, pending approval and failure reason', () => {
  const detail = parseTimeline([
    record({ id: 's2', type: 'Stage', name: 'Deploy dev', state: 'inProgress', result: null, order: 2 }),
    record({ id: 's1', type: 'Stage', name: 'Build', order: 1 }),
    record({ id: 'c2', type: 'Checkpoint', name: 'Checkpoint', parentId: 's2', state: 'inProgress', result: null }),
    record({ id: 'a2', type: 'Checkpoint.Approval', name: 'Checkpoint.Approval', parentId: 'c2', state: 'inProgress', result: null }),
    record({ id: 't1', type: 'Task', name: 'Run Lint', result: 'failed', order: 9, issues: [{ type: 'error', message: "Bash exited with code '2'." }] }),
  ])
  expect(detail.stages).toEqual([
    { name: 'Build', state: 'ok' },
    { name: 'Deploy dev', state: 'pending', note: 'awaiting approval' },
  ])
  expect(detail.reason).toBe("Run Lint: Bash exited with code '2'.")
})

test('timeline: single-stage pipeline hides __default', () => {
  expect(parseTimeline([record({ id: 's', type: 'Stage', name: '__default' })]).stages).toEqual([])
})

test('false green: succeeded run with an approval not granted becomes a warning', () => {
  const check = withDetail(
    { name: 'CD', state: 'ok', buildId: 1 },
    { stages: [{ name: 'Build', state: 'ok' }, { name: 'Deploy', state: 'skipped', note: 'approval not granted' }] },
  )
  expect(check.state).toBe('warn')
  expect(check.note).toBe('1 stage(s) without approval')
})

test('condition skip (no checkpoint) is not a false green', () => {
  const detail = parseTimeline([
    record({ id: 'b', type: 'Stage', name: 'blue', order: 1 }),
    record({ id: 'g', type: 'Stage', name: 'green', result: 'skipped', order: 2 }),
  ])
  expect(withDetail({ name: 'CD', state: 'ok', buildId: 1 }, detail).state).toBe('ok')
})

test('skipped approval marks the stage as not granted', () => {
  const detail = parseTimeline([
    record({ id: 'p', type: 'Stage', name: 'Prod', result: 'skipped' }),
    record({ id: 'c', type: 'Checkpoint', name: 'Checkpoint', parentId: 'p', result: 'skipped' }),
    record({ id: 'a', type: 'Checkpoint.Approval', name: 'Checkpoint.Approval', parentId: 'c', result: 'skipped' }),
  ])
  expect(detail.stages).toEqual([{ name: 'Prod', state: 'skipped', note: 'approval not granted' }])
})

const watched = (over: Partial<WatchedPr>): WatchedPr => ({
  key: `ado:${over.id ?? 1}`, provider: 'ado', id: 1, repo: 'r', project: 'p', title: 't', url: '', phase: 'gate', checks: [],
  isDraft: false, isFailed: false, isDone: false, ...over,
})

test('adaptive interval: fast while running, slow waiting for review, medium on error', () => {
  expect(pollDelay(watched({ checks: [{ name: 'build', state: 'running' }] }))).toBe(15_000)
  expect(pollDelay(watched({ checks: [{ name: 'Alice', state: 'pending' }] }))).toBe(120_000)
  expect(pollDelay(watched({ error: 'token expired' }))).toBe(60_000)
})

test('persistence: merges session and store, drops PRs finished over 24h ago', () => {
  const now = 100 * 60 * 60 * 1000
  const merged = mergeLists(
    [watched({ id: 1 })],
    [watched({ id: 1, title: 'velho' }), watched({ id: 2 }), watched({ id: 3, isDone: true, doneAt: now - 25 * 60 * 60 * 1000 })],
    now,
  )
  expect(merged.map(p => [p.id, p.title])).toEqual([[1, 't'], [2, 't']])
})

test('applyCheck: changedAt only moves when the state changes', () => {
  const failing = { phase: 'gate' as const, checks: [{ name: 'build', state: 'fail' as const }], isFailed: true, isDone: false }
  const first = applyCheck(watched({ phase: 'loading' }), { value: failing }, 1_000)
  expect(first.isChanged).toBe(true)
  expect(first.next.changedAt).toBe(1_000)

  const same = applyCheck(first.next, { value: failing }, 31_000)
  expect(same.isChanged).toBe(false)
  expect(same.next.changedAt).toBe(1_000)
  expect(same.next.checkedAt).toBe(31_000)

  const errored = applyCheck(same.next, { error: 'HTTP 401' }, 61_000)
  expect(errored.next.changedAt).toBe(1_000)
  expect(errored.next.error).toBe('HTTP 401')

  const fixed = applyCheck(errored.next, { value: { ...failing, checks: [{ name: 'build', state: 'ok' }], isFailed: false } }, 91_000)
  expect(fixed.isChanged).toBe(true)
  expect(fixed.next.changedAt).toBe(91_000)
  expect(fixed.next.error).toBe(undefined)
})

test('isStale: errors or a check older than 3 minutes, never finished PRs', () => {
  expect(isStale(watched({ checkedAt: 0 }), 60_000)).toBe(false)
  expect(isStale(watched({ checkedAt: 0 }), 4 * 60_000)).toBe(true)
  expect(isStale(watched({ checkedAt: 0, error: 'x' }), 1_000)).toBe(true)
  expect(isStale(watched({ checkedAt: 0, isDone: true }), 4 * 60_000)).toBe(false)
})

test('ago scales from seconds to days', () => {
  expect([ago(12_000), ago(40 * 60_000), ago(5 * 3_600_000), ago(3 * 86_400_000)]).toEqual(['12s', '40m', '5h', '3d'])
})

test('byUrgency: failing first, then waiting, running, ok, finished last; stable within a rank', () => {
  const list = [
    watched({ id: 1, checks: [{ name: 'build', state: 'ok' }] }),
    watched({ id: 2, checks: [{ name: 'build', state: 'running' }] }),
    watched({ id: 3, checks: [{ name: 'build', state: 'fail' }], isDone: true }),
    watched({ id: 4, checks: [{ name: 'review', state: 'pending' }] }),
    watched({ id: 5, checks: [{ name: 'build', state: 'fail' }] }),
    watched({ id: 6, checks: [{ name: 'build', state: 'ok' }] }),
  ]
  expect(byUrgency(list).map(p => p.id)).toEqual([5, 4, 2, 1, 6, 3])
})

test('byUrgency: within the same state the newest PR comes first, across repos', () => {
  const list = [
    watched({ id: 300, key: 'gh:a#300', createdAt: 1_000, checks: [{ name: 'build', state: 'ok' }] }),
    watched({ id: 7, key: 'gh:b#7', createdAt: 5_000, checks: [{ name: 'build', state: 'ok' }] }),
    watched({ id: 19690, key: 'ado:19690', createdAt: 3_000, checks: [{ name: 'build', state: 'ok' }] }),
    watched({ id: 1, key: 'ado:1', createdAt: 100, checks: [{ name: 'build', state: 'fail' }] }),
  ]
  expect(byUrgency(list).map(p => p.id)).toEqual([1, 7, 19690, 300])
})

test('byUrgency: open PRs come before merged ones waiting for post-merge checks; post-merge failures stay on top', () => {
  const list = [
    watched({ id: 9, phase: 'merged', createdAt: 9_000, checks: [{ name: 'waiting for checks', state: 'queued' }] }),
    watched({ id: 8, phase: 'merged', createdAt: 8_000, checks: [{ name: 'deploy', state: 'running' }] }),
    watched({ id: 20, phase: 'gate', createdAt: 1_000, checks: [] }),
    watched({ id: 7, phase: 'merged', createdAt: 7_000, checks: [{ name: 'deploy', state: 'fail' }] }),
    watched({ id: 6, phase: 'merged', createdAt: 6_000, checks: [{ name: 'deploy', state: 'ok' }], isDone: true }),
  ]
  expect(byUrgency(list).map(p => p.id)).toEqual([7, 20, 8, 9, 6])
})

test('applyCheck: history records only real changes, capped', () => {
  const state = (s: 'fail' | 'ok') => ({ phase: 'gate' as const, checks: [{ name: 'build', state: s }], isFailed: s === 'fail', isDone: false })
  let pr = watched({ phase: 'loading' })
  pr = applyCheck(pr, { value: state('fail') }, 1_000).next
  pr = applyCheck(pr, { value: state('fail') }, 2_000).next
  pr = applyCheck(pr, { value: state('ok') }, 3_000).next
  expect(pr.history?.map(h => [h.at, h.state, h.text])).toEqual([
    [1_000, 'fail', 'gate · ✗ build'],
    [3_000, 'ok', 'gate · ✓ build'],
  ])
  for (let i = 0; i < 30; i++) {
    pr = applyCheck(pr, { value: state(i % 2 === 0 ? 'fail' : 'ok') }, 4_000 + i).next
  }
  expect(pr.history?.length).toBe(20)
})

test('notificationFor: important events only, never the first read', () => {
  const base = watched({ phase: 'gate', url: 'https://x/pr/1', checks: [{ name: 'build', state: 'running' }] })
  const failing = { ...base, checks: [{ name: 'build', state: 'fail' as const }] }
  expect(notificationFor(watched({ phase: 'loading' }), failing, 'important')).toBe(undefined)
  expect(notificationFor(base, failing, 'important')).toEqual({ title: 'r !1', prTitle: 't', icon: '❌', action: 'Check failed', message: 'build', url: 'https://x/pr/1' })
  expect(notificationFor(base, failing, 'off')).toBe(undefined)
  expect(notificationFor(failing, failing, 'important')).toBe(undefined)

  const passing = { ...base, checks: [{ name: 'build', state: 'ok' as const }] }
  expect(notificationFor(base, passing, 'important')).toBe(undefined)
  expect(notificationFor(base, passing, 'all')).toMatchObject({ icon: '🔄', action: 'Updated', message: 'gate · ✓ build' })

  const asked = { ...base, checks: [{ name: 'bob', state: 'warn' as const }] }
  expect(notificationFor(base, asked, 'important')).toMatchObject({ icon: '✋', action: 'Changes requested', message: 'by bob' })

  const merged = { ...base, phase: 'merged' as const, checks: [{ name: 'CD', state: 'running' as const, href: 'h', stages: [{ name: 'prod', state: 'pending' as const, note: 'awaiting approval' }] }] }
  expect(notificationFor(base, merged, 'important')).toMatchObject({ icon: '⏳', action: 'Awaiting approval', message: 'prod' })

  const shipped = { ...merged, isDone: true, checks: [{ name: 'CD', state: 'ok' as const }] }
  expect(notificationFor(merged, shipped, 'important')).toMatchObject({ icon: '✅', action: 'Shipped', message: 'every post-merge check passed' })
  expect(notificationFor(base, { ...base, phase: 'merged' as const, checks: [] }, 'important')).toMatchObject({ icon: '🔀', action: 'Merged', message: 'watching the pipelines' })

  const conflicted = { ...base, targetBranch: 'main', checks: [{ name: 'build', state: 'fail' as const }, { name: 'conflict', state: 'fail' as const }] }
  expect(notificationFor(base, conflicted, 'important')).toMatchObject({ icon: '⚠️', action: 'Conflict', message: 'with main' })
  expect(notificationFor(conflicted, conflicted, 'important')).toBe(undefined)
  expect(notificationFor(failing, { ...failing, checks: [...failing.checks, { name: 'conflict', state: 'fail' as const }] }, 'important')?.message).toBe('with the target branch')
  expect(notificationFor(conflicted, { ...conflicted, checks: [{ name: 'build', state: 'fail' as const }] }, 'important')).toBe(undefined)
})

test('isWaitingTooLong: only PRs waiting on review or approval for over 24h', () => {
  const day = 24 * 60 * 60 * 1000
  const waiting = watched({ changedAt: 0, checks: [{ name: 'bob', state: 'pending' }] })
  expect(isWaitingTooLong(waiting, day - 1)).toBe(false)
  expect(isWaitingTooLong(waiting, day + 1)).toBe(true)
  expect(isWaitingTooLong({ ...waiting, checks: [{ name: 'build', state: 'fail' }] }, 2 * day)).toBe(false)
  expect(isWaitingTooLong({ ...waiting, isDone: true }, 2 * day)).toBe(false)
})

test('parsePrIds: tsv ids from az pr create, JSON and URLs, never stray numbers', () => {
  const create = 'git push; az repos pr create -r web-app --query pullRequestId -o tsv; az repos pr create -r api --query pullRequestId -o tsv'
  expect(parsePrIds('19758\n19759\n', create)).toEqual([19758, 19759])
  expect(parsePrIds('{ "pullRequestId": 7, "url": "x" }\nhttps://dev.azure.com/o/p/_git/r/pullrequest/8')).toEqual([7, 8])
  expect(parsePrIds('19758\n', 'git log --oneline | wc -l')).toEqual([])
})

test('isAbandonedList: only lists whose PRs were all last seen over 14 days ago', () => {
  const day = 24 * 60 * 60 * 1000
  const now = 30 * day
  const seen = (fields: Partial<WatchedPr>) => ({ key: 'ado:1', provider: 'ado', id: 1, title: '', url: '', phase: 'gate', checks: [], isDraft: false, isFailed: false, isDone: false, ...fields }) as WatchedPr
  expect(isAbandonedList([seen({ checkedAt: now - 15 * day })], now)).toBe(true)
  expect(isAbandonedList([seen({ checkedAt: now - 15 * day }), seen({ checkedAt: now - day })], now)).toBe(false)
  expect(isAbandonedList([seen({})], now)).toBe(false)
  expect(isAbandonedList([seen({ createdAt: now - 15 * day })], now)).toBe(true)
})

test('needsAttention: failures, changes requested, approvals and long waits; not running or green', () => {
  const now = 10 * 24 * 60 * 60 * 1000
  const pr = (fields: Partial<WatchedPr>) => ({ key: 'ado:1', provider: 'ado', id: 1, title: '', url: '', phase: 'gate', checks: [], isDraft: false, isFailed: false, isDone: false, changedAt: now, ...fields }) as WatchedPr
  expect(needsAttention(pr({ checks: [{ name: 'build', state: 'fail' }] }), now)).toBe(true)
  expect(needsAttention(pr({ checks: [{ name: 'alice', state: 'warn' }] }), now)).toBe(true)
  expect(needsAttention(pr({ phase: 'merged', checks: [{ name: 'CD', state: 'pending', note: 'awaiting approval' }] }), now)).toBe(true)
  expect(needsAttention(pr({ error: 'az failed' }), now)).toBe(true)
  expect(needsAttention(pr({ checks: [{ name: 'Code-Reviewers', state: 'pending' }] }), now)).toBe(false)
  expect(needsAttention(pr({ checks: [{ name: 'Code-Reviewers', state: 'pending' }], changedAt: now - 2 * 24 * 60 * 60 * 1000 }), now)).toBe(true)
  expect(needsAttention(pr({ checks: [{ name: 'build', state: 'running' }] }), now)).toBe(false)
  expect(needsAttention(pr({ phase: 'merged', isDone: true, checks: [{ name: 'CI', state: 'ok' }] }), now)).toBe(false)
  expect(needsAttention(pr({ phase: 'abandoned' }), now)).toBe(false)
})
