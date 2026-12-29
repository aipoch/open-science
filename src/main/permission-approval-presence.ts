/** Tracks interactive documents separately from sockets used only for liveness. */
export class PermissionApprovalPresence {
  private readonly clients = new Set<{
    permissions: boolean
    localCredentials: boolean
    localPermissions: boolean
  }>()

  isAvailable(): boolean {
    return [...this.clients].some((client) => client.permissions)
  }

  hasLocalCredentialClient(): boolean {
    return [...this.clients].some((client) => client.localCredentials)
  }

  hasLocalPermissionClient(): boolean {
    return [...this.clients].some((client) => client.localPermissions)
  }

  acquire(
    permissions = true,
    localCredentials = false,
    localPermissions = permissions
  ): () => void {
    const client = { permissions, localCredentials, localPermissions }
    this.clients.add(client)
    return () => {
      this.clients.delete(client)
    }
  }
}
