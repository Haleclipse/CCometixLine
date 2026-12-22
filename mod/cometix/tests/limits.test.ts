import { describe as group, expect, test } from 'claude-code/testing'
import { merge, modelIn, readLimits } from '../hooks/limits'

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
    expect(merge(known, next)).toEqual({ ...known, fiveHour: { used: 30, resetsAt: 5 } })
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
})
