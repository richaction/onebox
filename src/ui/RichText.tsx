import { For } from 'solid-js'

// The only markup in a summary is **bold**. Everything else is shown as text.
export function Rich(props: { text: string }) {
  const parts = () => {
    const split = props.text.split('**')
    return split.length % 2 ? split : [split.join('')]
  }
  return <For each={parts()} keyed={false}>{(part, i) => i % 2 ? <strong>{part()}</strong> : <>{part()}</>}</For>
}
