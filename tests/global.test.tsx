import { describe, expect, test } from 'claude-code/testing'

import { compactWindow, costOf, globalView, priceOf, segmentsOf, setPriceOverrides } from '../hooks/register'
import type { GlobalScan, Observation, ScanRow, Vec } from '../types'

const M = 1_000_000
const HOUR = 3_600_000
const NOW = Date.parse('2026-10-10T02:00:00Z')

const rows: ScanRow[] = [
  ['2026-10-09', 10, 'Code/demo', 'claude-opus-5-5', M, 0, 0, 0, 0],
  ['2026-10-10', 10, 'Projects/oss', 'claude-sonnet-5-5', 0, M, 0, 0, 0],
  ['2026-08-01', 3, 'Workspaces/sys', 'claude-opus-5', M, 0, 0, 0, 0],
  ['2026-10-10', 9, 'Workspaces/sys', '<synthetic>', 5, 0, 0, 0, 0],
]
const scanWith = (windowCostTokens: number): GlobalScan => ({
  rows,
  windows: { five_hour: { start: NOW - 2 * HOUR, byModel: { 'claude-opus-5-5': [windowCostTokens, 0, 0, 0, 0] }, byProject: {} } },
  observations: [],
  today: '2026-10-10',
  tzOffsetMin: 480,
  files: 3,
  readBytes: 2048,
  ms: 12,
  at: NOW,
})
const five = (percentUsed: number) => ({ kind: 'five_hour', percentUsed, resetsAt: new Date(NOW + 3 * HOUR).toISOString() })

async function must(ui: { find: (q: never) => Promise<unknown> }, query: object): Promise<void> {
  if ((await ui.find(query as never)) === undefined) {
    throw new Error(`nothing drawn matches ${String(JSON.stringify(query, (k, v) => (v instanceof RegExp ? String(v) : v)))}`)
  }
}

describe('prices', () => {
  test('per kind of token, by id or its longest prefix', () => {
    expect(costOf('claude-opus-5-5', [M, M, M, M, M])).toBe(4 + 20 + 0.2 + 5 + 8)
    expect(priceOf('claude-opus-5-5-20261001')?.[0]).toBe(4)
    expect(priceOf('claude-opus-5')?.[0]).toBe(5)
    expect(priceOf('<synthetic>')).toBeNull()
  })

  test('new model IDs use their full price vectors, including suffixed IDs', () => {
    const latest: Record<string, Vec> = {
      'claude-opus-5-6': [4, 20, 0.2, 5, 8],
      'claude-sonnet-5-6': [2, 10, 0.1, 2.5, 4],
      'claude-fable-5-2': [8, 40, 0.2, 10, 16],
      'claude-mythos-5-2': [8, 40, 0.2, 10, 16],
    }
    for (const [model, prices] of Object.entries(latest)) {
      expect(priceOf(model)).toEqual(prices)
      expect(priceOf(model + '-snapshot')).toEqual(prices)
      expect(costOf(model, [0, 0, M, 0, 0])).toBe(prices[2])
      expect(costOf(model, [M, M, M, M, M])).toBe(prices.reduce((a, b) => a + b, 0))
    }
    expect(priceOf('claude-opus-5-5')).toEqual([4, 20, 0.2, 5, 8])
    expect(priceOf('claude-sonnet-5-5')).toEqual([2, 10, 0.1, 2.5, 4])
    expect(priceOf('claude-fable-5-1')).toEqual([10, 50, 0.25, 12.5, 20])
  })

  test('a custom price still overrides a new default and its suffixed IDs', () => {
    setPriceOverrides({ 'claude-opus-5-6': [1, 2, 3, 4, 5] })
    try {
      expect(priceOf('claude-opus-5-6')).toEqual([1, 2, 3, 4, 5])
      expect(priceOf('claude-opus-5-6-snapshot')).toEqual([1, 2, 3, 4, 5])
      expect(priceOf('claude-opus-5-5')).toEqual([4, 20, 0.2, 5, 8])
    } finally {
      setPriceOverrides({})
    }
    expect(priceOf('claude-opus-5-6')).toEqual([4, 20, 0.2, 5, 8])
  })
})

describe('global view', () => {
  test('the last 30 days by day, project, model and hour', () => {
    const g = globalView(scanWith(M), '30d')
    expect(g.days).toBe(2)
    expect(g.totalCost).toBe(4 + 10)
    expect(g.byProject.map(p => p.project)).toEqual(['Projects/oss', 'Code/demo', 'Workspaces/sys'])
    expect(g.daily.map(d => d.day)).toEqual(['2026-10-09', '2026-10-10'])
    expect(g.hourly[10]).toBe(7)
    expect(g.unpriced).toEqual(['<synthetic>'])
  })

  test('hourly predictions count idle dates and use only completed local dates', () => {
    const model = 'claude-opus-5-5'
    const scan: GlobalScan = { ...scanWith(0), rows: [
      ['2026-09-01', 12, 'p', model, 0, M, 0, 0, 0],
      ['2026-10-09', 18, 'p', model, 0, 29 * M, 0, 0, 0],
      ['2026-10-10', 9, 'p', model, 0, 20 * M, 0, 0, 0],
    ] }
    const view = globalView(scan, '30d')
    // 29 completed dates in range, including the 28 with no use. Today's morning is in totals.
    expect(view.hourlyByModel[model]![18]![1]).toBe(20)
    expect(view.hourlyByModel[model]![9]![1]).toBe(0)
    expect(view.totalCost).toBe(980)
  })

  test('all of history', () => {
    const g = globalView(scanWith(M), 'all')
    expect(g.days).toBe(31 + 30 + 10)
    expect(g.totalCost).toBe(19)
    expect(g.daily[0]?.day).toBe('2026-08-01')
  })
})

test('the pane switches to the global view, scans, and changes range', { options: { language: 'zh' } }, async ($, on) => {
  const runs: { argv: readonly string[]; stdin?: string }[] = []
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel: () => undefined } }) as never)
  on('clock.sleep', () => ({ value: undefined }) as never)
  const store: Record<string, unknown> = {}
  on('store.get', ($: unknown, e: { key: string }) => ({ value: store[e.key] }) as never)
  on('store.set', ($: unknown, e: { key: string; value: unknown }) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('fs.read', () => ({ value: '{}' }) as never)
  on('env.get', ($: unknown, e: { name: string }) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }) as never)
  on('process.run', ($: unknown, e: { argv: readonly string[]; init?: { stdin?: string } }) => {
    runs.push({ argv: e.argv, stdin: e.init?.stdin })
    return { value: { exitCode: 0, stdout: JSON.stringify(scanWith(M)), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('session.measure', ($: unknown, e: { changed: string[] }) => ({ changed: e.changed }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.measure({
    context: { tokens: 1000, window: 200_000, percent: 1 },
    rateLimits: [five(40)],
    cost: { usd: 1 },
    changed: ['context', 'rateLimits', 'cost'],
  } as never)

  const pane = {
    plugin: 'token-almanac',
    component: 'Pane' as const,
    requestId: 'token-almanac',
    props: { title: 'Token 用量', isFocused: true, bodyColumns: 80, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 80 }, view: {} },
  }
  const first = await $.ui.mount({ ...pane, surface: 'terminal' })
  await first.press({ key: 'tab-global' })
  await first.unmount()
  // The scanner ran over the whole projects folder, given the window's start and the readings.
  expect(runs[0]?.argv.slice(2)).toEqual(['global', 'C:/Users/me/.claude/projects', 'C:/Users/me/.claude/token-almanac/cache.json'])
  const input = JSON.parse(runs[0]?.stdin ?? '{}') as { windows: Record<string, number>; readings: unknown[] }
  expect(input.windows).toEqual({ five_hour: NOW + 3 * HOUR - 5 * HOUR })
  expect(input.readings).toEqual([[NOW, 'five_hour', 40, NOW + 3 * HOUR]])
  // Reopened within a minute, the view shows what it has and reads nothing again.
  const again = await $.ui.mount({ ...pane, surface: 'terminal' })
  await again.press({ key: 'tab-session' })
  await again.press({ key: 'tab-global' })
  expect(runs).toHaveLength(1)
  await again.unmount()

  for (const surface of ['terminal', 'desktop'] as const) {
    const p = await $.ui.mount({ ...pane, surface })
    // The desktop sets its lists in drawn cards; the terminal writes them as text.
    const shows = async (text: string) => (surface === 'desktop' ? expect(JSON.stringify(await p.findAll({ type: 'Svg' }))).toContain(text) : must(p, { text }))
    await must(p, { text: /3 个文件 · 刚刚更新/ })
    // The range's total heads the days, with the daily average.
    await must(p, { text: '$14.00' })
    await must(p, { text: /近 30 天折算 · 日均 \$7\.00/ })
    // The breakdown and how the estimates are made stay folded until asked for.
    expect(await p.find({ text: /未定价/ })).toBeUndefined()
    await must(p, { text: '模型、项目' })
    await p.press({ key: 'basis' })
    await must(p, { text: /未定价、按 0 计：<synthetic>/ })
    await p.press({ key: 'details' })
    await shows('Projects/oss')
    await p.press({ key: 'details' })
    await p.press({ key: 'basis' })
    if (surface === 'desktop') await must(p, { type: 'Svg' })
    else await must(p, { text: /10-09/ })
    await p.unmount()
  }

  const p = await $.ui.mount({ ...pane, surface: 'terminal' })
  await p.press({ key: 'range-all' })
  await must(p, { text: /全部折算 · 日均/ })
  await p.press({ key: 'tab-session' })
  await must(p, { text: '构成' })
  await p.unmount()
})

test('a window that has reset goes into the history: its readings leave the log, and the fit still reads it', { options: { language: 'zh' } }, async ($, on) => {
  const closed = NOW - HOUR
  const open = NOW + 3 * HOUR
  const store: Record<string, unknown> = {
    readings: [
      ...Array.from({ length: 61 }, (_, i) => [closed - 5 * HOUR + i * 60_000, 'five_hour', i, closed]),
      ...Array.from({ length: 21 }, (_, i) => [open - 5 * HOUR + i * 60_000, 'five_hour', i, open]),
    ],
  }
  const sent: number[] = []
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel: () => undefined } }) as never)
  on('clock.after', () => ({ deny: 'test' }) as never)
  on('clock.sleep', () => ({ value: undefined }) as never)
  on('store.get', ($: unknown, e: { key: string }) => ({ value: store[e.key] }) as never)
  on('store.set', ($: unknown, e: { key: string; value: unknown }) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('fs.read', () => ({ value: '{}' }) as never)
  on('env.get', ($: unknown, e: { name: string }) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }) as never)
  // The scanner turns each reading it is sent into an observation with exact spend: 1,000 output
  // tokens of Opus 5.5 per point.
  on('process.run', ($: unknown, e: { init?: { stdin?: string } }) => {
    const readings = (JSON.parse(e.init?.stdin ?? '{}') as { readings: [number, string, number, number][] }).readings
    sent.push(readings.length)
    const observations = readings.map(([t, kind, pct, resetsAt]) => ({ t, kind, y: pct / 100, resetsAt, hit: false, exact: true, byModel: { 'claude-opus-5-5': [0, pct * 1000, 0, 0, 0] } }))
    return { value: { exitCode: 0, stdout: JSON.stringify({ ...scanWith(0), observations }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('session.measure', ($: unknown, e: { changed: string[] }) => ({ changed: e.changed }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.measure({ context: { tokens: 1000, window: 200_000, percent: 1 }, rateLimits: [five(25)], cost: { usd: 1 }, changed: ['rateLimits'] } as never)

  const pane = {
    plugin: 'token-almanac',
    component: 'Pane' as const,
    requestId: 'token-almanac',
    props: { title: 'Token 用量', isFocused: true, bodyColumns: 80, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 80 }, view: {} },
  }
  const p = await $.ui.mount({ ...pane, surface: 'terminal' })
  await p.press({ key: 'tab-global' })
  // The closed window is in the history, cut to the readings the fit closes its pieces on, making
  // the same pieces; the log keeps the open window.
  const archive = store.archive as Observation[]
  const whole = Array.from({ length: 61 }, (_, i) => ({ t: closed - 5 * HOUR + i * 60_000, kind: 'five_hour', y: i / 100, resetsAt: closed, hit: false, exact: true, byModel: { 'claude-opus-5-5': [0, i * 1000, 0, 0, 0] as Vec } }))
  expect(archive).toEqual(compactWindow(whole))
  expect(segmentsOf('five_hour', archive)).toEqual(segmentsOf('five_hour', whole))
  expect(archive.length >= 10 && archive.length <= 12).toBe(true)
  expect((store.readings as [number, string, number, number][]).every(r => r[3] === open)).toBe(true)
  // The next scan is sent the open window's readings only, and the fit still has the closed one's
  // pieces besides the open one's.
  await p.press({ key: 'rescan' })
  expect(sent).toEqual([83, 22])
  await p.press({ key: 'basis' })
  const head = await p.find({ text: /\d+ 段/ })
  expect(Number(/(\d+) 段/.exec(JSON.stringify(head))?.[1]) > archive.length).toBe(true)
  await p.unmount()
})

test('on the desktop a scan does not redraw every frame, and a refresh does not hold the press', { options: { language: 'zh' } }, async ($, on) => {
  let now = NOW
  let runs = 0
  const every: number[] = []
  const after: number[] = []
  on('clock.now', () => ({ value: now }))
  // Periods are noted and refused, so no interval runs; waits are noted and let through.
  on('clock.every', ($: unknown, e: { ms: number }) => (every.push(e.ms), { deny: 'test' }) as never)
  on('clock.after', ($: unknown, e: { ms: number }) => (after.push(e.ms), { value: undefined }) as never)
  on('clock.sleep', () => ({ value: undefined }) as never)
  const store: Record<string, unknown> = {}
  on('store.get', ($: unknown, e: { key: string }) => ({ value: store[e.key] }) as never)
  on('store.set', ($: unknown, e: { key: string; value: unknown }) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('fs.read', () => ({ value: '{}' }) as never)
  on('env.get', ($: unknown, e: { name: string }) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }) as never)
  on('process.run', () => ((runs += 1), { value: { exitCode: 0, stdout: JSON.stringify(scanWith(M)), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  on('session.measure', ($: unknown, e: { changed: string[] }) => ({ changed: e.changed }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.measure({ context: { tokens: 1000, window: 200_000, percent: 1 }, rateLimits: [five(40)], cost: { usd: 1 }, changed: ['rateLimits'] } as never)

  const pane = {
    plugin: 'token-almanac',
    component: 'Pane' as const,
    requestId: 'token-almanac',
    props: { title: 'Token 用量', isFocused: true, bodyColumns: 80, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 80 }, view: {} },
  }
  const p = await $.ui.mount({ ...pane, surface: 'desktop' })
  // The first scan runs in the open: the press waits for it.
  await p.press({ key: 'tab-global' })
  expect(runs).toBe(1)
  // Two minutes on, the figures are refreshed behind the view, after the press has returned.
  now += 2 * 60_000
  await p.press({ key: 'tab-session' })
  const waits = after.length
  await p.press({ key: 'tab-global' })
  expect(after.slice(waits)).toContain(0)
  await must(p, { text: /3 个文件/ })
  // No scan asked the desktop for a redraw every frame.
  expect(every.filter(ms => ms < 1000)).toEqual([])
  await p.unmount()
})

test('a redraw keeps the press handles of the buttons it leaves as they were', { options: { language: 'zh', motion: 'off' } }, async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ deny: 'test' }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('clock.sleep', () => ({ value: undefined }) as never)
  const store: Record<string, unknown> = {}
  on('store.get', ($: unknown, e: { key: string }) => ({ value: store[e.key] }) as never)
  on('store.set', ($: unknown, e: { key: string; value: unknown }) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('fs.read', () => ({ value: '{}' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(scanWith(M)), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  on('session.measure', ($: unknown, e: { changed: string[] }) => ({ changed: e.changed }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const measure = (percent: number) =>
    $.session.measure({ context: { tokens: 1000, window: 200_000, percent: 1 }, rateLimits: [five(percent)], cost: { usd: 1 }, changed: ['rateLimits'] } as never)
  await measure(40)
  const p = await $.ui.mount({
    plugin: 'token-almanac',
    component: 'Pane',
    requestId: 'token-almanac',
    surface: 'desktop',
    props: { title: 'Token 用量', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 80 }, view: {} },
  } as never)
  // Each Button's press handle, by key, as the surface holds it.
  const handles = async () => {
    const out: Record<string, number> = {}
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return
      const element = node as { type?: string; props?: { key?: string }; press?: { handle?: number }; children?: unknown[] }
      if (element.type === 'Button' && element.props?.key !== undefined && element.press?.handle !== undefined) out[element.props.key] = element.press.handle
      for (const child of element.children ?? []) walk(child)
    }
    walk(await p.drawn())
    return out
  }
  const before = await handles()
  expect(Object.keys(before)).toEqual(expect.arrayContaining(['tab-session', 'tab-global', 'close']))
  // The limit moves: the figures are drawn again, the buttons are the ones the desktop holds.
  const drawn = JSON.stringify(await p.drawn())
  await measure(41)
  expect(JSON.stringify(await p.drawn())).not.toBe(drawn)
  expect(await handles()).toEqual(before)
  // A button that looks otherwise is a new one.
  await p.press({ key: 'tab-global' })
  const after = await handles()
  expect(after['tab-global']).not.toBe(before['tab-global'])
  expect(after['close']).toBe(before['close'])
  await p.unmount()
})

test('the global view leads with what each window holds and has left', { options: { language: 'zh' } }, async ($, on) => {
  // Two limit hits on Pro, at $60 and $100 of Opus 5.5 output; this window has spent $20 so far.
  const hit = (t: number, outputTokens: number) => ({
    t,
    kind: 'five_hour',
    y: 1,
    resetsAt: t + HOUR,
    hit: true,
    byModel: { 'claude-opus-5-5': [0, outputTokens, 0, 0, 0] as [number, number, number, number, number] },
  })
  const scan: GlobalScan = {
    ...scanWith(0),
    windows: { five_hour: { start: NOW - 2 * HOUR, byModel: { 'claude-opus-5-5': [0, M, 0, 0, 0] }, byProject: {} } },
    observations: [hit(NOW - 100 * HOUR, 3 * M), hit(NOW - 50 * HOUR, 5 * M)],
  }
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel: () => undefined } }) as never)
  on('clock.sleep', () => ({ value: undefined }) as never)
  const store: Record<string, unknown> = {}
  on('store.get', ($: unknown, e: { key: string }) => ({ value: store[e.key] }) as never)
  on('store.set', ($: unknown, e: { key: string; value: unknown }) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('fs.read', () => ({ value: '{}' }) as never)
  on('env.get', ($: unknown, e: { name: string }) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(scan), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never)
  on('session.measure', ($: unknown, e: { changed: string[] }) => ({ changed: e.changed }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.measure({ context: { tokens: 1000, window: 200_000, percent: 1 }, rateLimits: [five(25)], cost: { usd: 1 }, changed: ['rateLimits'] } as never)

  const pane = {
    plugin: 'token-almanac',
    component: 'Pane' as const,
    requestId: 'token-almanac',
    props: { title: 'Token 用量', isFocused: true, bodyColumns: 80, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 80 }, view: {} },
  }
  const first = await $.ui.mount({ ...pane, surface: 'terminal' })
  await first.press({ key: 'tab-global' })
  // No plan picked yet: the controls ask for one.
  await must(first, { text: /选择你的套餐/ })
  await first.select({ key: 'plan', value: 'pro' })
  await first.unmount()
  expect((store.planChoices as { plan: string }[]).map(c => c.plan)).toEqual(['pro'])
  for (const surface of ['terminal', 'desktop'] as const) {
    const p = await $.ui.mount({ ...pane, surface })
    // What is left leads, under the limit's bar; what a whole window holds and the past hits are
    // in how the estimates are made, named by how sure they are.
    await must(p, { text: /5 小时 低/ })
    await p.press({ key: 'basis' })
    const drawn = JSON.stringify(await p.drawn())
    // About $80 a window: $20 so far is a quarter of it, and three quarters are left.
    const cap = Number(/整窗 ≈ \$(\d+)/.exec(drawn)?.[1])
    const left = Number(/剩余 ≈ \$(\d+)/.exec(drawn)?.[1])
    expect(cap > 60 && cap < 100).toBe(true)
    expect(Math.abs(left - cap * 0.75) <= 1).toBe(true)
    expect(drawn).toMatch(/2 次触限(",")? · 触限时折合 \$60–\$100/)
    // The desktop draws the fit as an interval plot against output.
    if (surface === 'desktop') expect(drawn).toContain('每 API 美元相对 output')
    await p.press({ key: 'basis' })
    await p.unmount()
  }
})
