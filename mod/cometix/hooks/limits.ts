// The account's rate limits, as the API states them on every model response,
// read off responses Claude Code asked for itself: nothing here or in
// ccline.ts makes a request of its own.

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

const PREFIX = 'anthropic-ratelimit-unified-'

export function familyOf(model: string | undefined): string | undefined {
  return /fable|mythos|opus|sonnet|haiku/.exec(model ?? '')?.[0]
}

/** The model a request body names; it opens the body, so little is read. */
export function modelIn(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined
  return /"model"\s*:\s*"([^"]+)"/.exec(body.slice(0, 1_000))?.[1]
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

/** `read` over what was known: a response needn't state every limit. */
export function merge(known: Limits, read: Limits): Limits {
  return {
    fiveHour: read.fiveHour ?? known.fiveHour,
    sevenDay: read.sevenDay ?? known.sevenDay,
    models: { ...known.models, ...read.models },
  }
}
