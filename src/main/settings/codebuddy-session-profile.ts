import type { Stats } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, cp, link, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export type CodeBuddySessionProfile = {
  projectId: string
  sessionId: string
  // Present for a resume, including when a fresh provider Session adopted an existing app id.
  providerSessionId?: string
}

const pathKey = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 32)

export const codeBuddyProfilesDir = (root: string): string =>
  join(root, 'codebuddy', 'session-profiles')

export const codeBuddyProfileDir = (
  root: string,
  projectId: string,
  sessionId?: string
): string => {
  const project = join(codeBuddyProfilesDir(root), pathKey(projectId))
  return sessionId === undefined ? project : join(project, pathKey(sessionId))
}

const statIfPresent = (path: string): Promise<Stats | undefined> =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })

const regularDirectory = async (path: string): Promise<boolean> => {
  const stat = await statIfPresent(path)
  if (stat && !stat.isDirectory()) throw new Error('Invalid CodeBuddy profile directory.')
  return !!stat
}

export const removeCodeBuddyProfile = async (
  root: string,
  projectId: string,
  sessionId?: string
): Promise<void> => {
  const project = codeBuddyProfileDir(root, projectId)
  for (const dir of [join(root, 'codebuddy'), codeBuddyProfilesDir(root), project]) {
    if (!(await regularDirectory(dir))) return
  }
  await rm(codeBuddyProfileDir(root, projectId, sessionId), { recursive: true, force: true })
}

// Only a matching native transcript authorizes importing its side files. Publish the transcript
// last, so an interrupted copy retries before CodeBuddy can open the incomplete history.
export const importCodeBuddyHistory = async (
  source: string,
  target: string,
  id: string
): Promise<void> => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) return
  const projects = join(source, 'projects')
  if (!(await regularDirectory(projects))) return
  for (const entry of await readdir(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const project = join('projects', entry.name)
    const transcript = join(project, id + '.jsonl')
    if (await statIfPresent(join(target, transcript))) continue
    const legacy = await statIfPresent(join(source, transcript))
    if (!legacy) continue
    if (!legacy.isFile()) throw new Error('Invalid CodeBuddy session transcript.')
    await mkdir(join(target, project), { recursive: true })
    for (const side of [join(project, id), join('file-history', id), join('tasks', id)]) {
      if (!(await regularDirectory(dirname(join(source, side))))) continue
      if (!(await regularDirectory(join(source, side)))) continue
      await cp(join(source, side), join(target, side), {
        recursive: true,
        force: true,
        filter: async (path) => {
          const stat = await lstat(path)
          if (!stat.isDirectory() && !stat.isFile())
            throw new Error('Invalid CodeBuddy session side file.')
          return true
        }
      })
    }
    const staged = join(target, project, randomUUID() + '.tmp')
    try {
      await copyFile(join(source, transcript), staged)
      await link(staged, join(target, transcript)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    } finally {
      await rm(staged, { force: true })
    }
  }
}
