import { untrack } from 'solid-js'
import { followed } from '../core/xBrief'
import { accountSource, reviewDue, type XReview } from '../core/xReview'
import { locale, t } from '../i18n'
import type { XBriefs } from '../io/xBrief'
import { createDialog, dialogButton } from './dialogKit'

const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' })
const sources = { manual: t('Added by you'), trial: t('On trial'), found: t('Found by AI'), builtin: t('Built in') }
const whys: Record<XReview['removed'][number]['why'], string> = { unreadable: t('Could not be read for days'), inactive: t('No posts for over 45 days'),
  score: t('Low score twice in a row'), trial: t('Did not pass the trial') }
/** Below this an account of the reader's own is pointed out. Removing it stays the reader's decision. */
const weak = 35

/** Shows how the X accounts did, and what the last reviews changed. Every change can be taken back here. */
export function showAccountReview(x: XBriefs, open: (url: string) => void) {
  const { dialog, body, footer } = createDialog({ className: 'x-accounts x-review', title: t('Account scores'),
    description: t('AI scores the accounts behind the picks every three days, drops weak ones and tries new ones. Whom you follow on X does not change.'), onClose: () => dialog.close() })

  const element = <K extends keyof HTMLElementTagNameMap>(name: K, className = '', text = '') => {
    const made = document.createElement(name)
    if (className) made.className = className
    if (text) made.textContent = text
    return made
  }
  const row = (handle: string, details: string, action?: { label: string; done: string; run: () => void }, score?: number | null) => {
    const line = element('li')
    const link = element('a', '', '@' + handle)
    link.href = 'https://x.com/' + handle
    link.onclick = event => { event.preventDefault(); open(link.href) }
    const text = element('div')
    text.append(link, element('span', '', details))
    if (score !== undefined) {
      const mark = element('b', 'x-score', String(score ?? '–'))
      mark.dataset.level = score === null ? '' : score >= 65 ? 'high' : score < 40 ? 'low' : ''
      line.append(mark)
    }
    line.append(text)
    if (action) {
      const button = element('button', 'ob-button', action.label)
      button.type = 'button'
      button.onclick = () => {
        action.run()
        button.replaceWith(element('span', 'x-settled', action.done))
      }
      line.append(button)
    }
    return line
  }
  const section = (title: string, rows: HTMLElement[]) => {
    if (!rows.length) return
    const list = element('ul')
    list.append(...rows)
    body.append(element('h3', '', title), list)
  }

  const accounts = untrack(x.accounts)
  const reviews = untrack(x.reviews)
  const latest = reviews.find(review => review.scores.length)
  const names = (handles: string[]) => handles.slice(0, 3).map(handle => '@' + handle).join(' ')
  const status = element('p', 'ob-field-hint')
  status.setAttribute('role', 'status')
  const records = untrack(x.records)
  status.textContent = latest ? t('Reviewed on {0}. The next review follows after three days.', date.format(latest.at))
      : reviewDue(records, reviews, Date.now()) ? t('Enough data is there. The first scores follow with the next brief.')
        : t('Collecting data: {0} briefs so far. The first scores follow after about three days.', records.length)
  body.append(status)

  const isFollowed = (handle: string) => followed(accounts).some(name => name.toLowerCase() === handle.toLowerCase())
  // Accounts that stopped working are dropped between the reviews, too.
  const recent = reviews.filter(review => review.at >= Date.now() - 7.5 * 86400000 || review === latest)
  section(t('New this past week'), recent.flatMap(review => review.added).filter(({ handle }) => isFollowed(handle)).map(({ handle, reason, by }) =>
    row(handle, [reason, t('recommended by {0}', names(by))].filter(Boolean).join(' · '), { label: t('Remove'), done: t('Removed'), run: () => x.drop(handle) })))
  section(t('Removed this past week'), recent.flatMap(review => review.removed).filter(({ handle }) => !isFollowed(handle)).map(({ handle, why, score }) =>
    row(handle, whys[why], { label: t('Keep it'), done: t('Kept'), run: () => x.keep(handle) }, score ?? null)))
  if (latest) {
    const scores = latest.scores.filter(({ handle }) => isFollowed(handle))
    section(t('Your accounts worth a second look'), scores.filter(({ handle, score }) => score < weak && accountSource(accounts, handle) === 'manual')
      .map(({ handle, score, reason }) => row(handle, reason ?? '', { label: t('Remove'), done: t('Removed'), run: () => x.drop(handle) }, score)))
    section(t('All accounts'), scores.map(({ handle, score, chosen, offered, reason }) => {
      const trend = latest.raised.includes(handle) ? ' ↑' : latest.lowered.includes(handle) ? ' ↓' : ''
      return row(handle, [sources[accountSource(accounts, handle)] + trend, t('{0} of {1} posts chosen', chosen, offered), reason].filter(Boolean).join(' · '), { label: t('Remove'), done: t('Removed'), run: () => x.drop(handle) }, score)
    }))
  }
  footer.append(dialogButton(t('Close'), () => dialog.close()))
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
}
