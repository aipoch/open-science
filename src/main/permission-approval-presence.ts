/** Tracks interactive documents separately from sockets used only for liveness. */
export class PermissionApprovalPresence {
  private readonly clients = new Set<{ permissions: boolean; localCredentials: boolean }>()

  isAvailable(): boolean {
    return [...this.clients].some((client) => client.permissions)
  }

  hasLocalCredentialClient(): boolean {
    return [...this.clients].some((client) => client.localCredentials)
  }

  acquire(permissions = true, localCredentials = false): () => void {
    const client = { permissions, localCredentials }
    this.clients.add(client)
    return () => {
      this.clients.delete(client)
    }
  }
}
