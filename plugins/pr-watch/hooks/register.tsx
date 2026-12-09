import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, Timer } from 'claude-code'

import type { BandMode, BandStyle, OverviewScope, PlanInfo, SummaryStatus, TaskInfo, Tone, WatchedPr } from '../types'
import { ADO_PR_CREATE, adoKey, applyCheck, combineLists, describe, ICONS, isAbandonedList, mergeLists, notificationFor, overallState, parsePrId, parsePrIds, pollDelay, SPINNER, SUMMARY_SYSTEM, summaryPrompt, type NotifyLevel } from './ado'
import { githubKey, parseGithubRef, parseGithubRefs } from './github'
import { checkPr, currentBranchSeeds, inRepo, investigatePrompt, isEnabled, mySeeds, recentAdoSeeds, sendNotification, sessionRepo, type Io, type Seed, type Settings } from './providers'
import { isMarkdownInside, markDonePrompt, planFromSpec, reviewPrUrls, taskFromFile } from './tasks'
import { helpText } from './help'
import { BAND_MODES, BAND_STYLES, LEGACY_STYLES, renderBand, renderOverview, tally, toneOf, type BandContext } from './view'

const TICK_MS = 5_000
const SPINNER_MS = 120
const LEGACY_KEY = 'prs'
const SESSION_KEY_PREFIX = 'prs:'
const OTHERS_SYNC_MS = 30_000
const others = atom({ plugin: 'pr-watch', key: 'others' } as const, [] as WatchedPr[])
const STYLE_KEY = 'style'
const prs = atom({ plugin: 'pr-watch', key: 'prs' } as const, [])
const frame = atom({ plugin: 'pr-watch', key: 'frame' } as const, 0)
const mode = atom({ plugin: 'pr-watch', key: 'mode' } as const, 'full' as BandMode)
const scope = atom({ plugin: 'pr-watch', key: 'scope' } as const, 'session' as OverviewScope)
const sessionId = atom({ plugin: 'pr-watch', key: 'sessionId' } as const, '')
const summary = atom({ plugin: 'pr-watch', key: 'summary' } as const, '')
const summaryStatus = atom({ plugin: 'pr-watch', key: 'summaryStatus' } as const, 'idle' as SummaryStatus)
const MODE_KEY = 'mode'
const FOCUS_KEY = 'focus'
const isFocused = atom({ plugin: 'pr-watch', key: 'isFocused' } as const, false)
const isHidden = atom({ plugin: 'pr-watch', key: 'isHidden' } as const, false)
const style = atom({ plugin: 'pr-watch', key: 'style' } as const, 'table' as BandStyle)
const tone = atom({ plugin: 'pr-watch', key: 'tone' } as const, 'unknown' as Tone)
const pendingRemove = atom({ plugin: 'pr-watch', key: 'pendingRemove' } as const, '')
const expanded = atom({ plugin: 'pr-watch', key: 'expanded' } as const, '')
const CONFIRM_MS = 6_000
const PARALLEL_CHECKS = 3
const OVERVIEW = 'pr-watch-overview'
const PLANS_SCAN_MS = 120_000
const plans = atom({ plugin: 'pr-watch', key: 'plans' } as const, [] as PlanInfo[])
const NOTIFY_LEVELS: NotifyLevel[] = ['off', 'important', 'all']
const SUMMARY_MODEL = 'haiku'
const doneExpanded = atom({ plugin: 'pr-watch', key: 'doneExpanded' } as const, false)

let spinner: Timer | undefined
let isRefreshing = false
const nextAt = new Map<string, number>()

function ioOf($: EngineInterface): Io {
  return {
    run: argv => $.process.run(argv, { timeoutMs: 60_000 }),
    now: () => $.clock.now(),
  }
}

function readSettings(options: PluginOptions): Settings {
  const hosts = String(options.githubHosts ?? 'github.com')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean)

  return {
    ado: options.ado !== false,
    github: options.github !== false,
    githubHosts: hosts.length > 0 ? hosts : ['github.com'],
    details: options.details !== false,
    currentBranch: options.currentBranch !== false,
    maxRows: Math.max(1, Math.floor(Number(options.maxRows ?? 5)) || 5),
    tasks: options.tasks !== false,
    notify: NOTIFY_LEVELS.includes(options.notify as NotifyLevel) ? (options.notify as NotifyLevel) : 'important',
    hasNotifySound: options.notifySound === true,
  }
}

function parseTarget(text: string, settings: Settings): Seed | undefined {
  const trimmed = text.trim()
  const github = parseGithubRef(trimmed, settings.githubHosts)
  if (github) {
    return { key: githubKey(github), provider: 'github', id: github.number, host: github.host, owner: github.owner, repo: github.repo }
  }
  const adoId = /^\d+$/.test(trimmed) ? Number(trimmed) : /dev\.azure\.com|visualstudio\.com/.test(trimmed) ? parsePrId(trimmed) : undefined
  if (adoId) {
    return { key: adoKey(adoId), provider: 'ado', id: adoId, repo: '' }
  }

  return undefined
}

function heading(pr: WatchedPr): string {
  return [ICONS[overallState(pr.checks, pr.phase)], label(pr), pr.provider === 'ado' ? pr.repo : ''].filter(Boolean).join(' ')
}

function targetsOf(args: string): string[] {
  return args.split(/[\s,]+/).map(item => item.trim()).filter(Boolean)
}

function label(pr: Pick<WatchedPr, 'provider' | 'id' | 'owner' | 'repo'>): string {
  return pr.provider === 'github' ? `${pr.owner}/${pr.repo}#${pr.id}` : `PR ${pr.id}`
}

async function everyEnabled($: EngineInterface, settings: Settings): Promise<WatchedPr[]> {
  return (await read($, prs)).filter(p => isEnabled(p, settings))
}

async function everyKnown($: EngineInterface, settings: Settings): Promise<WatchedPr[]> {
  const mine = await read($, prs)
  const keys = new Set(mine.map(p => p.key))
  return [...mine, ...(await read($, others)).filter(p => !keys.has(p.key))].filter(p => isEnabled(p, settings))
}

async function currentSessionId($: EngineInterface): Promise<string> {
  const known = await read($, sessionId)
  if (known) {
    return known
  }
  const id = await $.session.id()
  await update($, sessionId, () => id)
  return id
}

async function syncOthers($: EngineInterface): Promise<void> {
  const id = await currentSessionId($)
  const own = `${SESSION_KEY_PREFIX}${id}`
  const keys = (await $.store.keys()).filter(key => key.startsWith(SESSION_KEY_PREFIX) && key !== own)
  const legacy = ((await $.store.get(LEGACY_KEY)) as WatchedPr[] | undefined) ?? []
  const lists: WatchedPr[][] = [
    legacy
      .map(p => ({ ...p, sessions: (p.sessions ?? []).filter(s => s !== id) }))
      .filter(p => p.sessions.length > 0),
  ]
  for (const key of keys) {
    lists.push(((await $.store.get(key)) as WatchedPr[] | undefined) ?? [])
  }
  await update($, others, () => combineLists(lists).map(normalize))
}

async function pruneAbandonedSessions($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const own = `${SESSION_KEY_PREFIX}${await currentSessionId($)}`
  for (const key of (await $.store.keys()).filter(key => key === LEGACY_KEY || (key.startsWith(SESSION_KEY_PREFIX) && key !== own))) {
    if (isAbandonedList(((await $.store.get(key)) as WatchedPr[] | undefined) ?? [], now)) {
      await $.store.delete(key)
    }
  }
}

function inSession(pr: WatchedPr, session: string): boolean {
  return session === '' || (pr.sessions ?? []).includes(session)
}

async function visible($: EngineInterface, settings: Settings): Promise<WatchedPr[]> {
  const session = await read($, sessionId)
  return (await everyEnabled($, settings)).filter(p => inSession(p, session))
}

async function catalog($: EngineInterface, seed: Seed, settings: Settings): Promise<boolean> {
  if (!isEnabled(seed, settings) || (await everyKnown($, settings)).some(p => p.key === seed.key)) {
    return false
  }
  const added: WatchedPr = {
    ...seed, project: '', title: '', url: '', phase: 'loading', checks: [],
    isDraft: false, isFailed: false, isDone: false, sessions: [],
  }
  await update($, prs, current => [...current, added])
  await save($)
  $.clock.after(0, () => void refreshOne($, added, settings).then(() => save($)).catch(() => undefined))
  return true
}

async function clearSession($: EngineInterface, settings: Settings): Promise<number> {
  const mine = (await visible($, settings)).map(p => p.key)
  await update($, prs, list => list.filter(p => !mine.includes(p.key)))
  for (const key of mine) nextAt.delete(key)
  await save($)
  await syncSpinner($, settings)
  await syncStatus($, settings)
  return mine.length
}

async function adopt($: EngineInterface, key: string, settings: Settings): Promise<void> {
  const session = await currentSessionId($)
  const elsewhere = (await read($, others)).find(p => p.key === key)
  await update($, prs, list =>
    list.some(p => p.key === key)
      ? list.map(p => (p.key === key && !inSession(p, session) ? { ...p, sessions: [...(p.sessions ?? []), session] } : p))
      : elsewhere ? [...list, { ...elsewhere, sessions: [session] }] : list,
  )
  nextAt.set(key, 0)
  await save($)
  $.clock.after(0, () => void refresh($, settings))
}

async function save($: EngineInterface): Promise<void> {
  const id = await currentSessionId($)
  if (id) {
    await $.store.set(`${SESSION_KEY_PREFIX}${id}`, await read($, prs))
  }
}

async function syncSpinner($: EngineInterface, settings: Settings): Promise<void> {
  const hasRunning = (await visible($, settings)).some(p => overallState(p.checks, p.phase) === 'running')
  if (hasRunning && !spinner) {
    spinner = $.clock.every(SPINNER_MS, () => void update($, frame, n => (n + 1) % SPINNER.length))
  }
  if (!hasRunning && spinner) {
    spinner.cancel()
    spinner = undefined
  }
}

async function syncStatus($: EngineInterface, settings: Settings): Promise<void> {
  const list = await visible($, settings)
  if (!(await read($, isHidden)) || list.length === 0) {
    $.ui.status(undefined)
    return
  }
  const counts = tally(list.map(p => overallState(p.checks, p.phase)))
  const parts = (['fail', 'running', 'pending', 'queued', 'ok'] as const)
    .filter(s => counts[s])
    .map(s => `${ICONS[s]}${counts[s]}`)
  $.ui.status(`PRs ${parts.join(' ')}`)
}

async function refreshOne($: EngineInterface, pr: WatchedPr, settings: Settings): Promise<void> {
  const result = await checkPr(ioOf($), pr, settings).catch(() => ({ error: 'unexpected response' }))
  const checkedAt = await $.clock.now()
  const { next, isChanged } = applyCheck(pr, result, checkedAt)
  if (isChanged) {
    $.ui.toast(`${heading(next)} · ${describe(next.phase, next.checks)}`, { timeoutMs: 8000 })
  }
  const notification = notificationFor(pr, next, settings.notify)
  if (notification) {
    void sendNotification(ioOf($), notification, settings.hasNotifySound)
  }
  nextAt.set(pr.key, checkedAt + pollDelay(next))
  await update($, prs, list => list.map(p => (p.key === pr.key ? next : p)))
}

async function refresh($: EngineInterface, settings: Settings): Promise<void> {
  if (isRefreshing) {
    return
  }
  isRefreshing = true
  try {
    const now = await $.clock.now()
    const due = (await visible($, settings)).filter(p => !p.isDone && (nextAt.get(p.key) ?? 0) <= now)

    for (let start = 0; start < due.length; start += PARALLEL_CHECKS) {
      await Promise.all(due.slice(start, start + PARALLEL_CHECKS).map(pr => refreshOne($, pr, settings)))
    }
    if (due.length > 0) {
      await save($)
    }
  } finally {
    isRefreshing = false
  }
  await syncSpinner($, settings)
  await syncStatus($, settings)
}

async function watch($: EngineInterface, seed: Seed, settings: Settings): Promise<'added' | 'known' | 'disabled'> {
  if (!isEnabled(seed, settings)) {
    return 'disabled'
  }
  const session = await currentSessionId($)
  if ((await read($, prs)).some(p => p.key === seed.key)) {
    await update($, prs, list =>
      list.map(p => (p.key === seed.key && !(p.sessions ?? []).includes(session) ? { ...p, sessions: [...(p.sessions ?? []), session] } : p)),
    )
    return 'known'
  }
  const added: WatchedPr = {
    ...seed, project: '', title: '', url: '', phase: 'loading', checks: [],
    isDraft: false, isFailed: false, isDone: false, sessions: session ? [session] : [],
  }
  await update($, prs, current => [...current, added])
  nextAt.set(seed.key, 0)
  await save($)
  await syncSpinner($, settings)
  $.clock.after(0, () => void refresh($, settings))

  return 'added'
}

async function remove($: EngineInterface, keep: (pr: WatchedPr) => boolean, settings: Settings): Promise<void> {
  await update($, prs, list => list.filter(keep))
  await save($)
  await syncSpinner($, settings)
  await syncStatus($, settings)
}

function normalize(pr: WatchedPr): WatchedPr {
  return {
    ...pr,
    key: pr.key ?? adoKey(pr.id),
    provider: pr.provider ?? 'ado',
    project: pr.project ?? '',
    url: pr.url ?? '',
    checks: pr.checks ?? [],
    phase: pr.phase ?? 'loading',
    isDraft: pr.isDraft ?? false,
  }
}

// rundll32 rather than `cmd /c start`: cmd would run whatever follows an `&` in a check's URL.
const OPENERS = [['open'], ['xdg-open'], ['rundll32', 'url.dll,FileProtocolHandler']]
const FILE_OPENERS = [['open', '-t'], ['xdg-open'], ['rundll32', 'url.dll,FileProtocolHandler']]

async function runOpeners($: EngineInterface, openers: string[][], target: string): Promise<void> {
  for (const opener of openers) {
    const ran = await $.process.run([...opener, target], { timeoutMs: 10_000 }).catch(() => undefined)
    if (ran?.exitCode === 0) {
      return
    }
  }
  $.ui.toast(`Could not open ${target}`)
}

async function openUrl($: EngineInterface, url: string): Promise<void> {
  if (/^https?:\/\//.test(url)) {
    await runOpeners($, OPENERS, url)
  }
}

async function realPathOf($: EngineInterface, path: string): Promise<string | undefined> {
  return (await $.fs.stat(path, { resolve: true }).catch(() => undefined))?.realPath
}

async function openFile($: EngineInterface, path: string): Promise<void> {
  const prdDir = `${await $.session.root()}/docs/prd`
  const base = (await realPathOf($, prdDir)) ?? prdDir
  const real = await realPathOf($, path)
  if (real && isMarkdownInside(base, real)) {
    await runOpeners($, FILE_OPENERS, real)
    return
  }
  $.ui.toast(`Not opening ${path}: not a .md file inside docs/prd`)
}

async function askRemove($: EngineInterface, key: string): Promise<void> {
  await update($, pendingRemove, () => key)
  $.clock.after(CONFIRM_MS, () => void update($, pendingRemove, current => (current === key ? '' : current)))
}

async function setStyle($: EngineInterface, next: BandStyle): Promise<void> {
  await update($, style, () => next)
  await $.store.set(STYLE_KEY, next)
}

async function cycleStyle($: EngineInterface): Promise<void> {
  const current = await read($, style)
  await setStyle($, BAND_STYLES[(BAND_STYLES.indexOf(current) + 1) % BAND_STYLES.length] ?? 'table')
}

const WATCH_ANSWERS = {
  added: (name: string) => `Watching ${name}.`,
  known: (name: string) => `${name} is already being watched.`,
  disabled: (name: string) => `${name}: this integration is disabled in the plugin options.`,
}

async function syncTone($: EngineInterface): Promise<void> {
  const theme = (await $.config.list()).find(row => row.key === 'theme')
  await update($, tone, () => toneOf(theme?.value))
}

const RECENT_SLACK_MS = 60_000
const DEFAULT_WIDTH = 140
let pendingDetections = 0

async function watchRecentlyCreated($: EngineInterface, since: number, settings: Settings): Promise<void> {
  for (const seed of await recentAdoSeeds(ioOf($), since)) {
    await watch($, seed, settings)
  }
}

async function detecting<T>(work: Promise<T>): Promise<T> {
  pendingDetections += 1
  try {
    return await work
  } finally {
    pendingDetections -= 1
  }
}

async function readPlan($: EngineInterface, dir: string, relative: string): Promise<PlanInfo | undefined> {
  const entries = await $.fs.list(dir)
  if (!entries.some(entry => entry.name === 'spec.md')) {
    return undefined
  }
  const name = dir.split('/').pop() ?? ''
  const tasks: TaskInfo[] = []
  for (const entry of entries.filter(item => item.kind === 'file' && /^TASK-\d+.*\.md$/.test(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    const task = taskFromFile(await $.fs.read(`${dir}/${entry.name}`), `${relative}/${entry.name}`, name, `${dir}/${entry.name}`)
    if (task) {
      tasks.push(task)
    }
  }
  return planFromSpec(await $.fs.read(`${dir}/spec.md`), `${relative}/spec.md`, tasks, `${dir}/spec.md`)
}

async function scanPlans($: EngineInterface): Promise<PlanInfo[]> {
  const root = await $.session.root()
  const base = `${root}/docs/prd`
  if (!(await $.fs.exists(base))) {
    return []
  }
  const found: PlanInfo[] = []
  for (const entry of (await $.fs.list(base)).filter(item => item.kind === 'dir')) {
    const dir = `${base}/${entry.name}`
    const relative = `docs/prd/${entry.name}`
    if (entry.name.startsWith('PRD-')) {
      const plan = await readPlan($, dir, relative)
      if (plan) found.push(plan)
      continue
    }
    for (const child of (await $.fs.list(dir)).filter(item => item.kind === 'dir' && item.name.startsWith('PRD-'))) {
      const plan = await readPlan($, `${dir}/${child.name}`, `${relative}/${child.name}`)
      if (plan) found.push(plan)
    }
  }
  return found
}

async function syncPlans($: EngineInterface, settings: Settings): Promise<void> {
  const scanned = await scanPlans($).catch(() => [] as PlanInfo[])
  await update($, plans, () => scanned)
  for (const url of reviewPrUrls(scanned)) {
    const target = parseTarget(url, settings)
    if (target) {
      await watch($, target, settings)
    }
  }
}

async function stashedCount($: EngineInterface): Promise<number> {
  const held = (await $.state.get({ plugin: 'prompt-stash', key: 'count' } as never)) as { value?: unknown }
  return typeof held.value === 'number' ? held.value : 0
}

async function bandContext($: EngineInterface, el: ReturnType<EngineInterface['ui']['resolve']>, list: WatchedPr[], isPane: boolean, settings: Settings, width = DEFAULT_WIDTH): Promise<BandContext> {
  return {
    el,
    list,
    tick: await read($, frame),
    now: await $.clock.now(),
    mode: await read($, mode),
    isFocused: await read($, isFocused),
    style: await read($, style),
    tone: await read($, tone),
    pendingRemove: await read($, pendingRemove),
    expanded: await read($, expanded),
    limit: isPane ? Number.POSITIVE_INFINITY : settings.maxRows,
    doneExpanded: isPane || (await read($, doneExpanded)),
    isPane,
    width,
    currentSession: await read($, sessionId),
    plans: settings.tasks ? await read($, plans) : [],
    stashed: isPane ? 0 : await stashedCount($),
    actions: {
      adopt: key => void adopt($, key, settings),
      toggleExpand: key => void update($, expanded, current => (current === key ? '' : key)),
      remove: key => void update($, pendingRemove, () => '').then(() => remove($, p => p.key !== key, settings)),
      askRemove: key => void askRemove($, key),
      cancelRemove: () => void update($, pendingRemove, () => ''),
      open: url => void openUrl($, url),
      openFile: path => void openFile($, path),
      clearDone: () => void remove($, p => !p.isDone, settings),
      cycleMode: () => void cycleMode($),
      toggleDone: () => void update($, doneExpanded, v => !v),
      openOverview: () => void openOverview($),
      hide: () => void update($, isHidden, () => true).then(() => syncStatus($, settings)),
      cycleStyle: () => void cycleStyle($),
      toggleFocus: () => void setFocus($, undefined),
      markDone: (links, pr) =>
        void $.prompt.submit({ text: markDonePrompt(links, pr) })
          .catch(() => $.ui.toast('Could not send the mark-done prompt')),
      openStash: () => void $.command.run({ command: 'stash' }).catch(() => $.ui.toast('Could not open the stashed prompts')),
      watchUrl: url => {
        const target = parseTarget(url, settings)
        if (target) void watch($, target, settings)
      },
      investigate: (pr, item) =>
        void $.prompt.submit({ text: investigatePrompt(pr, item) })
          .catch(() => $.ui.toast('Could not send the investigation prompt')),
    },
  }
}

async function setFocus($: EngineInterface, value: boolean | undefined): Promise<boolean> {
  const next = value ?? !(await read($, isFocused))
  await update($, isFocused, () => next)
  await $.store.set(FOCUS_KEY, next)
  return next
}

async function cycleMode($: EngineInterface): Promise<void> {
  const current = await read($, mode)
  const next = BAND_MODES[(BAND_MODES.indexOf(current) + 1) % BAND_MODES.length] ?? 'full'
  await update($, mode, () => next)
  await $.store.set(MODE_KEY, next)
}

async function openOverview($: EngineInterface): Promise<void> {
  const opened = await $.ui.open({ id: OVERVIEW, title: 'PR overview', focus: true, closeOnEscape: true, rows: 24 }).catch(() => undefined)
  if (!opened?.isPlaced) {
    $.ui.toast('Could not open the PR overview here')
  }
}

async function scopedList($: EngineInterface, settings: Settings): Promise<WatchedPr[]> {
  return (await read($, scope)) === 'all' ? everyKnown($, settings) : visible($, settings)
}

async function summarize($: EngineInterface, settings: Settings): Promise<void> {
  const list = await scopedList($, settings)
  if (list.length === 0) {
    return
  }
  await update($, summaryStatus, () => 'running')
  const result = await $.model.complete({
    model: SUMMARY_MODEL,
    system: SUMMARY_SYSTEM,
    prompt: summaryPrompt(list, await $.clock.now()),
    maxTokens: 500,
  }).catch(() => undefined)
  if (result?.isAnswered) {
    await update($, summary, () => result.text.trim())
    await update($, summaryStatus, () => 'idle')
  } else {
    await update($, summaryStatus, () => 'error')
  }
}

async function copySummary($: EngineInterface, surface: Parameters<EngineInterface['ui']['copy']>[0]['surface']): Promise<void> {
  const copied = await $.ui.copy({ text: await read($, summary), surface })
  $.ui.toast(copied.isCopied ? 'Summary copied' : 'Could not copy the summary')
}

async function drawBand($: EngineInterface, el: ReturnType<EngineInterface['ui']['resolve']>, settings: Settings, width?: number) {
  return renderBand(await bandContext($, el, await visible($, settings), false, settings, width || DEFAULT_WIDTH))
}

async function drawOverview($: EngineInterface, el: ReturnType<EngineInterface['ui']['resolve']>, settings: Settings, width?: number) {
  const session = await read($, sessionId)
  const all = await everyEnabled($, settings)
  const context = await bandContext($, el, await scopedList($, settings), true, settings, width || DEFAULT_WIDTH)

  return renderOverview({
    ...context,
    scope: await read($, scope),
    sessionCount: all.filter(p => inSession(p, session)).length,
    summary: await read($, summary),
    summaryStatus: await read($, summaryStatus),
    overview: {
      setScope: next => void update($, scope, () => next).then(() => update($, summary, () => '')),
      summarize: () => void summarize($, settings),
      copySummary: surface => void copySummary($, surface),
    },
  })
}

export const register: Register = (on, options) => {
  const settings = readSettings(options)

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'pr-watch',
      description: 'Watch Azure DevOps and GitHub PRs (/pr-watch help lists every command)',
      argumentHint: '[id|url ...] | mine | rm | clear | clear-all | overview | focus | mode | style | hide | show | help',
    })
    const id = await $.session.id()
    await update($, sessionId, () => id)
    const own = (await $.store.get(`${SESSION_KEY_PREFIX}${id}`)) as WatchedPr[] | undefined
    const legacy = ((await $.store.get(LEGACY_KEY)) as WatchedPr[] | undefined) ?? []
    const stored = own ?? legacy.filter(p => (p.sessions ?? []).includes(id))
    const now = await $.clock.now()
    await update($, prs, list => mergeLists(list.map(normalize), stored.map(normalize), now))
    await save($)
    await syncOthers($)
    $.clock.every(OTHERS_SYNC_MS, () => void syncOthers($))
    $.clock.after(0, () => void pruneAbandonedSessions($))
    const storedStyle = String((await $.store.get(STYLE_KEY)) ?? '')
    const savedStyle = LEGACY_STYLES[storedStyle] ?? (storedStyle as BandStyle)
    if (BAND_STYLES.includes(savedStyle)) {
      await update($, style, () => savedStyle)
    }
    const savedMode = (await $.store.get(MODE_KEY)) as BandMode | undefined
    if (savedMode && BAND_MODES.includes(savedMode)) {
      await update($, mode, () => savedMode)
    }
    if ((await $.store.get(FOCUS_KEY)) === true) {
      await update($, isFocused, () => true)
    }
    await syncTone($)
    $.clock.every(TICK_MS, () => void refresh($, settings))
    $.clock.after(0, () => void refresh($, settings))
    if (settings.tasks) {
      $.clock.after(0, () => void detecting(syncPlans($, settings)))
      $.clock.every(PLANS_SCAN_MS, () => void syncPlans($, settings))
    }
    if (settings.currentBranch) {
      $.clock.after(0, () =>
        void detecting(
          currentBranchSeeds(ioOf($), settings).then(async seeds => {
            for (const seed of seeds) {
              await watch($, seed, settings)
            }
          }),
        ),
      )
    }

    return next(e)
  })

  on('command.run', { command: 'pr-watch' }, async ($, e) => {
    const [verb = '', arg = ''] = e.args.trim().split(/\s+/)

    if (verb === 'rm' && arg) {
      const items = targetsOf(e.args.trim().slice(2))
      const keys = items.map(item => parseTarget(item, settings)?.key).filter(Boolean)
      const ids = items.filter(item => /^\d+$/.test(item)).map(Number)
      await remove($, pr => !(keys.includes(pr.key) || ids.includes(pr.id)), settings)
      return { text: `Stopped watching ${items.join(', ')}.` }
    }
    if (verb === 'help') {
      return { text: helpText() }
    }
    if (verb === 'mine') {
      const { seeds, errors } = await mySeeds(ioOf($), settings)
      const here = await sessionRepo(ioOf($), settings)
      const local = seeds.filter(seed => inRepo(seed, here))
      const elsewhere = seeds.filter(seed => !inRepo(seed, here))
      for (const seed of local) {
        await watch($, seed, settings)
      }
      for (const seed of elsewhere) {
        await catalog($, seed, settings)
      }
      const where = here ? `${here.provider === 'github' ? `${here.owner}/` : ''}${here.repo}` : 'this session (no known repo here)'
      const lines = seeds.length === 0
        ? ['No open PRs of yours found.']
        : [
            `Watching ${local.length} of your open PRs from ${where}.`,
            ...(elsewhere.length > 0 ? [`${elsewhere.length} from other repos are in the overview (all filter): use "+ watch here" on the ones that belong to this session.`] : []),
          ]
      return { text: [...lines, ...errors.map(error => `! ${error}`)].join('\n') }
    }
    if (verb === 'all' || verb === 'overview') {
      await openOverview($)
      return { text: 'Opened the PR overview.' }
    }
    if (verb === 'mode') {
      if (BAND_MODES.includes(arg as BandMode)) {
        await update($, mode, () => arg as BandMode)
        await $.store.set(MODE_KEY, arg)
      } else {
        await cycleMode($)
      }
      return { text: `Band mode: ${await read($, mode)}.` }
    }
    if (verb === 'focus') {
      if (arg && arg !== 'on' && arg !== 'off') {
        return { text: 'Use /pr-watch focus [on|off].' }
      }
      const isOn = await setFocus($, arg ? arg === 'on' : undefined)
      return { text: isOn ? 'Focus on: the band shows only PRs that need you.' : 'Focus off: the band shows every PR.' }
    }
    if (verb === 'clear-all') {
      const cleared = await clearSession($, settings)
      return { text: cleared === 0 ? 'No PRs in this session.' : `Stopped watching ${cleared} PR(s) in this session.` }
    }
    if (verb === 'clear') {
      await remove($, p => !p.isDone, settings)
      return { text: 'Removed finished PRs.' }
    }
    if (verb === 'hide' || verb === 'show') {
      await update($, isHidden, () => verb === 'hide')
      await syncStatus($, settings)
      return { text: verb === 'hide' ? 'Band hidden; summary moved to the status line.' : 'Band visible.' }
    }
    if (verb === 'style') {
      if (arg && BAND_STYLES.includes(arg as BandStyle)) {
        await setStyle($, arg as BandStyle)
        return { text: `Band style: ${arg}.` }
      }
      if (!arg) {
        await cycleStyle($)
        return { text: `Band style: ${await read($, style)}.` }
      }
      return { text: `Styles: ${BAND_STYLES.join(', ')}.` }
    }
    if (verb) {
      const lines: string[] = []
      for (const item of targetsOf(e.args)) {
        const target = parseTarget(item, settings)
        lines.push(target ? WATCH_ANSWERS[await watch($, target, settings)](label(target)) : `Could not parse "${item}". Use an ADO id, a PR URL or owner/repo#N.`)
      }
      return { text: lines.join('\n') }
    }

    const list = await visible($, settings)
    const lines = list.map(p => `${heading(p)} · ${describe(p.phase, p.checks)}`)
    const empty = pendingDetections > 0 ? 'No PRs yet: still checking the current branch and task PRs, try again in a few seconds.' : 'No PRs being watched.'
    return { text: lines.length === 0 ? empty : lines.join('\n') }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const startedAt = await $.clock.now()
    const ran = await next(e)
    if (ran.deny !== undefined) {
      return ran
    }
    const output = ran.text ?? ''
    if (settings.ado && ADO_PR_CREATE.test(e.command)) {
      for (const id of parsePrIds(output, e.command)) {
        await watch($, { key: adoKey(id), provider: 'ado', id, repo: '' }, settings)
      }
      $.clock.after(0, () => void watchRecentlyCreated($, startedAt - RECENT_SLACK_MS, settings).catch(() => undefined))
    }
    if (/\bgh\s+pr\s+create\b/.test(e.command)) {
      for (const ref of parseGithubRefs(output, settings.githubHosts)) {
        await watch($, { key: githubKey(ref), provider: 'github', id: ref.number, host: ref.host, owner: ref.owner, repo: ref.repo }, settings)
      }
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const result = await next(e)
    await update($, tone, () => toneOf(e.value))

    return result
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__azure-devops__repo_pull_request_write' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.text && !ran.isError) {
      for (const id of parsePrIds(ran.text)) {
        await watch($, { key: adoKey(id), provider: 'ado', id, repo: '' }, settings)
      }
    }

    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await visible($, settings)
    if (e.props.hasSurvey || list.length === 0 || (await read($, isHidden))) {
      return next(e)
    }

    return drawBand($, $.ui.resolve(e), settings, e.props.bodyColumns)
  })

  on('ui.render', { component: 'Pane', requestId: OVERVIEW }, async ($, e) => drawOverview($, $.ui.resolve(e), settings, e.props.bodyColumns))
}
