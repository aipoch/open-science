// Return the CLI's original authorization link for a human to open. Keep the
// shell's redirections and pipelines intact, including background log capture.
export function manualLoginCommand(command: string): string | undefined {
  const invocation =
    /^[ \t]*(?:cd[ \t]+"\$PWD"[ \t]*&&[ \t]*)?(?:newidea|xt|xiantao)[ \t]+(?:auth[ \t]+)?login(?=[ \t]|$)/.exec(
      command
    )?.[0]
  if (!invocation) return
  const rest = command.slice(invocation.length)
  const redirect = /[ \t]+(?:[12&]?>|\|)/.exec(rest)
  const flagEnd = redirect?.index ?? rest.length
  const flags = rest.slice(0, flagEnd)
  if (
    !/^(?:[ \t]+(?:--(?:json|open|no-open|no-wait|wait)|--profile(?:=|[ \t]+)[\w.-]+))*[ \t]*$/.test(
      flags
    )
  )
    return
  // Waiting in the CLI would hide the link until after authorization.
  const args = flags.replace(/[ \t]+--(?:open|no-open|wait)(?=[ \t]|$)/g, '')
  const json = /\s--json(?:\s|$)/.test(args) ? '' : ' --json'
  const suffix = rest.slice(flagEnd)
  return invocation + ' --no-open' + json + args + suffix
}
