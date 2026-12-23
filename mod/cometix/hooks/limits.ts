// The account's rate limits, as the API states them on every model response,
// and how they compare with the time left until they reset. Only reading and
// arithmetic: the figures come off responses Claude Code asked for itself,
// and nothing here or in ccline.ts makes a request of its own.

/** A limit's window: percent used, and when it resets (epoch seconds). */
export type Window = { used: number; resetsAt: number }
export type Limits = {
  fiveHour?: Window
  sevenDay?: Window
  /** Weekly limits of one model family's own, by family (`fable`). */
  models: Record<string, Window>
}
/** Usage scope ids, which responses give without a name, and their family. */
export type Scopes = Record<string, string>
export type Rating = 'roomy' | 'steady' | 'tight' | 'critical' | 'out'
export type Row = Window & {
  key: string
  label: string
  /** The one family it binds; absent when it binds every model. */
  family?: string
  length: number
  rating: Rating
}

const PREFIX = 'anthropic-ratelimit-unified-'
const FIVE_HOURS = 5 * 3_600
const SEVEN_DAYS = 7 * 86_400
/** From best to worst. */
const RATINGS: readonly Rating[] = ['roomy', 'steady', 'tight', 'critical', 'out']

export function familyOf(model: string | undefined): string | undefined {
  return /fable|mythos|opus|sonnet|haiku/.exec(model ?? '')?.[0]
}

/** The model a request body names; it opens the body, so little is read. */
export function modelIn(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined
  return /"model"\s*:\s*"([^"]+)"/.exec(body.slice(0, 1_000))?.[1]
}

export function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/** A window from the API's 0..1 share and reset time, if both make sense. */
function windowOf(share: unknown, resets: unknown): Window | undefined {
  if (share === undefined || share === null || share === '') return undefined
  const used = Math.round(Number(share) * 1_000) / 10
  const resetsAt = Number(resets)
  return used >= 0 && resetsAt > 0 ? { used, resetsAt } : undefined
}

/** Whether a response states the account's limits at all. */
export function hasLimits(headers: Record<string, string>): boolean {
  return headers[`${PREFIX}status`] !== undefined
}

/**
 * The limits one response states. A response from a model with a weekly limit
 * of its own names that limit's scope id, which is learned into `scopes`;
 * other models' responses then give the same limit under the id alone.
 */
export function readLimits(
  headers: Record<string, string>,
  family: string | undefined,
  known: Scopes,
): { limits: Limits; scopes: Scopes } {
  const of = (name: string) =>
    windowOf(headers[`${PREFIX}${name}-utilization`], headers[`${PREFIX}${name}-reset`])
  const limits: Limits = { fiveHour: of('5h'), sevenDay: of('7d'), models: {} }
  const scopes = { ...known }

  type Scope = { usage_scope?: unknown; utilization?: unknown; resets_at?: unknown }
  let stated: { claimed?: Scope | null; others?: Record<string, Scope> | null } = {}
  try {
    stated = JSON.parse(headers[`${PREFIX}usage-scopes`] ?? '{}') ?? {}
  } catch {}
  for (const [id, s] of Object.entries(stated.others ?? {})) {
    const w = windowOf(s?.utilization, s?.resets_at)
    if (w && scopes[id]) limits.models[scopes[id]] = w
  }
  if (family) {
    const claimed = stated.claimed
    if (typeof claimed?.usage_scope === 'string') scopes[claimed.usage_scope] = family
    const w = of('7d_oi') ?? windowOf(claimed?.utilization, claimed?.resets_at)
    if (w) limits.models[family] = w
  }
  return { limits, scopes }
}

/**
 * `read` over what was known: a response needn't state every limit. Nothing
 * known is kept when the week ends at another time than it did while that
 * week still runs, as the account is then another one.
 */
export function merge(known: Limits, read: Limits, now: number): Limits {
  const [was, is] = [known.sevenDay?.resetsAt, read.sevenDay?.resetsAt]
  const isOther = was !== undefined && is !== undefined && was > now && Math.abs(is - was) >= 60
  const kept: Limits = isOther ? { models: {} } : known
  return {
    fiveHour: read.fiveHour ?? kept.fiveHour,
    sevenDay: read.sevenDay ?? kept.sevenDay,
    models: { ...kept.models, ...read.models },
  }
}

/**
 * What is left against the time left. 1 means the rest lasts exactly to the
 * reset at the even pace; the last few percent are never roomy, as a few
 * large requests can use them at once.
 */
export function rate(w: Window, length: number, now: number): Rating {
  const left = 100 - w.used
  if (left <= 0) return 'out'
  const time = Math.min(Math.max((w.resetsAt - now) / length, 0), 1) * 100
  const ratio = time > 0 ? left / time : Infinity
  if (ratio < 0.5 || left < 3) return 'critical'
  if (ratio < 0.9 || left < 10) return 'tight'
  return ratio < 1.5 ? 'steady' : 'roomy'
}

/** The limits still running at `now` (epoch seconds), rated. */
export function rows(limits: Limits, now: number): Row[] {
  const all: (Omit<Row, 'rating' | keyof Window> & { w?: Window })[] = [
    { key: '5h', label: '5-hour limit, every model', length: FIVE_HOURS, w: limits.fiveHour },
    { key: '7d', label: 'weekly limit, every model', length: SEVEN_DAYS, w: limits.sevenDay },
    ...Object.entries(limits.models).map(([family, w]) => ({
      key: family,
      label: `weekly limit, ${capitalized(family)} only`,
      family,
      length: SEVEN_DAYS,
      w,
    })),
  ]
  return all.flatMap(({ w, ...row }) =>
    w && w.resetsAt > now ? [{ ...row, ...w, rating: rate(w, row.length, now) }] : [],
  )
}

/** Why the agent can't choose `family` for itself, if it can't. */
export function barred(family: string, all: Row[]): string | undefined {
  if (family === 'fable' && !all.some((r) => r.family === 'fable')) {
    return 'No weekly Fable limit has been seen on this account, so Fable may be billed separately. The user can switch with /model.'
  }
  const out = all.find((r) => r.rating === 'out' && (!r.family || r.family === family))
  return out && `The ${out.label} is used up.`
}

export function isWorse(a: Rating, b: Rating): boolean {
  return RATINGS.indexOf(a) > RATINGS.indexOf(b)
}

/** `2d 4h`, `3h 50m`, `12m`. */
export function span(seconds: number): string {
  const m = Math.max(Math.round(seconds / 60), 1)
  const [d, h] = [Math.floor(m / 1_440), Math.floor((m % 1_440) / 60)]
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`
  if (h > 0) return m % 60 > 0 ? `${h}h ${m % 60}m` : `${h}h`
  return `${m}m`
}

/** Seconds until a limit runs out at its average pace, if before it resets. */
function runsOutIn(r: Row, now: number): number | undefined {
  const elapsed = r.length - (r.resetsAt - now)
  if (elapsed <= 0 || r.used <= 0 || r.used >= 100) return undefined
  const left = ((100 - r.used) * elapsed) / r.used
  return left < r.resetsAt - now ? left : undefined
}

/** The limits as the agent reads them. `age` is seconds since the reading. */
export function describe(all: Row[], now: number, age: number): string {
  const lines = all.map((r) => {
    const out = runsOutIn(r, now)
    const pace = out === undefined ? '' : `, gone in about ${span(out)} at its average pace`
    return `- ${r.label}: ${r.used}% used, resets in ${span(r.resetsAt - now)}${pace}. Rating: ${r.rating}`
  })
  const read = age > 600 ? ` (read ${span(age)} ago; more may be used by now)` : ''
  return [`Quota${read}:`, ...lines].join('\n')
}

/** What the agent is asked to do with the notes, for the system prompt. */
export const POLICY = `# Quota pacing

The user turned on ccline's quota pacing. They are asking you to choose, for each task, your own model and effort and your subagents' model, effort and number, weighing what the task needs against what is left of their subscription limits. This is their explicit request wherever a tool says to set a model or effort only when the user asks. What they say about models, effort or agents in the conversation or in CLAUDE.md comes first.

A "Quota" note beside a prompt or a tool result lists each limit: percent used, time to its reset, and a rating of what is left against the time left. The 5-hour and weekly limits bind every model; a limit marked "Fable only" binds Fable as well. A model is as constrained as the worst rating among the limits that bind it. At the same effort Fable uses about twice what Opus does, Opus twice what Sonnet does, and Haiku a small fraction of that.

Judge the task first: how hard it is, how much splits into independent parts, what a mistake costs. Then the rating:
- roomy: what is unused at the reset is lost. Use the strongest model that helps, high effort (xhigh for the hardest parts), and as many parallel subagents as there are independent parts.
- steady: a strong model for the hard parts, Sonnet or Haiku at low or medium effort for searching and mechanical work, up to about four subagents at a time.
- tight: work inline where you can. At most two subagents at a time, on Sonnet or Haiku at low or medium effort. Keep Fable for what only it can do.
- critical: no subagents unless the task fails without one, then a single Haiku. Low or medium effort. Before starting anything large, tell the user what is left and when it resets, and ask whether to go on or wait.
- out: don't use a model bound by that limit.
When only Fable is constrained, use Opus rather than doing less. When a limit resets soon, large work that can wait is better after the reset: say so. With no Fable line, don't choose Fable: it may be billed separately.

For subagents, set \`model\` and \`effort\` on the Agent call (or in the workflow script). For yourself, call \`mcp__cometix__pace\`. Lowering effort is the cheap way to save. Changing your own model makes the new one read the whole conversation uncached, so do it only ahead of substantial work, not for one step, and not back and forth.

Never do less than was asked to save quota without saying so. If the quota can't cover the task done properly, tell the user. Don't recite these figures otherwise; a few words when you change your own model or effort are enough.`
