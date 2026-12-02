import type { NotebookNetworkMode } from './notebook-network-settings'

type AuditContext = {
  eventId?: string
  requestId: string
  projectId: string
  projectName?: string
  sessionId: string
  sessionName?: string
  sessionNumber?: number
  notebookRunId?: string
  executionId?: string
  durationMs?: number
}

type GatewayFields = {
  runtime: string
  mode: NotebookNetworkMode
  host: string
  port: number
  protocol: 'http' | 'https'
  address?: string
  decision?: 'allowed' | 'blocked'
  reason?: string
  statusCode?: number
}
export function formatGatewayAuditAddress({
  protocol,
  host,
  port
}: Pick<GatewayFields, 'protocol' | 'host' | 'port'>): string {
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${protocol}://${hostname}:${port}`
}

export type NotebookConnectorAuditData = AuditContext & {
  source: 'connector'
  runtime?: 'repl'
  mode?: NotebookNetworkMode
  connector: string
  tool: string
  httpAddresses?: readonly string[]
  httpAddressesOmitted?: number
  outcome: 'completed' | 'failed' | 'cancelled' | 'timeout'
}
export type NotebookNetworkAuditData =
  | (AuditContext &
      GatewayFields & {
        // Records written before source tagging have the gateway format.
        source?: 'gateway'
        outcome?: 'connected' | 'completed' | 'failed' | 'cancelled' | 'timeout'
      })
  | NotebookConnectorAuditData
export type NotebookNetworkAuditRecord = {
  t: string
  level: 'info' | 'warn'
  scope: 'notebook:network'
  msg: 'network access'
  data: NotebookNetworkAuditData
}
export type NotebookNetworkAuditQuery = {
  source?: 'gateway' | 'connector'
  mode?: NotebookNetworkMode
  projectId?: string
  sessionId?: string
  notebookRunId?: string
  address?: string
  decision?: 'allowed' | 'blocked'
  outcome?: NotebookNetworkAuditData['outcome']
  from?: number
  to?: number
  cursor?: string
  limit?: number
}
export type NotebookNetworkAuditPage = {
  records: NotebookNetworkAuditRecord[]
  cursor?: string
  warnings: string[]
  retentionDays: number
}
