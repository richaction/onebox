/** An encrypted note keeps its name and gets `.age` behind it. */
export const isSealed = (path: string) => /\.(?:md|markdown)\.age$/iu.test(path)
export const isNote = (path: string) => /\.(?:md|markdown)(?:\.age)?$/iu.test(path)
/** The name as the reader knows it. A lock stands for the rest. */
export const plainName = (name: string) => isSealed(name) ? name.slice(0, -4) : name
