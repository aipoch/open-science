// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import { NotebookFolderDifferences } from './NotebookFolderDifferences'

const x = { name: 'Pathways', path: '/data/x', access: 'ro' as const, id: 'X' }
const y = { name: 'Results', path: '/data/y', access: 'rw' as const, id: 'Y' }
const props = {
  environment: {
    processKey: 'r:test',
    kind: 'r' as const,
    environment: 'test',
    status: 'idle' as const,
    folderAccess: { kernelEpochId: 'epoch', restricted: true, roots: [x] }
  },
  workspace: '/work',
  onRestart: vi.fn(),
  restarting: false
}
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    }
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
function openDifferences(): void {
  fireEvent.click(screen.getByRole('button', { name: /View differences/ }))
}
it('removes matching regrants one folder at a time and keeps changes for other paths', () => {
  window.api = { platform: 'linux' } as typeof window.api
  useGrantedFoldersStore.setState({ loaded: true, roots: [y] })
  const view = render(<NotebookFolderDifferences {...props} />, { wrapper: TooltipProvider })
  expect(screen.queryByRole('dialog')).toBeNull()
  openDifferences()
  expect(screen.getByRole('dialog').textContent).toContain('Pathways')
  expect(screen.getByRole('dialog').textContent).toContain('Results')
  useGrantedFoldersStore.setState({ roots: [y, { ...x, id: 'new' }] })
  view.rerender(<NotebookFolderDifferences {...props} />)
  expect(screen.getByRole('dialog').textContent).not.toContain('Pathways')
  expect(screen.getByRole('dialog').textContent).toContain('Results')
  useGrantedFoldersStore.setState({ roots: [x] })
  view.rerender(<NotebookFolderDifferences {...props} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})
it('requires confirmation for the selected epoch and removes restart while running', () => {
  window.api = { platform: 'linux' } as typeof window.api
  useGrantedFoldersStore.setState({ loaded: true, roots: [] })
  const view = render(<NotebookFolderDifferences {...props} />, { wrapper: TooltipProvider })
  openDifferences()
  fireEvent.click(screen.getByText('Restart this Notebook…'))
  expect(screen.getByRole('alertdialog').textContent).toContain(
    'Restarting test clears its live variables and loaded packages after current execution finishes. Saved files and Notebook history are kept.'
  )
  fireEvent.click(screen.getByText('Cancel'))
  expect(props.onRestart).not.toHaveBeenCalled()
  openDifferences()
  fireEvent.click(screen.getByText('Restart this Notebook…'))
  fireEvent.click(screen.getByText('Restart this Notebook'))
  expect(props.onRestart).toHaveBeenCalledExactlyOnceWith(props.environment)
  view.rerender(
    <NotebookFolderDifferences
      {...props}
      environment={{ ...props.environment, status: 'running' }}
    />
  )
  openDifferences()
  expect(screen.queryByText('Restart this Notebook…')).toBeNull()
  expect(screen.getByText('You can restart after the calculation finishes.')).toBeTruthy()
})
