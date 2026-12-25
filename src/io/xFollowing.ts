import { Channel } from '@tauri-apps/api/core'
import { createSignal, flush, onCleanup, untrack } from 'solid-js'
import type { Timeline } from '../core/xBrief'
import { judgeLater, scoresDue, scoreWeek, unread, updateFollowing, type Followed, type Following } from '../core/xFollowing'
import { judgeInput, readJudgements } from '../core/xReview'
import type { createAiSession } from './aiSession'
import { invoke } from './invoke'
import { preferredModel, structuredTurn } from './structuredTurn'

const parallel = 5
// Small enough to show results early and to lose little when the app closes.
const batch = 40
const passes = 2
const retryAfter = 30 * 60000
/** At most so many at a time. X restricts accounts that unfollow in bulk. */
export const unfollowLimit = 20

type Answer = { done?: true; already?: true; missing?: true; failed?: true }
// The only two actions that use the reader's own X session, and only on the reader's request.
export const xAccount = {
  following: (progress: (count: number) => void) => invoke<{ me: string; total?: number; accounts: Followed[] }>('x_following', { updates: new Channel<number>(progress) }),
  unfollow: (handle: string) => invoke<Answer>('x_unfollow', { handle }),
  /** A pause a person would make, too. */
  pause: () => new Promise<void>(resolve => setTimeout(resolve, 4000 + Math.random() * 4000)),
}

type Work = { kind: 'list' | 'scores' | 'unfollow'; done: number; total?: number }
export type Leaving = 'waiting' | 'working' | 'done' | 'missing' | 'failed'
export type XFollowing = ReturnType<typeof createXFollowing>

export function createXFollowing(session: ReturnType<typeof createAiSession>, connect: {
  timeline: (handle: string, days?: number) => Promise<string>
  store: (list: Following) => Promise<void>
  /** An account the reader left on X should not come back through the picks. */
  left: (handle: string) => void
}) {
  const [list, setList] = createSignal<Following>()
  const [work, setWork] = createSignal<Work>()
  const [problem, setProblem] = createSignal<string>()
  const [leaving, setLeaving] = createSignal<Record<string, Leaving>>({})
  let disposed = false
  let stopped = false
  let retried = 0
  let changes: Promise<unknown> = Promise.resolve()

  const key = (handle: string) => handle.toLowerCase()
  /** Changes the newest list, so that work running side by side never undoes the other's. */
  function change(update: (list: Following) => Following) {
    const next = untrack(list) && update(untrack(list)!)
    if (!next) return
    setList(next)
    flush()
    changes = changes.then(() => connect.store(next))
    return changes
  }

  async function run(kind: Work['kind'], total: number | undefined, task: (step: (done: number) => void) => Promise<void>) {
    if (untrack(work) || disposed) return false
    stopped = false
    setProblem(undefined)
    setWork({ kind, done: 0, total })
    flush()
    try {
      await task(done => { if (!disposed) { setWork({ kind, done, total }); flush() } })
      return true
    } catch (error) {
      if (!disposed) setProblem(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      if (!disposed) { setWork(undefined); flush() }
    }
  }

  /** Reads the list from the reader's own Following page. */
  const sync = () => run('list', undefined, async step => {
    const fresh = await xAccount.following(step)
    if (disposed) return
    const next = updateFollowing(untrack(list), fresh, Date.now())
    setList(next)
    flush()
    changes = changes.then(() => connect.store(next))
    await changes
  }).then(done => {
    // The posts for the current brief come first. The scores follow with the next tick.
    if (done) retried = 0
    return done
  })

  async function read(handles: readonly string[], step: () => void) {
    const found = new Map<string, Timeline>()
    // The public service misses accounts now and then. A second look finds most of them.
    for (let pass = 0; pass < passes && !disposed && !stopped; pass++) {
      const waiting = handles.filter(handle => !found.has(key(handle)))
      await Promise.all(Array.from({ length: parallel }, async () => {
        for (let handle; !disposed && !stopped && (handle = waiting.shift());) {
          try {
            found.set(key(handle), JSON.parse(await connect.timeline(handle, 7)))
            step()
          } catch { /* Tried again, or shown as unreadable. */ }
        }
      }))
    }
    return found
  }

  /** What GPT makes of the posts, or nothing when it is not available. */
  async function judge(asked: ReturnType<typeof judgeInput>) {
    if (!asked.length) return new Map<string, { quality: number; reason: string }>()
    if (!await session.check() || disposed) return
    try {
      // Public posts only. Not which account follows them, nor any decision about them.
      return readJudgements(await structuredTurn('accounts', JSON.stringify({ accounts: asked.map((row, i) => ({ id: i + 1, ...row, handle: '@' + row.handle })) }),
        await preferredModel(), AbortSignal.timeout(240000)), asked)
    } catch (error) { session.report(error) }
  }

  const unjudged = (list: Following) => list.scores.filter(row => row.open)
  let judgedAt = 0
  /** Lets GPT complete scores that were made without it, from the posts kept with them. */
  function complete() {
    const rows = unjudged(untrack(list)!)
    judgedAt = Date.now()
    return run('scores', rows.length, async step => {
      for (let start = 0; start < rows.length && !disposed && !stopped; start += batch) {
        const part = rows.slice(start, start + batch)
        const judged = await judge(part.map(({ handle, open }) => ({ handle, name: open!.name, followers: open!.followers, posts: open!.posts })))
        if (disposed || !judged) return
        const done = new Set(part.map(row => key(row.handle)))
        await change(list => ({ ...list, scores: list.scores.map(row => done.has(key(row.handle)) ? judgeLater(row, judged.get(key(row.handle))) : row) }))
        step(start + part.length)
      }
    })
  }

  /** Scores the past week of all accounts, or of those that are due. */
  function rate(all = false) {
    const now = Date.now()
    const current = untrack(list)
    if (!current) return Promise.resolve(false)
    const due = all ? current.accounts.map(row => row.handle) : scoresDue(current, now, retryAfter)
    if (!due.length) return Promise.resolve(true)
    return run('scores', due.length, async step => {
      let done = 0
      for (let start = 0; start < due.length && !disposed && !stopped; start += batch) {
        const handles = due.slice(start, start + batch)
        const found = await read(handles, () => step(++done))
        if (disposed || stopped) return
        const asked = judgeInput([...found.values()], now, 7)
        const judged = await judge(asked)
        const samples = judged ? undefined : new Map(asked.map(row => [key(row.handle), row.posts]))
        if (disposed) return
        done = start + handles.length
        step(done)
        await change(list => {
          const rows = new Map(list.scores.map(row => [key(row.handle), row]))
          for (const handle of handles) {
            const timeline = found.get(key(handle))
            rows.set(key(handle), { ...timeline ? scoreWeek(timeline, now, judged?.get(key(timeline.handle)), samples?.get(key(timeline.handle))) : unread(handle, now, rows.get(key(handle))), handle })
          }
          return { ...list, scores: [...rows.values()].filter(row => list.accounts.some(account => key(account.handle) === key(row.handle))),
            accounts: list.accounts.map(account => {
              const followers = found.get(key(account.handle))?.followers
              return followers ? { ...account, followers } : account
            }) }
        })
      }
    })
  }

  /** Called with every tick: what GPT still has to judge, the weekly scores, and another try for accounts that could not be read. */
  function tend() {
    const current = untrack(list)
    if (!current || untrack(work)) return
    if (session.state() === 'ready' && unjudged(current).length && Date.now() - judgedAt >= retryAfter) return void complete()
    const due = scoresDue(current, Date.now(), retryAfter)
    if (!due.length) return
    const known = new Map(current.scores.map(row => [key(row.handle), row]))
    const again = due.every(handle => known.get(key(handle))?.state === 'unreadable' || known.get(key(handle))?.tried)
    // Accounts that are private or gone never answer. Do not ask for them all day.
    if (again && retried >= 4) return
    retried = again ? retried + 1 : 0
    void rate()
  }

  /** Leaves the chosen accounts on X, one after the other, and stops at the first sign of trouble. */
  function unfollow(handles: readonly string[]) {
    const chosen = handles.slice(0, unfollowLimit)
    setLeaving(Object.fromEntries(chosen.map(handle => [key(handle), 'waiting' as const])))
    const mark = (handle: string, state: Leaving) => { setLeaving(rows => ({ ...rows, [key(handle)]: state })); flush() }
    return run('unfollow', chosen.length, async step => {
      for (const [i, handle] of chosen.entries()) {
        if (disposed || stopped) return
        if (i) await xAccount.pause()
        if (disposed || stopped) return
        mark(handle, 'working')
        const answer = await xAccount.unfollow(handle).catch(error => { mark(handle, 'failed'); throw error })
        if (disposed) return
        if (answer.done) {
          mark(handle, 'done')
          connect.left(handle)
          await change(list => ({ ...list, accounts: list.accounts.filter(row => key(row.handle) !== key(handle)),
            scores: list.scores.filter(row => key(row.handle) !== key(handle)), ...(list.total && { total: list.total - 1 }) }))
        } else if (answer.missing) mark(handle, 'missing')
        else {
          mark(handle, 'failed')
          throw new Error('x-unfollow-failed')
        }
        step(i + 1)
      }
    }).finally(() => { if (!disposed) setLeaving(rows => Object.fromEntries(Object.entries(rows).filter(([, state]) => state !== 'waiting' && state !== 'working'))) })
  }

  onCleanup(() => { disposed = true })

  return { list, work, problem, leaving, sync, rate, tend, unfollow,
    load: (saved: Following | null | undefined) => { if (saved) setList(saved) },
    stop: () => { stopped = true },
    keep: (handle: string, keep: boolean) => void change(list => ({ ...list, accounts: list.accounts.map(row =>
      key(row.handle) === key(handle) ? { ...row, keep: keep || undefined } : row) })),
    /** Notes when accounts were read, so that all of them get their turn. */
    wasRead: (handles: ReadonlySet<string>, at: number) => change(list => ({ ...list, accounts: list.accounts.map(row => handles.has(key(row.handle)) ? { ...row, read: at } : row) })) }
}
