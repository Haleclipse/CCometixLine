import { describe as group, expect, test } from 'claude-code/testing'
import { barred, describe, merge, modelIn, rate, readLimits, rows, span } from '../hooks/limits'

const P = 'anthropic-ratelimit-unified-'
const NOW = 1_798_000_000
const DAY = 86_400

// The headers of a Fable response and of another model's, as Claude Code
// 2.1.354 receives them.
const FABLE = {
  [`${P}status`]: 'allowed_warning',
  [`${P}5h-utilization`]: '0.2',
  [`${P}5h-reset`]: String(NOW + 13_800),
  [`${P}7d-utilization`]: '0.88',
  [`${P}7d-reset`]: String(NOW + DAY),
  [`${P}7d_oi-utilization`]: '0.95',
  [`${P}7d_oi-reset`]: String(NOW + DAY),
  [`${P}usage-scopes`]: JSON.stringify({
    claimed: { usage_scope: '5c0pe', utilization: 0.95, resets_at: NOW + DAY, at_limit: false },
    others: {},
  }),
}
const HAIKU = {
  [`${P}status`]: 'allowed_warning',
  [`${P}5h-utilization`]: '0.2',
  [`${P}5h-reset`]: String(NOW + 13_800),
  [`${P}7d-utilization`]: '0.88',
  [`${P}7d-reset`]: String(NOW + DAY),
  [`${P}usage-scopes`]: JSON.stringify({
    others: { '5c0pe': { utilization: 0.96, resets_at: NOW + DAY, at_limit: false } },
  }),
}

group('limits', () => {
  test('a Fable response states its limit and names its scope', async () => {
    const { limits, scopes } = readLimits(FABLE, 'fable', {})
    expect(limits).toEqual({
      fiveHour: { used: 20, resetsAt: NOW + 13_800 },
      sevenDay: { used: 88, resetsAt: NOW + DAY },
      models: { fable: { used: 95, resetsAt: NOW + DAY } },
    })
    expect(scopes).toEqual({ '5c0pe': 'fable' })
  })

  test('other responses give it once the scope is known, never by a guess', async () => {
    expect(readLimits(HAIKU, 'haiku', {}).limits.models).toEqual({})
    const known = readLimits(HAIKU, 'haiku', { '5c0pe': 'fable' })
    expect(known.limits.models).toEqual({ fable: { used: 96, resetsAt: NOW + DAY } })
    expect(known.scopes).toEqual({ '5c0pe': 'fable' })
  })

  test('a limit a response leaves out keeps its last reading', async () => {
    const known = readLimits(FABLE, 'fable', {}).limits
    const next = readLimits({ [`${P}5h-utilization`]: '0.3', [`${P}5h-reset`]: '5' }, 'opus', {}).limits
    expect(merge(known, next, NOW)).toEqual({ ...known, fiveHour: { used: 30, resetsAt: 5 } })
  })

  test('another account keeps nothing of the last one', async () => {
    const known = readLimits(FABLE, 'fable', {}).limits
    const week = (resetsAt: number) => ({ sevenDay: { used: 1, resetsAt }, models: {} })
    expect(merge(known, week(NOW + 3 * DAY), NOW)).toEqual({ ...week(NOW + 3 * DAY), fiveHour: undefined })
    // The same week, or the next one of the same account, is no such change.
    expect(merge(known, week(NOW + DAY), NOW).models).toEqual(known.models)
    expect(merge(known, week(NOW + 8 * DAY), NOW + DAY).fiveHour).toEqual(known.fiveHour)
  })

  test('says what rules a model out', async () => {
    const limits = (used: number, fable?: number) =>
      rows(
        {
          sevenDay: { used, resetsAt: NOW + DAY },
          models: fable === undefined ? {} : { fable: { used: fable, resetsAt: NOW + DAY } },
        },
        NOW,
      )
    expect(barred('fable', limits(50, 60))).toBe(undefined)
    expect(barred('fable', limits(50, 100))).toContain('Fable only is used up')
    expect(barred('opus', limits(50, 100))).toBe(undefined)
    expect(barred('opus', limits(100))).toContain('every model is used up')
    expect(barred('fable', limits(50))).toContain('may be billed separately')
  })

  test('odd headers leave a limit out', async () => {
    const odd = { [`${P}5h-utilization`]: '', [`${P}7d-utilization`]: 'x', [`${P}usage-scopes`]: '{' }
    expect(readLimits(odd, 'fable', {})).toEqual({
      limits: { fiveHour: undefined, sevenDay: undefined, models: {} },
      scopes: {},
    })
  })

  test('reads the model at the head of a body only', async () => {
    expect(modelIn('{"model":"claude-fable-5-2","messages":[]}')).toBe('claude-fable-5-2')
    expect(modelIn(`{"messages":"${'x'.repeat(2_000)}","model":"claude-opus-5-6"}`)).toBe(undefined)
    expect(modelIn({ base64: '' })).toBe(undefined)
  })

  test('rates what is left against the time left', async () => {
    const week = (used: number, days: number) => rate({ used, resetsAt: NOW + days * DAY }, 7 * DAY, NOW)
    expect(week(0, 7)).toBe('steady')
    expect(week(50, 3.5)).toBe('steady')
    // Much left with little time: it would go unused.
    expect(week(40, 1)).toBe('roomy')
    // The same use is fine late in the week and a problem early.
    expect(week(60, 2)).toBe('steady')
    expect(week(60, 4)).toBe('tight')
    expect(week(60, 6)).toBe('critical')
    // The last few percent are never roomy, however close the reset.
    expect(week(92, 0.1)).toBe('tight')
    expect(week(98, 0.1)).toBe('critical')
    expect(week(100, 1)).toBe('out')
  })

  test('describes the limits still running', async () => {
    const all = rows(readLimits(FABLE, 'fable', {}).limits, NOW)
    expect(describe(all, NOW, 0)).toBe(
      [
        'Quota:',
        '- 5-hour limit, every model: 20% used, resets in 3h 50m. Rating: steady',
        '- weekly limit, every model: 88% used, resets in 1d, gone in about 19h 38m at its average pace. Rating: tight',
        '- weekly limit, Fable only: 95% used, resets in 1d, gone in about 7h 35m at its average pace. Rating: critical',
      ].join('\n'),
    )
    expect(describe(all, NOW, 7_200)).toContain('Quota (read 2h ago; more may be used by now):')
    expect(rows(readLimits(FABLE, 'fable', {}).limits, NOW + DAY)).toEqual([])
    expect([span(20), span(3_600), span(2 * DAY + 4 * 3_600)]).toEqual(['1m', '1h', '2d 4h'])
  })
})
