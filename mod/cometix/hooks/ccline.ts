// The ccline companion mod: a data bridge, nothing else. It watches the
// session from inside Claude Code and writes what the status line's JSON
// lacks to `<ccline home>/bridge/<session id>.json`, which ccline reads when
// it renders. It draws no UI and changes nothing about the session: every
// hook passes its event on untouched.
//
// The rate limits come off the responses Claude Code gets anyway: the mod
// makes no requests of its own.
//
// Quota pacing (the `pace_agents` option, off by default) is the one part
// that acts on the session: it tells the agent what is left of the limits and
// lets it choose its own model and effort through the `pace` tool.
//
// Written by ccline from the copy built into it. Format: src/state/bridge.rs
// in CCometixLine.

import type { EngineInterface, ModelEffort, Register } from 'claude-code'
import {
  type Limits,
  type Rating,
  type Scopes,
  POLICY,
  barred,
  capitalized,
  describe,
  familyOf,
  hasLimits,
  isWorse,
  merge,
  modelIn,
  readLimits,
  rows,
} from './limits'

type $ = EngineInterface

/** Bridge format version; ccline ignores files with another. */
const VERSION = 1
/** Events within this many milliseconds share one write. */
const FLUSH_MS = 200
/** A response that streamed for less than this gives no speed. */
const MIN_STREAM_MS = 100
/** The engine's model requests, and not its token counts. */
const MESSAGES = /\/v1\/messages(\?|$)/
/** A note goes with a prompt again once a limit moved this many points... */
const NOTE_POINTS = 5
/** ...or this many seconds passed. */
const NOTE_EVERY = 3_600
const MODELS = ['fable', 'opus', 'sonnet', 'haiku']
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
/** Puts the user's own model or effort back. */
const RESET = 'session'

type Category = { name: string; kind: string; tokens: number }
type Context = {
  threshold?: number
  auto: boolean
  window?: number
  used?: number
  categories: Category[]
}
/** The main loop's last model request, and how long its last turn took. */
type Turn = {
  model?: string
  ttft_ms?: number
  tps?: number
  /** The last finished turn's wall-clock length. */
  duration_ms?: number
  /** The last request's. */
  output_tokens?: number
  ended_at?: number
}
type Tool = { name: string; since: number; agent?: string }
type Agent = { id: string; type: string; status: string; description?: string }
/** One setting the agent chose for itself, and the user's it stands over. */
type Choice<T> = { to: T; over: string | number | undefined }
type Told = { at: number; limits: Record<string, { used: number; rating: Rating }> }
type Chunk = { kind?: string; usage?: { output_tokens?: number; model?: string } | null }

/** What the bridge holds, kept between events. */
const live = {
  dir: undefined as string | undefined,
  session: undefined as string | undefined,
  context: undefined as Context | undefined,
  turn: undefined as Turn | undefined,
  agents: [] as Agent[],
  tools: new Map<string, Tool>(),
  limits: { models: {} } as Limits,
  /** When `limits` were read, in milliseconds; 0 for never. */
  readAt: 0,
  /** Whether this process read them; else they are the last session's. */
  isFresh: false,
  scopes: {} as Scopes,
  /** The user's model and effort, as the last main-loop request had them. */
  own: {} as { model?: string; effort?: string | number },
  /** The agent's choices; `id` is the model that answered, `isSent` whether
   *  a request has carried the effort yet. */
  model: undefined as (Choice<string> & { id?: string }) | undefined,
  effort: undefined as (Choice<ModelEffort> & { isSent?: boolean }) | undefined,
  told: undefined as Told | undefined,
  isUnsaved: false,
  pending: false,
  seq: 0,
}

// Where to write: the path the installer left beside the mod, else the
// home ccline uses by default.
async function where($: $): Promise<string | undefined> {
  if (live.dir !== undefined) return live.dir
  try {
    const saved = JSON.parse(String(await $.fs.read(`${$.plugin.root}/bridge.json`)))
    if (typeof saved?.dir === 'string' && saved.dir !== '') live.dir = saved.dir
  } catch {}
  if (live.dir === undefined) {
    const own = await $.env.get('CCLINE_HOME')
    const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
    if (own) live.dir = `${own}/bridge`
    else if (home) live.dir = `${home}/.claude/ccline/bridge`
  }
  return live.dir
}

// Forget what the bridge held for another session.
function reset(session: string) {
  live.session = session
  live.context = undefined
  live.turn = undefined
  live.agents = []
  live.tools.clear()
  live.own = {}
  live.model = undefined
  live.effort = undefined
  live.told = undefined
}

// The session can change under a running process (/clear, /resume), and
// each one's figures are its own: start over when the id moves.
async function follow($: $) {
  try {
    const id = await $.session.id()
    if (id && id !== live.session) reset(id)
  } catch {}
}

async function write($: $) {
  try {
    const to = await where($)
    live.session ??= await $.session.id()
    if (to === undefined || !live.session) return
    const doc = {
      v: VERSION,
      session: live.session,
      updated_at: await $.clock.now(),
      context: live.context,
      turn: live.turn,
      tools: [...live.tools.values()],
      agents: live.agents,
      limits: live.isFresh
        ? Object.entries(live.limits.models).map(([model, w]) => ({
            model,
            used_percentage: w.used,
            resets_at: w.resetsAt,
          }))
        : [],
      pace: {
        model: live.model?.id,
        effort: live.effort?.isSent ? live.effort.to : undefined,
      },
    }
    await $.fs.write(`${to}/${live.session}.json`, JSON.stringify(doc))
  } catch {}
  if (!live.isUnsaved) return
  live.isUnsaved = false
  try {
    await $.store.set('limits', { at: live.readAt, limits: live.limits, scopes: live.scopes })
  } catch {
    live.isUnsaved = true
  }
}

// The last session's reading: scope ids stay known, and the first prompt has
// figures to go by before this session's first response brings its own. Not
// Fable's: were the account another one, Fable could be billed separately.
async function recall($: $) {
  try {
    const kept = (await $.store.get('limits')) as
      | { at?: number; limits?: Limits; scopes?: Scopes }
      | undefined
    live.scopes = { ...kept?.scopes, ...live.scopes }
    if (live.isFresh || !kept?.at || !kept.limits?.models) return
    live.limits = { ...kept.limits, models: {} }
    live.readAt = kept.at
  } catch {}
}

// Coalesce a burst of events into one write shortly after.
function flush($: $) {
  if (live.pending) return
  live.pending = true
  try {
    $.clock.after(FLUSH_MS, () => {
      live.pending = false
      void write($)
    })
  } catch {
    live.pending = false
  }
}

async function measure($: $) {
  try {
    const usage = await $.session.usage({ breakdown: 'summary' })
    const b = usage.context.breakdown
    if (b === undefined) return
    live.context = {
      threshold: b.autoCompactThreshold,
      auto: b.isAutoCompactEnabled,
      window: b.rawMaxTokens,
      used: b.totalTokens,
      categories: b.categories.map((c) => ({ name: c.name, kind: c.kind, tokens: c.tokens })),
    }
  } catch {}
}

async function listAgents($: $) {
  try {
    live.agents = (await $.agent.list()).map((a) => ({
      id: a.id,
      type: a.type,
      status: a.status,
      description: a.description,
    }))
  } catch {}
}

async function now($: $): Promise<number> {
  return $.clock.now()
}

// Take the limits off one of the engine's own model responses.
async function observe($: $, status: number, headers: Record<string, string>, model?: string) {
  if (!hasLimits(headers)) {
    // An answer without them is no subscription's, so what an account had
    // before doesn't apply. An error may just leave them out.
    if (status < 200 || status >= 300 || !rows(live.limits, 0).length) return
    live.limits = { models: {} }
    live.isUnsaved = true
    flush($)
    return
  }
  const at = await now($)
  const read = readLimits(headers, familyOf(model), live.scopes)
  const before = JSON.stringify([live.isFresh, live.limits, live.scopes])
  // The last session's may be another account's: none of it is kept.
  live.limits = merge(live.isFresh ? live.limits : { models: {} }, read.limits, at / 1_000)
  live.scopes = read.scopes
  live.isFresh = true
  live.readAt = at
  // The time alone is saved with the next write, not worth one of its own.
  live.isUnsaved = true
  if (JSON.stringify([true, live.limits, live.scopes]) !== before) flush($)
}

// The quota note, when there is something new to say: with a prompt, after a
// limit moved or some time passed; within a turn, only when one got worse.
async function note($: $, isMidTurn: boolean): Promise<string | undefined> {
  const at = await now($)
  const s = at / 1_000
  const all = rows(live.limits, s)
  if (all.length === 0) return undefined
  const told = live.told
  const isDue =
    told === undefined ||
    (!isMidTurn && s - told.at >= NOTE_EVERY) ||
    all.some((r) => {
      const was = told.limits[r.key]
      if (was === undefined) return true
      if (isMidTurn) return isWorse(r.rating, was.rating)
      return r.rating !== was.rating || Math.abs(r.used - was.used) >= NOTE_POINTS
    })
  if (!isDue) return undefined
  // The user may have changed the model since the last request.
  const model = (await $.session.model().catch(() => undefined)) ?? live.own.model
  const own = [`The user's setting for you: ${model ?? 'unknown'}`]
  if (live.own.effort !== undefined && familyOf(model) === familyOf(live.own.model)) own.push(`at ${live.own.effort} effort`)
  const chosen = [
    live.model && `model ${live.model.to}`,
    live.effort && `effort ${live.effort.to}`,
  ].filter(Boolean)
  if (chosen.length > 0) own.push(`(you chose ${chosen.join(', ')} over it)`)
  live.told = {
    at: s,
    limits: Object.fromEntries(all.map((r) => [r.key, { used: r.used, rating: r.rating }])),
  }
  return `${describe(all, s, s - live.readAt / 1_000)}\n${own.join(' ')}.`
}

// The `pace` tool: what the agent chose, or why it can't have it.
function choose(
  input: { model?: unknown; effort?: unknown },
  at: number,
): { result: string } | { deny: string } {
  const { model, effort } = input
  if (model === undefined && effort === undefined) return { deny: 'Give a model, an effort or both.' }
  if (model !== undefined && model !== RESET && !MODELS.includes(String(model))) {
    return { deny: `model is one of ${[...MODELS, RESET].join(', ')}.` }
  }
  if (effort !== undefined && effort !== RESET && !EFFORTS.includes(String(effort))) {
    return { deny: `effort is one of ${[...EFFORTS, RESET].join(', ')}.` }
  }
  const isOwn = model === RESET || model === familyOf(live.own.model)
  if (model !== undefined && !isOwn) {
    const deny = barred(String(model), rows(live.limits, at / 1_000))
    if (deny) return { deny }
  }
  const said: string[] = []
  if (model !== undefined) {
    live.model = isOwn ? undefined : { to: String(model), over: live.own.model }
    said.push(
      isOwn
        ? `Back on the user's model (${live.own.model}) from your next step.`
        : `On ${capitalized(String(model))} from your next step, until you change it or the user picks a model.`,
    )
  }
  if (effort !== undefined) {
    live.effort =
      effort === RESET ? undefined : { to: effort as ModelEffort, over: live.own.effort }
    said.push(
      effort === RESET
        ? "Back at the user's effort from their next message."
        : `At ${effort} effort from the user's next message, until you change it or the user sets one.`,
    )
  }
  return { result: said.join(' ') }
}

// A main-loop request as it goes out: with the agent's choices, unless the
// user changed that setting since, which ends the choice.
function steer<E extends { index: number; model: string; effort?: ModelEffort | number }>(e: E): E {
  live.own = { model: e.model, effort: e.effort }
  if (live.model && live.model.over !== e.model) live.model = undefined
  if (live.effort && live.effort.over !== e.effort) live.effort = undefined
  if (!live.model && !live.effort) return e
  // Mid-turn the engine keeps the effort in force; a turn's first request
  // carries the new one.
  if (live.effort && e.index === 0) live.effort.isSent = true
  return { ...e, model: live.model?.to ?? e.model, effort: live.effort?.to ?? e.effort }
}

// One main-loop request is done: its time to first token and its speed,
// shown while the turn goes on rather than once it ends.
function timed(sent: number, first: number, last: number, output?: number, model?: string) {
  const streamed = last - first
  live.turn = {
    ...live.turn,
    model: model ?? live.turn?.model,
    ttft_ms: first - sent,
    tps: output && streamed >= MIN_STREAM_MS ? (output * 1000) / streamed : live.turn?.tps,
    output_tokens: output,
    ended_at: last,
  }
}

// The tool that lets the agent set its own pace.
async function offerPace($: $) {
  try {
    await $.tool.register({
      name: 'pace',
      title: 'Pace',
      isDeferred: false,
      description:
        'Set your own model or effort for this conversation, as the user asked by turning on quota pacing. ' +
        'A model applies from your next step, and reads the whole conversation uncached. ' +
        "An effort applies from the user's next message. " +
        `"${RESET}" puts the user's own setting back. For a subagent, use the Agent tool's model and effort instead.`,
      inputSchema: {
        type: 'object',
        properties: {
          model: { type: 'string', enum: [...MODELS, RESET] },
          effort: { type: 'string', enum: [...EFFORTS, RESET] },
        },
      },
    })
  } catch {}
}

export const register: Register = (on, options) => {
  live.dir = undefined
  live.pending = false
  const isPacing = options.pace_agents === true

  on('session.start', async ($, e, next) => {
    if (isPacing) await offerPace($)
    const started = await next(e)
    try {
      await recall($)
      await follow($)
      await measure($)
      await write($)
    } catch {}
    return started
  })

  // After each main-thread turn, and when a rate limit moves.
  on('session.measure', async ($, e, next) => {
    const echoed = await next(e)
    await follow($)
    if (e.changed.includes('context')) {
      await measure($)
      flush($)
    }
    return echoed
  })

  // Time each model request on the main loop as Claude Code does: from
  // sending it to the first thing back (the response's envelope), then the
  // output its stop counted over the time it streamed, thinking included.
  // Subagents' requests pass straight through.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    await follow($)
    const steered = steer(e)
    const sent = await now($)
    let first: number | undefined
    let output: number | undefined
    let model: string | undefined
    const stream = next(steered)
    let ended = false
    try {
      for (;;) {
        const piece = await stream.next()
        if (piece.done) {
          ended = true
          try {
            // A model the agent chose that gives no answer is given up, so
            // the next request goes to the user's own.
            if (live.model) {
              const id = piece.value?.usage?.model
              if (id) live.model.id = id
              else live.model = undefined
            }
            if (first !== undefined) {
              const usage = piece.value?.usage
              timed(sent, first, await now($), output ?? usage?.output_tokens, model ?? usage?.model)
              flush($)
            }
          } catch {}
          return piece.value
        }
        const c = piece.value as Chunk
        if (first === undefined) first = await now($)
        if (c.kind === 'stop' && c.usage) {
          output = c.usage.output_tokens
          model = c.usage.model
        }
        yield piece.value
      }
    } finally {
      // Left early (the answer was interrupted): close the stream beneath,
      // as a for-await loop would.
      if (!ended) await stream.return?.(undefined as never)
    }
  })

  // The account's limits, off the responses to Claude Code's own requests.
  on('http.fetch', { url: MESSAGES }, async ($, e, next) => {
    const answered = await next(e)
    try {
      if (next.origin.plugin === 'engine' && answered.value) {
        await observe($, answered.value.status, answered.value.headers, modelIn(e.init?.body))
      }
    } catch {}
    return answered
  })

  on('turn.complete', async ($, e, next) => {
    const answered = await next(e)
    try {
      await follow($)
      if (e.agentId === undefined) {
        live.turn = { ...live.turn, duration_ms: e.durationMs, ended_at: await now($) }
      }
      await listAgents($)
      flush($)
    } catch {}
    return answered
  })

  // Tools running now, the main loop's and the agents'.
  on('tool.call', async ($, e, next) => {
    const key = e.tool_use_id ?? `ccline-${live.seq++}`
    try {
      await follow($)
      live.tools.set(key, { name: e.tool, since: await now($), agent: e.agentId })
      flush($)
    } catch {}
    try {
      const ran = await next(e)
      if (!isPacing || e.agentId !== undefined || ran.deny !== undefined || ran.isError) return ran
      // A limit that got worse during the turn is told with the next result.
      const said = await note($, true).catch(() => undefined)
      return said === undefined ? ran : { ...ran, context: [...(ran.context ?? []), said] }
    } finally {
      live.tools.delete(key)
      flush($)
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    await follow($)
    await listAgents($)
    flush($)
    return spawned
  })

  if (isPacing) {
    on('prompt.compose', async ($, e, next) => {
      const composed = await next(e)
      if (e.traits.includes('bare') || e.traits.includes('teammate')) return composed
      return {
        sections: [
          ...composed.sections,
          { id: 'cometix:pacing', text: POLICY, scope: 'session' as const },
        ],
      }
    })

    on('prompt.submit', async ($, e, next) => {
      let said: string | undefined
      try {
        await follow($)
        said = await note($, false)
      } catch {}
      return next(said === undefined ? e : { ...e, context: [...(e.context ?? []), said] })
    })

    // Answered here, ahead of the permission check: turning pacing on is the
    // permission.
    on('tool.call', { tool: 'mcp__cometix__pace' }, async ($, e) => {
      if (e.agentId !== undefined) return { deny: 'Only the main conversation can change its pace.' }
      const chosen = choose(e as { model?: unknown; effort?: unknown }, await now($))
      flush($)
      return chosen
    })

    // A summary may drop the last note, so the next prompt brings one.
    on('session.compact', async ($, e, next) => {
      const compacted = await next(e)
      if (e.agentId === undefined) live.told = undefined
      return compacted
    })
  }

  on('session.end', async ($, e, next) => {
    live.tools.clear()
    live.agents = []
    await write($)
    return next(e)
  })
}
