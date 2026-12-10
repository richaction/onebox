import { expect, it } from 'vitest'
import { moveWorkspaceMemory } from '../src/core/workspaceMemory'

it('moves remembered sidebar state to a renamed root, whole path segments only', () => {
  localStorage.clear()
  localStorage.setItem('onebox:workspace-root-collapsed:/cloud/Vault', '1')
  localStorage.setItem('onebox:workspace-root-collapsed:/cloud/Vault2', '1')
  localStorage.setItem('onebox:workspace-order:/notes', JSON.stringify({ '/cloud/Vault': ['/cloud/Vault/b.md', '/cloud/Vault/a.md'], '/cloud/Vault2': ['/cloud/Vault2/c.md'] }))
  localStorage.setItem('onebox.ai.model', '/cloud/Vault')

  moveWorkspaceMemory('/cloud/Vault', '/cloud/笔记库')

  expect(localStorage.getItem('onebox:workspace-root-collapsed:/cloud/笔记库')).toBe('1')
  expect(localStorage.getItem('onebox:workspace-root-collapsed:/cloud/Vault')).toBeNull()
  expect(localStorage.getItem('onebox:workspace-root-collapsed:/cloud/Vault2')).toBe('1')
  expect(JSON.parse(localStorage.getItem('onebox:workspace-order:/notes')!)).toEqual({
    '/cloud/笔记库': ['/cloud/笔记库/b.md', '/cloud/笔记库/a.md'], '/cloud/Vault2': ['/cloud/Vault2/c.md'],
  })
  // Only the sidebar's own keys are touched.
  expect(localStorage.getItem('onebox.ai.model')).toBe('/cloud/Vault')
  localStorage.clear()
})
