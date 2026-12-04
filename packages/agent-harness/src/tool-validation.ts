/** Only deliberately public validation diagnostics may be returned to a model. */
export class ToolValidationError extends Error {
  constructor(
    issues: readonly { path: string; expected: string }[],
    readonly recovery?: string
  ) {
    super(
      'Invalid tool arguments: ' +
        issues
          .slice(0, 8)
          .map(({ path, expected }) => `${path.slice(0, 160)}: expected ${expected.slice(0, 160)}`)
          .join('; ')
    )
    this.name = 'ToolValidationError'
  }
}

const ARGUMENT_RECOVERY =
  'Retry at most once with corrected arguments. If you cannot correct the arguments or validation still fails, use an authorized alternative that satisfies the same requirements, or stop and report the blocker.'

export function toolValidationMessage(error: unknown): string {
  if (error instanceof ToolValidationError) {
    return `${error.message}\n${error.recovery ?? ARGUMENT_RECOVERY}`
  }
  return `Invalid tool arguments\n${ARGUMENT_RECOVERY}`
}
