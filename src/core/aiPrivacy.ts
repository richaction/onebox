// Which notes the AI may read when it answers from the whole workspace. Kept with the other
// sidebar memory, so that it follows a file or folder that is renamed or moved in Onebox.
const key = 'onebox:workspace-ai-private'
const secret = /密码|口令|密钥|私钥|助记词|身份证|银行卡|passwords?|passwd|secrets?|credentials?|private.?keys?|api.?keys?|(?:seed|recovery).?phrases?/iu

type Rules = Record<string, boolean>

export function privacyRules(storage: Storage = localStorage): Rules {
  try {
    const value = JSON.parse(storage.getItem(key) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

/** The closest decision wins: the user's own for a file or folder, or a name that suggests secrets. */
export function isPrivate(path: string, root: string, rules = privacyRules()) {
  const separator = root.includes('\\') ? '\\' : '/'
  let current = root
  let result = rules[root] ?? false
  for (const name of path.slice(root.length).split(separator).filter(Boolean)) {
    current += (current.endsWith(separator) ? '' : separator) + name
    result = rules[current] ?? (secret.test(name) || result)
  }
  return result
}

export function setPrivate(path: string, value: boolean, storage: Storage = localStorage) {
  storage.setItem(key, JSON.stringify({ ...privacyRules(storage), [path]: value }))
}
