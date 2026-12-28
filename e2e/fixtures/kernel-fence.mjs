/* eslint-disable @typescript-eslint/explicit-function-return-type -- JavaScript agent fixture. */
// The provider dispatches each requested action once through the real Notebook MCP server.
export const kernelRecoveryRequest = 'WINDOWS_KERNEL_RECOVERY_REQUEST:'

export async function exerciseKernelRecovery(client, prompt, toolResult) {
  // The fixture request occupies one line. The agent can append context to the prompt.
  const input = JSON.parse(
    prompt
      .slice(prompt.lastIndexOf(kernelRecoveryRequest) + kernelRecoveryRequest.length)
      .split(/\r?\n/u, 1)[0]
  )
  const call = async (name, args) =>
    toolResult(
      name,
      await client.callTool({ name, arguments: args }, undefined, {
        timeout: input.protected ? 240_000 : 90_000
      }),
      { allowToolError: input.expectFailure === true }
    )
  const language = input.language ?? 'python'
  if (input.command) {
    const shell = await call('bash_execute', { command: input.command })
    if (shell.exitCode !== 0 || !shell.stdout?.includes(input.marker))
      throw new Error(`Unexpected Shell result: ${JSON.stringify(shell)}`)
    return `Shell verified ${input.stage}.`
  }
  if (input.wheel) {
    const result = await call('manage_packages', {
      language: 'python',
      packages: [input.wheel],
      usePip: true
    })
    const denied =
      /permission denied|access is denied|winerror 5|errno 13/i.test(result.diagnostics) &&
      result.diagnostics.includes(input.wheel.split('/').at(-1))
    if (input.expectFailure ? result.ok !== false || !denied : result.ok !== true)
      throw new Error(`Unexpected local installation result: ${JSON.stringify(result)}`)
    return `Local installation verified ${input.stage}.`
  }
  if (input.runtimeId) {
    const binding = await call('notebook_bind_runtime', {
      language,
      runtimeId: input.runtimeId
    })
    if (binding.bound?.runtimeId !== input.runtimeId)
      throw new Error(`Incorrect ${language} binding: ${JSON.stringify(binding)}`)
    return 'Windows Notebook prepared.'
  }
  const run = await call('notebook_execute', {
    language,
    code: input.code,
    cellId: input.stage
  })
  if (run.status !== (input.expectFailure ? 'failed' : 'completed'))
    throw new Error(`Windows Notebook execution failed: ${JSON.stringify(run)}`)
  return `Windows Notebook ${input.stage}: ${JSON.stringify(run)}`
}
