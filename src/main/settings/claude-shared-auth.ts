import { resolveClaudeExecutableForSpawn } from '../acp/claude-executable'
import { runClaudeCli } from './claude-cli-process'
import { getUserClaudeConfigDir } from './provider-env'
import { augmentedPathEnv } from './shell-path'

// Claude-shared auth lifecycle: browser OAuth via `claude auth login --claudeai`. Mirrors
// CodexAuthController in shape (getStatus / loginShared / cancelLogin) but calls the Claude CLI
// directly instead of going through an ACP adapter. Credentials are stored in ~/.claude by the
// CLI; the app never removes them.

export type ClaudeSharedAuthStatus = {
  cliLaunchFailed?: boolean
  supported: boolean
  authenticated: boolean
  // Only a stored claude.ai sign-in qualifies for local subscription reuse. Other
  // authenticated methods (including an environment OAuth token) remain distinct.
  subscription?: boolean
  message?: string
  // Set when the user explicitly cancelled the browser sign-in (not a timeout or error).
  cancelled?: boolean
}

type ClaudeSharedAuthControllerOptions = {
  // Absolute path to the claude executable, or a resolver called before each spawn. A resolver lets
  // callers use the persisted detection result without a synchronous construction-time read.
  claudePath: string | (() => string | Promise<string>)
  configDir?: string
  loginTimeoutMs?: number
  statusTimeoutMs?: number
}

// Checks whether the user is signed in by running `claude auth status`.
const checkAuthStatus = async (
  claudePath: string,
  configDir: string,
  timeoutMs: number
): Promise<ClaudeSharedAuthStatus> => {
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort('timeout'), timeoutMs)

  try {
    const { stdout, stderr, code } = await runClaudeCli(
      resolveClaudeExecutableForSpawn(claudePath),
      ['auth', 'status', '--json'],
      {
        env: { ...augmentedPathEnv(process.env), CLAUDE_CONFIG_DIR: configDir },
        signal: abort.signal,
        timeoutMs
      }
    )
    let result: { authenticated: boolean; subscription?: boolean; message?: string }
    if (code === 0) {
      try {
        const status = JSON.parse(stdout)
        result = {
          authenticated: status.loggedIn === true,
          subscription: status.loggedIn === true && status.authMethod === 'claude.ai',
          message: status.message
        }
      } catch {
        result = { authenticated: false, message: 'Could not parse auth status' }
      }
    } else result = { authenticated: false, message: stderr || 'Auth status check failed' }

    return { supported: true, ...result }
  } catch (error) {
    if (abort.signal.aborted) {
      return {
        supported: true,
        authenticated: false,
        message: abort.signal.reason === 'timeout' ? 'Auth status check timed out' : 'Cancelled'
      }
    }
    return {
      supported: true,
      authenticated: false,
      message: error instanceof Error ? error.message : 'Auth status check failed'
    }
  } finally {
    clearTimeout(timeout)
  }
}

// Runs `claude auth login --claudeai` which opens the browser for OAuth login.
const runBrowserLogin = async (
  claudePath: string,
  configDir: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<ClaudeSharedAuthStatus> => {
  try {
    const env: NodeJS.ProcessEnv = {
      ...augmentedPathEnv(process.env),
      CLAUDE_CONFIG_DIR: configDir
    }
    delete env.NO_BROWSER
    delete env.CI
    const { code, stderr } = await runClaudeCli(
      resolveClaudeExecutableForSpawn(claudePath),
      ['auth', 'login', '--claudeai'],
      { env, signal, timeoutMs, preserveChildrenOnExit: true }
    )
    return {
      supported: true,
      authenticated: code === 0,
      ...(code === 0 ? {} : { message: stderr || 'Browser login failed' }),
      // macOS uses a shell admission gate; 126/127 alone are not evidence of a launch failure.
      ...(process.platform === 'darwin' &&
      (code === 126 || code === 127) &&
      stderr.startsWith('open-science-verification-start:')
        ? { cliLaunchFailed: true }
        : {})
    }
  } catch (error) {
    if (signal.aborted) {
      return {
        supported: true,
        authenticated: false,
        message: signal.reason === 'timeout' ? 'Browser login timed out' : 'Login cancelled',
        cancelled: signal.reason === 'user-cancel'
      }
    }
    return {
      supported: true,
      authenticated: false,
      message: error instanceof Error ? error.message : 'Browser login failed',
      ...(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'ENOTDIR'].includes(
        (error as NodeJS.ErrnoException)?.code ?? ''
      )
        ? { cliLaunchFailed: true }
        : {})
    }
  }
}

export class ClaudeSharedAuthController {
  private readonly _claudePath: string | (() => string | Promise<string>)
  private readonly configDir: string
  private readonly loginTimeoutMs: number
  private readonly statusTimeoutMs: number
  private activeLogin: AbortController | undefined

  constructor(options: ClaudeSharedAuthControllerOptions) {
    this._claudePath = options.claudePath
    this.configDir = options.configDir ?? getUserClaudeConfigDir()
    this.loginTimeoutMs = options.loginTimeoutMs ?? 5 * 60_000 // 5 minutes
    this.statusTimeoutMs = options.statusTimeoutMs ?? 30_000 // 30 seconds
  }

  private async resolveClaude(): Promise<string> {
    return typeof this._claudePath === 'function' ? this._claudePath() : this._claudePath
  }

  async getStatus(): Promise<ClaudeSharedAuthStatus> {
    try {
      return checkAuthStatus(await this.resolveClaude(), this.configDir, this.statusTimeoutMs)
    } catch (error) {
      return {
        supported: true,
        authenticated: false,
        message: error instanceof Error ? error.message : 'Could not resolve Claude path'
      }
    }
  }

  async loginShared(): Promise<ClaudeSharedAuthStatus> {
    // Re-entrancy guard: only one browser login at a time.
    if (this.activeLogin) {
      return {
        supported: true,
        authenticated: false,
        message: 'Another sign-in is already in progress'
      }
    }

    const abort = new AbortController()
    this.activeLogin = abort
    const timeout = setTimeout(() => abort.abort('timeout'), this.loginTimeoutMs)

    try {
      const claudePath = await this.resolveClaude()
      return await runBrowserLogin(claudePath, this.configDir, abort.signal, this.loginTimeoutMs)
    } catch (error) {
      if (abort.signal.aborted) {
        return {
          supported: true,
          authenticated: false,
          message:
            abort.signal.reason === 'timeout' ? 'Browser sign-in timed out.' : 'Sign-in cancelled.',
          cancelled: abort.signal.reason === 'user-cancel'
        }
      }
      return {
        supported: true,
        authenticated: false,
        message: error instanceof Error ? error.message : 'Could not resolve Claude path'
      }
    } finally {
      clearTimeout(timeout)
      this.activeLogin = undefined
    }
  }

  cancelLogin(): void {
    this.activeLogin?.abort('user-cancel')
  }
}

export type ClaudeSharedAuthControllerPort = Pick<
  ClaudeSharedAuthController,
  'getStatus' | 'loginShared' | 'cancelLogin'
>
