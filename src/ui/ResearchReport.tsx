import { createSignal, For, Show, untrack } from 'solid-js'
import { groupName, reportMedia, reportText, sectionName, type Report, type ReportVisual } from '../core/research'
import { siteName } from '../io/researchSites'
import { locale, t } from '../i18n'

function Visual(props: { visual: ReportVisual; reveal: (id: number) => void }) {
  // A report never changes once it is shown.
  const { kind, title, rows, unit } = untrack(() => props.visual)
  const maximum = kind === 'bars' ? Math.max(...rows.map(row => Number(row.value))) : 0
  return <figure class="research-visual" data-kind={kind}>
    <figcaption>{title}</figcaption>
    <ol>
      <For each={rows}>{row =>
        <li>
          <strong>{row.label}</strong>
          <Show when={maximum > 0}>
            <span class="research-track" aria-hidden="true">
              <span style={{ width: (100 * Number(row.value) / maximum) + '%' }} />
            </span>
          </Show>
          <span>{row.value}{unit}</span>
          <button class="research-ref" aria-label={t('View reference {0}', row.group)}
            onClick={() => props.reveal(row.group)}>{row.group}</button>
        </li>
      }</For>
    </ol>
  </figure>
}

type ReportProps = { report: Report; onExternal: (url: string) => void }

export default function ResearchReport(props: ReportProps & { question: string }) {
  const [copy, setCopy] = createSignal('')
  const report = props.report
  const media = reportMedia(report)
  const reveal = (id: number) => {
    const row = document.getElementById('research-group-' + id) as HTMLDetailsElement
    row.open = true
    row.scrollIntoView?.({ block: 'nearest' })
    row.querySelector('summary')?.focus()
  }
  const copyReport = async () => {
    try {
      await navigator.clipboard.writeText(reportText(props.question, report))
      setCopy(t('Copied.'))
    } catch { setCopy(t('Copy failed.')) }
  }
  return <article class="research-report">
    <h1>{props.question}</h1>
    <Show when={report.question !== props.question}><p class="research-follow">{report.question}</p></Show>
    <div class="research-meta">
      <time>{new Date(report.created).toLocaleDateString()}</time>
      <span>{t('{0} sources · {1} evidence groups', report.sources.length, report.groups.length)}</span>
      <For each={report.coverage ?? []}>{entry =>
        <span>{siteName(entry.site)} {entry.count}</span>
      }</For>
      <Show when={report.duplicates}><span>{t('{0} duplicates merged', report.duplicates)}</span></Show>
      <button onClick={copyReport}>{copy() || t('Copy report')}</button>
    </div>
    <Show when={report.update}>{update =>
      <small class="research-update">
        {new Date(update().checked).toLocaleString(locale)} · {update().changed
          ? t('{0} new or changed sources', update().changed)
          : update().read ? t('No changes found in accessible sources. Showing the saved report.')
          : t('No sources could be read. Showing the saved report.')}
        {update().unchecked.length ? ' ' + t('Incomplete checks for {0}', update().unchecked.join(', ')) : ''}
      </small>
    }</Show>
    <Show when={report.summary}><p class="research-answer">{report.summary}</p></Show>
    <For each={report.paragraphs}>{(p, index) =>
      <>
        <Show when={p.kind !== report.paragraphs[index() - 1]?.kind}><h2>{sectionName(p.kind)}</h2></Show>
        <p class={p.kind === 'conclusion' ? 'research-answer' : ''}>{p.text}
          <For each={[...new Set(p.groups)]}>{id =>
            <button class="research-ref" title={report.groups[id - 1].finding} aria-label={t('View reference {0}', id)}
              onClick={() => reveal(id)}>{id}</button>
          }</For>
        </p>
        <Show when={index() === 0 && report.visual}>{visual =>
          <Visual visual={visual()} reveal={reveal} />
        }</Show>
        <For each={media[index()]}>{({ item, source }) => {
          const video = item.kind === 'video'
          const image = video ? item.poster : item.url
          const title = item.title || source.title
          return <figure class="research-media">
            <a href={item.url} onClick={event => { event.preventDefault(); props.onExternal(item.url) }}>
              <Show when={image}>{url =>
                <img loading="lazy" referrerpolicy="no-referrer" src={url()} alt={title}
                  onError={event => { event.currentTarget.hidden = true }} />
              }</Show>
              <span class="research-media-caption">
                <strong>{video ? '▶ ' + t('View source video') : t('View original image')}</strong>
                <span>{title}</span>
                <span aria-hidden="true">↗</span>
              </span>
            </a>
            <Show when={source.url && source.url !== item.url}>
              <figcaption><a href={source.url} onClick={event => { event.preventDefault(); props.onExternal(source.url!) }}>
                {t('Original source')} · {new URL(source.url!).hostname}
              </a></figcaption>
            </Show>
          </figure>
        }}</For>
      </>
    }</For>
    <Show when={report.gaps.length}>
      <h2>{t('Open questions')}</h2>
      <For each={report.gaps}>{gap => <p>{gap}</p>}</For>
    </Show>
  </article>
}

export function ResearchEvidence(props: ReportProps) {
  const report = props.report
  return <section class="research-evidence">
    <Show when={report.groups.length}>
      <h2>{t('Evidence')}</h2>
      <For each={report.groups}>{(group, i) =>
        <details open={!!report.summary && i() < 3} id={'research-group-' + (i() + 1)}>
          <summary><strong>{i() + 1} · {groupName(group.kind)}</strong> {group.finding}</summary>
          <For each={group.citations}>{citation => {
            const source = report.sources[citation.id - 1]
            return <blockquote>
              {citation.quote}
              <footer><Show when={source.url} fallback={source.title}>{url =>
                <a href={url()} onClick={event => { event.preventDefault(); props.onExternal(url()) }}>{source.title} ↗</a>
              }</Show></footer>
            </blockquote>
          }}</For>
        </details>
      }</For>
    </Show>
    <details class="research-coverage" open={!!report.summary}>
      <summary>{t('Materials reviewed and access gaps')}</summary>
      <Show when={report.timing}>{timing =>
        <p class="research-timing">{t('Latest run · Official sources {0}s · Community {1}s · Evidence {2}s · Writing {3}s · Review {4}s',
          ...[timing().official, timing().community, timing().extract, timing().writing, timing().review]
            .map(ms => (ms / 1000).toFixed(1)))}</p>
      }</Show>
      <p>{report.web ? t('Some sources may contain only part of the original text or discussion.') : t('Only previously cited passages were used.')}</p>
      <For each={report.coverage ?? []}>{entry =>
        <div>{siteName(entry.site)} · {entry.queries.join(' / ')} · {t('{0} results, including {1} partial excerpts', entry.count, entry.partial)}</div>
      }</For>
      <For each={report.sources}>{source =>
        <div>{source.origin && (source.origin === 'official' ? t('Official channels') : siteName(source.origin)) + ' · '}<Show when={source.url} fallback={source.title}>{url =>
          <a href={url()} onClick={event => { event.preventDefault(); props.onExternal(url()) }}>{source.title} ↗</a>
        }</Show><Show when={source.partial}> · {t('Partial text')}</Show></div>
      }</For>
      <For each={report.missed}>{url => <div>{t('Not read')} · {url}</div>}</For>
    </details>
  </section>
}
