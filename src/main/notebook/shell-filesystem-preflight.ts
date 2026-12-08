import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  fieldChild,
  fieldChildren,
  withParsedNotebookSource,
  type Node
} from '@aipoch/notebook-syntax'

export type ShellFilesystemOperation = Readonly<{
  path: string
  access: 'ro' | 'rw'
  directory: boolean
}>

const literalWord = (node: Node): string | undefined => {
  if (node.type === 'raw_string') return node.text.slice(1, -1)
  if (
    node.type === 'string' &&
    !node.text.includes('\\') &&
    node.namedChildren.every((child) => child.type === 'string_content')
  )
    return node.text.slice(1, -1)
  if (node.type === 'word' && !/[\\$`*?{}[\]]/.test(node.text)) return node.text
  return undefined
}

// Only literal, single-command operations are admitted here; the native sandbox owns everything else.
export const shellFilesystemOperations = async (
  source: string,
  cwd: string,
  home = homedir()
): Promise<readonly ShellFilesystemOperation[]> => {
  const parsed = await withParsedNotebookSource('bash', source, (root) => {
    const statements = root.namedChildren.filter((node) => node.type !== 'comment')
    if (statements.length !== 1) return []
    const statement = statements[0]!
    const command =
      statement.type === 'redirected_statement' ? fieldChild(statement, 'body') : statement
    if (command?.type !== 'command') return []
    const nameNode = fieldChild(command, 'name')
    const name = nameNode?.text
    const args = fieldChildren(command, 'argument')
    if (command.namedChildren.length !== args.length + 1) return []
    if (!args.every((arg) => literalWord(arg) !== undefined)) return []
    const operations: ShellFilesystemOperation[] = []
    const add = (node: Node, access: 'ro' | 'rw', directory: boolean): void => {
      const value = literalWord(node)
      if (!value || value === '-' || value.startsWith('-')) return
      const expanded =
        node.type === 'word' && value.startsWith('~/') ? resolve(home, value.slice(2)) : value
      operations.push({
        path: isAbsolute(expanded) ? expanded : resolve(cwd, expanded),
        access,
        directory
      })
    }
    if (statement.type === 'redirected_statement') {
      for (const redirect of fieldChildren(statement, 'redirect')) {
        if (redirect.type !== 'file_redirect') return []
        const destination = fieldChild(redirect, 'destination')
        if (!destination || literalWord(destination) === undefined) return []
        const operator = redirect.children.find((child) => !child.isNamed)?.text
        if (!operator || !['>', '>>', '<'].includes(operator)) return []
        add(destination, operator === '<' ? 'ro' : 'rw', false)
      }
    }
    if (name === 'cat') {
      if (
        args.some(
          (arg) =>
            arg.text.startsWith('-') &&
            !['-n', '-b', '-s', '-v', '-e', '-t', '-A', '-E', '-T', '--'].includes(arg.text)
        )
      )
        return []
      for (const arg of args) add(arg, 'ro', false)
    } else if (name === 'mkdir') {
      if (args.some((arg) => arg.text.startsWith('-') && !['-p', '--'].includes(arg.text)))
        return []
      for (const arg of args) add(arg, 'rw', true)
    } else if (name !== 'printf' && name !== 'echo') {
      return []
    }
    return operations
  })
  return parsed.state === 'ok' ? parsed.value : []
}

export const physicalShellOperationPath = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    try {
      await lstat(path)
      return undefined
    } catch (entryError) {
      if ((entryError as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    const parent = dirname(path)
    if (parent === path) return undefined
    const canonicalParent = await physicalShellOperationPath(parent)
    return canonicalParent ? join(canonicalParent, basename(path)) : undefined
  }
}
