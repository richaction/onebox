import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('has the styles of the title bar buttons before their panels are loaded', () => {
  const app = readFileSync('src/App.tsx', 'utf8')
  const eager = [...app.matchAll(/^import '\.\/(.+\.css)'/gm)].map(([, file]) => readFileSync('src/' + file, 'utf8')).join('')
  for (const name of ['.daily-news-toggle', '.source-search-toggle', '.news-unread']) expect(eager).toContain(name)
})
