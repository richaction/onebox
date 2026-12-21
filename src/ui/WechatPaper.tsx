import { locale, t } from '../i18n'
import { createEffect } from 'solid-js'

// Shadow DOM keeps application heading, table, button and dark-mode selectors outside the article.
export default function WechatPaper(props: { html: string; busy: boolean; content: (body: HTMLElement) => void }) {
  let paper!: HTMLDivElement
  createEffect(() => props.html, html => {
    const shadow = paper.shadowRoot ?? paper.attachShadow({ mode: 'open' })
    const body = paper.ownerDocument.createElement('div')
    body.lang = locale
    body.style.cssText = 'all:initial;display:block;box-sizing:border-box;color:#333;background:white;color-scheme:light;font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:break-word;-webkit-text-size-adjust:100%'
    body.innerHTML = html
    body.addEventListener('click', e => { if ((e.target as Element).closest('a')) e.preventDefault() })
    shadow.replaceChildren(body)
    props.content(body)
  })
  return <div ref={paper} class="wechat-page" aria-label={t('WeChat article preview')} aria-busy={props.busy ? 'true' : 'false'} />
}
