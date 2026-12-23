import type { On } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

const START = 1_798_000_000
const WEEK = 7 * 86_400
const PACE = 'mcp__cometix__pace'
const OPUS = 'claude-opus-5-6'
const ON = { options: { pace_agents: true } }
const SUMMARY = [{ role: 'user' as const, text: 'So far.', toolUses: [] }]
const COMPOSE = { model: OPUS, promptModel: OPUS, surfaces: [], tools: [], outputStyle: null, traits: [] }

// The engine beneath the mod.
function engine(on: On, kept?: Record<string, unknown>) {
  const clock = mock.clock(on, { now: START * 1_000 })
  const seen = {
    steps: [] as { model: string; effort?: string | number }[],
    contexts: [] as (readonly string[] | undefined)[],
    files: [] as string[],
    tools: [] as string[],
    isFailing: false,
    session: 's1',
    /** What the store holds under `limits`. */
    kept,
  }
  on('store.get', () => ({ value: seen.kept }))
  on('store.set', () => ({ value: undefined }))
  on('fs.read', () => ({ value: JSON.stringify({ dir: '/b' }) }))
  on('fs.write', (_, e) => {
    seen.files.push(String(e.text))
    return { value: undefined }
  })
  on('session.id', () => ({ value: seen.session }))
  on('session.model', () => ({ value: OPUS }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.compact', () => ({ messages: SUMMARY }))
  on('agent.list', () => ({ value: [] }))
  on('tool.register', (_, e) => {
    seen.tools.push(e.name)
    return { value: { tool: `mcp__cometix__${e.name}` } } as never
  })
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are.', scope: 'shared' }] }))
  on('prompt.submit', (_, e) => {
    seen.contexts.push(e.context)
    return { text: e.text, context: e.context }
  })
  on('tool.call', () => ({ result: 'ran' }))
  on('turn.step', async function* (_, e) {
    seen.steps.push({ model: e.model, effort: e.effort })
    const usage = seen.isFailing
      ? null
      : {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          model: e.model.startsWith('claude-') ? e.model : `claude-${e.model}-5-6`,
        }
    const stopReason = seen.isFailing ? null : ('end_turn' as const)
    if (usage) yield { kind: 'stop' as const, stopReason, usage }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason, usage }
  })
  return { clock, seen }
}

// What an earlier session left: half the week gone, 50% used of both limits
// unless said otherwise.
const kept = (used: number, fable = 50) => ({
  at: START * 1_000,
  limits: {
    sevenDay: { used, resetsAt: START + WEEK / 2 },
    models: { fable: { used: fable, resetsAt: START + WEEK / 2 } },
  },
  scopes: { f1: 'fable' },
})

async function step($: Engine, index = 0, session: { model?: string; effort?: 'high' | 'max' } = {}) {
  const e = { turnId: 't', index, model: OPUS, effort: 'high' as const, messageCount: 1, ...session }
  for await (const _ of $.turn.step(e)) {
  }
}

const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
const say = ($: Engine) => $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'user' } } as never)
const pace = ($: Engine, input: { model?: string; effort?: string; agentId?: string }) =>
  $.tool.call({ tool: PACE, ...input } as never)

test('off, the mod changes nothing', async ($, on) => {
  const { clock, seen } = engine(on, kept(50))
  await start($)
  await say($)
  await step($)
  expect(seen.tools).toEqual([])
  expect(seen.contexts).toEqual([undefined])
  expect(seen.steps).toEqual([{ model: OPUS, effort: 'high' }])
  expect((await $.prompt.compose(COMPOSE)).sections.length).toBe(1)
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
  // The last session's figures aren't passed off as this one's.
  await clock.advance(200)
  expect(JSON.parse(seen.files.at(-1) ?? '{}').limits).toEqual([])
})

test('tells the agent what is left, and again when it moves', ON, async ($, on) => {
  const { clock, seen } = engine(on, kept(50))
  // The mod reads the store as a session starts.
  const reads = async (weekly: number) => {
    seen.kept = kept(weekly)
    await start($)
  }
  await start($)
  expect(seen.tools).toEqual(['pace'])
  const composed = await $.prompt.compose(COMPOSE)
  expect(composed.sections.map((s) => s.id)).toEqual(['intro', 'cometix:pacing'])
  for (const part of ['# Quota pacing', '- critical: no subagents', PACE, "don't choose Fable"]) {
    expect(composed.sections[1]?.text).toContain(part)
  }

  await say($)
  expect(seen.contexts[0]?.[0]).toContain('weekly limit, every model: 50% used, resets in 3d 12h. Rating: steady')
  // The last session's account may have been another, so Fable waits.
  expect(seen.contexts[0]?.[0]).not.toContain('Fable')
  expect(seen.contexts[0]?.[0]).toContain(`The user's setting for you: ${OPUS}.`)
  // Nothing moved: nothing to say. Two points are not news; six are.
  await say($)
  await reads(52)
  await say($)
  await reads(56)
  await say($)
  expect(seen.contexts.slice(1, 3)).toEqual([undefined, undefined])
  expect(seen.contexts[3]?.[0]).toContain('every model: 56% used')

  // Within a turn only a worse rating is told, once, with a tool's result.
  const run = () => $.tool.call({ tool: 'Bash', command: 'ls' })
  expect((await run()).context).toBe(undefined)
  await reads(80)
  expect((await run()).context?.[0]).toContain('80% used')
  expect((await run()).context).toBe(undefined)

  // A compaction may have dropped the note; an hour makes it old.
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  await say($)
  expect(seen.contexts[4]?.[0]).toContain('80% used')
  await clock.advance(3_600_000)
  await say($)
  expect(seen.contexts[5]?.[0]).toContain('(read 1h ago; more may be used by now)')
})

test('the agent moves itself, until the user picks otherwise', ON, async ($, on) => {
  const { clock, seen } = engine(on, kept(50))
  await start($)
  await step($)
  const said = await pace($, { model: 'sonnet', effort: 'low' })
  expect(String(said.result)).toContain('On Sonnet from your next step')
  await step($, 1)
  expect(seen.steps[1]).toEqual({ model: 'sonnet', effort: 'low' })
  // Mid-turn the engine keeps the old effort, so only the model shows yet.
  const shown = async () => {
    await clock.advance(200)
    return JSON.parse(seen.files.at(-1) ?? '{}').pace
  }
  expect(await shown()).toEqual({ model: 'claude-sonnet-5-6' })
  await step($, 0)
  expect(await shown()).toEqual({ model: 'claude-sonnet-5-6', effort: 'low' })

  // The user changes the effort, then the model: each ends its own choice.
  await step($, 0, { effort: 'max' })
  expect(seen.steps[3]).toEqual({ model: 'sonnet', effort: 'max' })
  await step($, 0, { model: 'claude-haiku-5-5', effort: 'max' })
  expect(seen.steps[4]).toEqual({ model: 'claude-haiku-5-5', effort: 'max' })
  expect(await shown()).toEqual({})
})

test("another session's settings are not told as this one's", ON, async ($, on) => {
  const { seen } = engine(on, kept(50))
  await start($)
  await step($, 0, { effort: 'max' })
  await say($)
  expect(seen.contexts[0]?.[0]).toContain(`${OPUS} at max effort.`)
  seen.session = 's2'
  await say($)
  expect(seen.contexts[1]?.[0]).toContain(`The user's setting for you: ${OPUS}.`)
})

test('a chosen model that fails is given up', ON, async ($, on) => {
  const { seen } = engine(on, kept(50))
  await start($)
  await step($)
  await pace($, { model: 'sonnet' })
  seen.isFailing = true
  await step($, 1)
  seen.isFailing = false
  await step($, 2)
  expect(seen.steps.map((s) => s.model)).toEqual([OPUS, 'sonnet', OPUS])
})

test('refuses what the limits rule out', ON, async ($, on) => {
  const { seen } = engine(on, kept(50))
  await start($)
  await step($)
  expect((await pace($, {})).deny).toContain('Give a model')
  expect((await pace($, { model: 'gpt' })).deny).toContain('model is one of')
  expect((await pace($, { effort: 'low', agentId: 'a1' })).deny).toContain('main conversation')
  // Its own family is the user's setting, whatever the version, and ends a
  // choice made before.
  await pace($, { model: 'sonnet' })
  await step($, 1)
  expect(String((await pace($, { model: 'opus' })).result)).toContain(`user's model (${OPUS})`)
  await step($, 2)
  expect(seen.steps.slice(1).map((s) => s.model)).toEqual(['sonnet', OPUS])
  seen.kept = kept(100)
  await start($)
  expect((await pace($, { model: 'sonnet' })).deny).toContain('every model is used up')
})

test('no Fable limit seen: Fable could be billed, so it is refused', ON, async ($, on) => {
  engine(on)
  await start($)
  await step($)
  expect((await pace($, { model: 'fable' })).deny).toContain('may be billed separately')
})
