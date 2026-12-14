import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  externalAcpAvailable,
  externalAcpFile,
  resolveExternalAcpModule
} from '../../../test/acp-agent-runtime'

type McpServerStatus = { name: string; status: string; error?: string }
type McpStatusQuery = {
  mcpServerStatus: () => Promise<McpServerStatus[]>
  close: () => void
}
type ClaudeAcpAgentInstance = {
  newSession: (options: Record<string, unknown>) => Promise<{ sessionId?: string }>
  dispose: () => Promise<void>
  deleteSession: (input: { sessionId: string }) => Promise<unknown>
}
type ClaudeAcpAgentConstructor = new (...args: readonly unknown[]) => ClaudeAcpAgentInstance
type WaitForMcpServers = (
  query: McpStatusQuery,
  names: string[],
  timeout: number,
  logger?: { error: (message: string) => void }
) => Promise<void>

let ClaudeAcpAgent: ClaudeAcpAgentConstructor
let waitForMcpServers: WaitForMcpServers

beforeAll(async () => {
  if (!externalAcpAvailable('claude')) return
  const module = (await import(pathToFileURL(externalAcpFile('claude', 'acp-agent.js')).href)) as {
    ClaudeAcpAgent: ClaudeAcpAgentConstructor
    waitForMcpServers: WaitForMcpServers
  }
  ClaudeAcpAgent = module.ClaudeAcpAgent
  waitForMcpServers = module.waitForMcpServers
})

it.runIf(process.platform === 'win32' && externalAcpAvailable('claude'))(
  'recovers launch files only after both owning processes exit',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-launch-recovery-'))
    const entry = join(root, 'probe.mjs')
    const launchRoot = join(root, '.open-science-launch')
    writeFileSync(
      entry,
      `
import { once } from 'node:events';
      import { spawnWithFileConfiguration } from ${JSON.stringify(externalAcpFile('claude', 'open-science-launch.js'))};
const child = spawnWithFileConfiguration({command:process.execPath,
  args:['-e',process.env.HOLD ? 'setInterval(()=>{},1000)' : '', '--', '--settings', JSON.stringify({env:{TOKEN:'synthetic'}})],
  env:process.env,cwd:process.env.CLAUDE_CONFIG_DIR});
await once(child, 'spawn');
console.log(JSON.stringify({childPid:child.pid}));
await once(child, 'close');
`
    )
    const env = { ...process.env, CLAUDE_CONFIG_DIR: root }
    const owner = spawn(process.execPath, [entry], { env: { ...env, HOLD: '1' }, stdio: 'pipe' })
    let childPid: number | undefined
    try {
      const [data] = await once(owner.stdout, 'data')
      childPid = JSON.parse(data.toString()).childPid
      const [directory] = readdirSync(launchRoot)
      const relaunch = (): Promise<{ stdout: string; stderr: string }> =>
        promisify(execFile)(process.execPath, [entry], { env, timeout: 5000 })
      await relaunch()
      expect(readdirSync(launchRoot)).toEqual([directory])
      const closed = once(owner, 'close')
      owner.kill('SIGKILL')
      await closed
      // Some Windows hosts terminate the whole job with the adapter. Model a still-live CLI
      // through the persisted ownership boundary so recovery must check both identities.
      const receipt = join(launchRoot, directory, 'owner.json')
      const originalReceipt = readFileSync(receipt, 'utf8')
      writeFileSync(receipt, JSON.stringify({ pid: owner.pid, childPid: process.pid }))
      await relaunch()
      expect(readdirSync(launchRoot)).toEqual([directory])
      writeFileSync(receipt, originalReceipt)
      try {
        process.kill(childPid!, 'SIGKILL')
      } catch {
        // The host may already have stopped the whole job.
      }
      await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), { timeout: 3000 })
      childPid = undefined
      await relaunch()
      expect(readdirSync(launchRoot)).toEqual([])
    } finally {
      owner.kill('SIGKILL')
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {
          /* Already exited. */
        }
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
)

it.runIf(externalAcpAvailable('claude')).each(['mcp', 'settings'])(
  'creates a session with large %s configuration without exceeding the process launch limit',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'acp-launch-'))
    const cli = join(root, 'cli.mjs')
    const entry = join(root, 'probe.mjs')
    writeFileSync(
      cli,
      `
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
if (process.env.PROBE_EXIT === 'exit') process.exit(7);
const flag = process.env.PROBE_KIND === 'mcp' ? '--mcp-config' : '--settings';
const value = process.argv[process.argv.indexOf(flag) + 1];
const config = JSON.parse(value.startsWith('{') ? value : readFileSync(value, 'utf8'));
const payload = process.env.PROBE_KIND === 'mcp' ? config.mcpServers.fixture.env.FIXTURE_PAYLOAD : config.env.FIXTURE_PAYLOAD;
assert.equal(payload, 'x'.repeat(Number(process.env.PROBE_LENGTH)));
createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.type !== 'control_request') return;
  if (process.env.PROBE_EXIT === 'reject') {
    process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'error',request_id:request.request_id,error:'fixture-rejected'}})+'\\n');
    return;
  }
  const response = request.request.subtype === 'initialize'
    ? {commands:[],models:[{value:'fixture',displayName:'Fixture',description:''}],agents:[],account:{}}
    : request.request.subtype === 'mcp_status'
      ? {mcpServers:[{name:'fixture',status:'connected'}]} : {};
  process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:request.request_id,response}})+'\\n');
});
`
    )
    writeFileSync(
      entry,
      `
      import { ClaudeAcpAgent } from ${JSON.stringify(externalAcpFile('claude', 'acp-agent.js'))};
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const outcomes = [];
const launchRoot = join(process.env.CLAUDE_CONFIG_DIR, '.open-science-launch');
const remaining = () => existsSync(launchRoot) ? readdirSync(launchRoot).length : 0;
for (const [length, fail] of [[10, ''], [40000, ''], [40000, 'exit'], [40000, 'reject']]) {
  process.env.PROBE_LENGTH = String(length);
  process.env.PROBE_EXIT = fail;
  const agent = new ClaudeAcpAgent({sessionUpdate:async()=>{}}, {log(){},error(){}});
  try {
    const payload = 'x'.repeat(length);
    const result = await agent.newSession({cwd:${JSON.stringify(root)},
      mcpServers: process.env.PROBE_KIND === 'mcp'
        ? [{name:'fixture',command:process.execPath,args:[],env:[{name:'FIXTURE_PAYLOAD',value:payload}]}] : [],
      _meta:{claudeCode:{options:{settingSources:[],
        ...(process.env.PROBE_KIND === 'settings' ? {settings:{env:{FIXTURE_PAYLOAD:payload}}} : {})}}}
    });
    outcomes.push({length,created:!!result.sessionId});
  } catch(error) {
    outcomes.push(fail && (error.message.includes('code 7') || error.message === 'fixture-rejected') ? {length,failed:true} : {length,error:error.message});
  } finally {
    await agent.dispose();
    const deadline = Date.now() + 2000;
    while (remaining() && Date.now() < deadline) await delay(20);
    outcomes.at(-1).remaining = remaining();
  }
}
console.log(JSON.stringify(outcomes));
`
    )
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [entry], {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: root,
          TMP: root,
          TMPDIR: root,
          HOME: root,
          USERPROFILE: root,
          CLAUDE_CONFIG_DIR: root,
          CLAUDE_CODE_EXECUTABLE: cli,
          PROBE_KIND: kind
        },
        timeout: 10_000
      }).catch((error) => {
        throw new Error(`Launch fixture failed: ${String(error.stderr ?? '')}`, { cause: error })
      })
      expect(JSON.parse(stdout)).toEqual([
        { length: 10, created: true, remaining: 0 },
        { length: 40000, created: true, remaining: 0 },
        { length: 40000, failed: true, remaining: 0 },
        { length: 40000, failed: true, remaining: 0 }
      ])
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
)

const queryWithStatus = (mcpServerStatus: McpStatusQuery['mcpServerStatus']): McpStatusQuery => ({
  mcpServerStatus,
  close: vi.fn()
})

const status = (
  name: string,
  state: McpServerStatus['status'],
  error?: string
): McpServerStatus => ({ name, status: state, ...(error ? { error } : {}) })

describe.runIf(externalAcpAvailable('claude'))('claude-agent-acp MCP readiness patch', () => {
  it('waits until every configured MCP server is connected', async () => {
    const mcpServerStatus = vi
      .fn<McpStatusQuery['mcpServerStatus']>()
      .mockResolvedValueOnce([
        status('open-science-activity', 'connected'),
        status('open-science-notebook', 'pending')
      ])
      .mockResolvedValueOnce([
        status('open-science-activity', 'connected'),
        status('open-science-notebook', 'connected')
      ])

    const query = queryWithStatus(mcpServerStatus)

    await waitForMcpServers(query, ['open-science-activity', 'open-science-notebook'], 500)

    expect(mcpServerStatus).toHaveBeenCalledTimes(2)
    expect(query.close).not.toHaveBeenCalled()
  })

  it('ignores MCP servers that were not configured by the ACP client', async () => {
    const mcpServerStatus = vi
      .fn<McpStatusQuery['mcpServerStatus']>()
      .mockResolvedValue([
        status('open-science-notebook', 'connected'),
        status('user-project-server', 'failed', 'not installed')
      ])

    const query = queryWithStatus(mcpServerStatus)

    await expect(waitForMcpServers(query, ['open-science-notebook'], 100)).resolves.toBeUndefined()
    expect(query.close).not.toHaveBeenCalled()
  })

  it.each([
    ['failed', 'process exited'],
    ['needs-auth', 'login required']
  ] as const)('logs a configured MCP server %s state', async (state, detail) => {
    const mcpServerStatus = vi
      .fn<McpStatusQuery['mcpServerStatus']>()
      .mockResolvedValue([status('open-science-notebook', state, detail)])

    const query = queryWithStatus(mcpServerStatus)
    const logger = { error: vi.fn() }

    await expect(waitForMcpServers(query, ['open-science-notebook'], 100, logger)).rejects.toThrow(
      `MCP server open-science-notebook is ${state}: ${detail}`
    )
    expect(logger.error).toHaveBeenCalledWith(
      `[mcp-readiness] MCP server open-science-notebook is ${state}: ${detail}`
    )
    expect(query.close).toHaveBeenCalledOnce()
  })

  it('times out when MCP status does not respond', async () => {
    const mcpServerStatus = vi
      .fn<McpStatusQuery['mcpServerStatus']>()
      .mockReturnValue(new Promise<McpServerStatus[]>(() => undefined))

    const query = queryWithStatus(mcpServerStatus)
    const logger = { error: vi.fn() }

    await expect(waitForMcpServers(query, ['open-science-notebook'], 5, logger)).rejects.toThrow(
      'Timed out waiting for MCP servers: open-science-notebook'
    )
    expect(logger.error).toHaveBeenCalledWith(
      '[mcp-readiness] Timed out waiting for MCP servers: open-science-notebook'
    )
    expect(query.close).toHaveBeenCalledOnce()
  })
})

describe.runIf(externalAcpAvailable('claude'))('claude-agent-acp Session deletion patch', () => {
  it('treats a never-materialized Session as already deleted', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const configDir = mkdtempSync(join(tmpdir(), 'open-science-claude-session-delete-'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)

    try {
      const agent = new ClaudeAcpAgent({} as never)
      await expect(agent.deleteSession({ sessionId })).resolves.toEqual({})
    } finally {
      vi.unstubAllEnvs()
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})

// Exercise the installed patch without exporting private upstream helpers as application API.
it.runIf(externalAcpAvailable('claude'))(
  'counts Claude cache reads and writes once while excluding completion tokens',
  () => {
    const source = readFileSync(externalAcpFile('claude', 'acp-agent.js'), 'utf8')
    const helper = source.match(/function contextTokens\(usage\) \{[\s\S]*?^\}/m)?.[0]
    expect(helper).toBeDefined()
    const contextTokens = new Function(`${helper}; return contextTokens`)() as (
      usage: Record<string, number>
    ) => number
    expect(
      contextTokens({
        input_tokens: 100,
        cache_read_input_tokens: 40_000,
        cache_creation_input_tokens: 150_000,
        output_tokens: 5_000
      })
    ).toBe(190_100)
  }
)

it.runIf(externalAcpAvailable('claude'))(
  'keeps excluded settings out of initialization, file updates and cwd changes, then disposes watchers',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'open-science-settings-sources-'))
    const entry = join(root, 'settings-probe.mjs')
    writeFileSync(
      entry,
      `
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
    import { SettingsManager } from ${JSON.stringify(externalAcpFile('claude', 'settings.js'))};
const root = process.env.HOME;
const profile = process.env.CLAUDE_CONFIG_DIR;
const cwd = join(root, 'workspace');
const nextCwd = join(root, 'next');
await mkdir(profile, {recursive:true});
await mkdir(cwd);
await mkdir(join(nextCwd, '.claude'), {recursive:true});
const writeUser = mode => writeFile(join(profile, 'settings.json'), JSON.stringify({permissions:{defaultMode:mode}}));
await writeUser('auto');
await writeFile(join(nextCwd, '.claude', 'settings.json'), JSON.stringify({permissions:{defaultMode:'plan'}}));
let selectedUpdates = 0;
let excludedUpdates = 0;
const selected = new SettingsManager(cwd, {settingSources:['user'], onChange:()=>selectedUpdates++});
const excluded = new SettingsManager(cwd, {settingSources:[], onChange:()=>excludedUpdates++});
try {
  await selected.initialize();
  await excluded.initialize();
  const initial = excluded.getSettings().permissions?.defaultMode ?? null;
  const selectedInitial = selected.getSettings().permissions?.defaultMode;
  await writeUser('acceptEdits');
  const deadline = Date.now() + 3000;
  while (selected.getSettings().permissions?.defaultMode !== 'acceptEdits' && Date.now() < deadline) await delay(20);
  const updated = excluded.getSettings().permissions?.defaultMode ?? null;
  const selectedUpdated = selected.getSettings().permissions?.defaultMode;
  await excluded.setCwd(nextCwd);
  const moved = excluded.getSettings().permissions?.defaultMode ?? null;
  await delay(150);
  selected.dispose();
  excluded.dispose();
  const updatesBeforeDispose = selectedUpdates + excludedUpdates;
  await writeUser('default');
  await delay(200);
  console.log(JSON.stringify({initial, updated, moved, selectedInitial, selectedUpdated, excludedUpdates,
    updatesAfterDispose: selectedUpdates + excludedUpdates - updatesBeforeDispose}));
} finally {
  selected.dispose();
  excluded.dispose();
}
`
    )
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      TMPDIR: process.env.TMPDIR,
      HOME: root,
      USERPROFILE: root,
      CLAUDE_CONFIG_DIR: join(root, '.claude')
    }
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [entry], {
        env,
        timeout: 10_000
      })
      expect(JSON.parse(stdout)).toEqual({
        initial: null,
        updated: null,
        moved: null,
        selectedInitial: 'auto',
        selectedUpdated: 'acceptEdits',
        excludedUpdates: 0,
        updatesAfterDispose: 0
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

describe.runIf(externalAcpAvailable('claude'))('Claude runtime error transcript boundary', () => {
  it('keeps runtime failures out of live and replayed prose while preserving real answers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-error-boundary-'))
    const cli = join(root, 'cli.mjs')
    const entry = join(root, 'probe.mjs')
    const sdk = pathToFileURL(
      resolveExternalAcpModule('claude', '@anthropic-ai/claude-agent-sdk')
    ).href
    writeFileSync(
      cli,
      `
import { createInterface } from 'node:readline';
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.type === 'control_request') {
    const response = request.request.subtype === 'initialize'
      ? {commands:[],models:[{value:'fixture',displayName:'Fixture',description:''}],agents:[],account:{}}
      : request.request.subtype === 'mcp_status' ? {mcpServers:[]} : {};
    emit({type:'control_response',response:{subtype:'success',request_id:request.request_id,response}});
  } else if (request.type === 'user') {
    emit({...request,parent_tool_use_id:null});
    for (const message of JSON.parse(process.env.PROBE_MESSAGES)) emit({...message,session_id:request.session_id});
  }
});
`
    )
    writeFileSync(
      entry,
      `
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
const { getSessionMessages, USAGE_LIMIT_ERROR_PREFIXES } = await import(${JSON.stringify(sdk)});
const { ClaudeAcpAgent } = await import(${JSON.stringify(pathToFileURL(externalAcpFile('claude', 'acp-agent.js')).href)});
const usage = {input_tokens:1,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0};
const assistant = (text, model='fixture', extra={}) => ({type:'assistant',uuid:crypto.randomUUID(),parent_tool_use_id:null,...extra,
  message:{id:crypto.randomUUID(),role:'assistant',model,content:[{type:'text',text}],usage,stop_reason:'end_turn'}});
const stream = (text, model='fixture', parent=null) => [
  {type:'stream_event',parent_tool_use_id:parent,event:{type:'message_start',message:{id:crypto.randomUUID(),role:'assistant',model,content:[],usage}}},
  {type:'stream_event',parent_tool_use_id:parent,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text}}}
];
const failureText = 'API Error: 503 {"error":{"message":"full synthetic diagnostic"}}';
const realText = 'API Error: 503 can mean overloaded. Please run /login only in the CLI.';
const cases = [
  {name:'sdk-marker',messages:[assistant(failureText,'fixture',{error:'server_error'})],failed:true,text:''},
  {name:'synthetic-api-error',messages:[assistant(failureText,'<synthetic>',{error:'server_error',isApiErrorMessage:true})],failed:true,text:''},
  {name:'synthetic-partial-before-error',messages:[...stream('Local partial progress.','<synthetic>'),assistant(failureText,'<synthetic>',{error:'server_error',isApiErrorMessage:true})],failed:true,text:'Local partial progress.',replay:''},
  {name:'partial-then-error',messages:[...stream('Partial answer.'),assistant('Partial answer.'),assistant(failureText,'<synthetic>',{error:'server_error'})],failed:true,text:'Partial answer.'},
  {name:'real-error-explanation',messages:[...stream(realText),assistant(realText)],failed:false,text:realText},
  {name:'synthetic-control',messages:[...stream('Local command complete.','<synthetic>'),assistant('Local command complete.','<synthetic>')],failed:false,text:'Local command complete.'},
  {name:'retry-then-answer',messages:[assistant(failureText,'<synthetic>',{error:'server_error'}),...stream(realText),assistant(realText)],failed:false,text:realText},
  {name:'tool-ended-success-trailing-notice',messages:[{...assistant('Completed.'),message:{...assistant('Completed.').message,content:[{type:'text',text:'Completed.'},{type:'tool_use',id:'tool-final',name:'Read',input:{file_path:'/tmp/fixture'}}]}},{type:'user',uuid:crypto.randomUUID(),parent_tool_use_id:null,toolEndsTurn:true,message:{role:'user',content:[{type:'tool_result',tool_use_id:'tool-final',content:'Done'}]}},assistant('Request timed out','<synthetic>',{error:'server_error',isApiErrorMessage:true})],failed:false,text:'Completed.'},
  {name:'recovered-then-other-error',messages:[assistant(failureText,'<synthetic>',{error:'rate_limit'}),...stream('Recovered partial answer.'),assistant('Recovered partial answer.')],failed:true,text:'Recovered partial answer.',diagnostic:'Different terminal failure'},
  {name:'quota',messages:[assistant(USAGE_LIMIT_ERROR_PREFIXES[0]+' fixture','<synthetic>',{error:'billing_error',isApiErrorMessage:true})],failed:true,text:'',diagnostic:USAGE_LIMIT_ERROR_PREFIXES[0]+' fixture'},
  {name:'timeout',messages:[assistant('Request timed out.','<synthetic>',{error:'unknown',isApiErrorMessage:true})],failed:true,text:'',diagnostic:'Request timed out.'},
  {name:'oversized-image',messages:[assistant('Image is too large.','<synthetic>',{isApiErrorMessage:true})],failed:true,text:'',diagnostic:'Image is too large.'},
  {name:'unmarked-synthetic',messages:[assistant('API Error: example documentation','<synthetic>')],failed:false,text:'API Error: example documentation'},
  {name:'interleaved-subagent',messages:[...stream('Parent '),...stream('child','<synthetic>','tool-1'),
    {type:'stream_event',parent_tool_use_id:null,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'answer.'}}},assistant('Parent answer.')],failed:false,text:'Parent answer.'}
];
const outcomes=[];
const emptyAgent=new ClaudeAcpAgent({sessionUpdate:async()=>{throw Error('Empty history emitted an update');}}, {log(){},error(){}});
await emptyAgent.replaySessionHistory('invalid-session-id');
await emptyAgent.replaySessionHistory(crypto.randomUUID());
await emptyAgent.dispose();
for (const air of [false,true]) for (const scenario of cases) {
  const finalText = scenario.failed ? (scenario.diagnostic ?? failureText) : scenario.text;
  process.env.PROBE_MESSAGES=JSON.stringify([...scenario.messages,{type:'result',subtype:'success',is_error:scenario.failed,result:finalText,
    duration_ms:0,duration_api_ms:0,num_turns:1,total_cost_usd:0,usage,modelUsage:{},permission_denials:[],uuid:crypto.randomUUID()}]);
  const updates=[];
  const agent=new ClaudeAcpAgent({sessionUpdate:async update=>updates.push(update)}, {log(){},error(){}});
  agent.clientCapabilities=air ? {_meta:{jetbrains:{air:{version:1,capabilities:['sessionFailure']}}}} : {};
  try {
    const {sessionId}=await agent.newSession({cwd:${JSON.stringify(root)},mcpServers:[],_meta:{claudeCode:{options:{settingSources:[]}}}});
    let response, error;
    try { response=await agent.prompt({sessionId,prompt:[{type:'text',text:'probe'}]}); }
    catch(value) { error={message:value.message,data:value.data}; }
    const prose=updates.filter(item=>item.update.sessionUpdate==='agent_message_chunk' && !item.update._meta?.claudeCode?.parentToolUseId).map(item=>item.update.content.text).join('');
    const cwd=realpathSync(${JSON.stringify(root)});
    const project=join(process.env.CLAUDE_CONFIG_DIR,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'));
    mkdirSync(project,{recursive:true});
    let parentUuid=null;
    const records=scenario.messages.filter(item=>item.type==='assistant').map(message=>{
      const record={...message,sessionId,cwd,parentUuid,timestamp:new Date().toISOString()};
      parentUuid=record.uuid;
      return record;
    });
    writeFileSync(join(project,sessionId+'.jsonl'),records.map(record=>JSON.stringify(record)).join('\\n')+'\\n');
    const projected=await getSessionMessages(sessionId,{dir:cwd});
    if(projected.length!==records.length) throw Error('SDK JSONL history fixture was not read: '+JSON.stringify({project,records:records.length,projected:projected.length}));
    updates.length=0;
    await agent.replaySessionHistory(sessionId);
    const replay=updates.filter(item=>item.update.sessionUpdate==='agent_message_chunk' && !item.update._meta?.claudeCode?.parentToolUseId).map(item=>item.update.content.text).join('');
    outcomes.push({name:scenario.name,air,prose,replay,replayFailure:updates.some(item=>!!item.update._meta?.jetbrains?.air?.sessionFailure),expected:{prose:scenario.text,replay:scenario.replay??scenario.text,failed:scenario.failed,replayFailure:air&&scenario.name==='quota',diagnostic:scenario.failed?finalText:undefined},failed:Boolean(error||response?._meta?.jetbrains?.air?.sessionFailure),
      diagnostic:error?.message??response?._meta?.jetbrains?.air?.sessionFailure?.title});
  } finally {await agent.dispose();}
}
console.log(JSON.stringify(outcomes));
`
    )
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [entry], {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          TEMP: root,
          TMP: root,
          TMPDIR: root,
          CLAUDE_CONFIG_DIR: root,
          CLAUDE_CODE_EXECUTABLE: cli
        },
        timeout: 90_000
      })
      const outcomes = JSON.parse(stdout) as Array<{
        name: string
        air: boolean
        prose: string
        replay: string
        failed: boolean
        replayFailure: boolean
        diagnostic?: string
        expected: {
          prose: string
          replay: string
          failed: boolean
          replayFailure: boolean
          diagnostic?: string
        }
      }>
      expect(outcomes).toHaveLength(28)
      for (const outcome of outcomes) {
        expect(
          { prose: outcome.prose, replay: outcome.replay, failed: outcome.failed },
          outcome.name
        ).toEqual({
          prose: outcome.expected.prose,
          replay: outcome.expected.replay,
          failed: outcome.expected.failed
        })
        expect(outcome.replayFailure).toBe(outcome.expected.replayFailure)
        if (outcome.expected.diagnostic)
          expect(outcome.diagnostic).toContain(outcome.expected.diagnostic)
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 120_000)
  it('rechecks SDK missing-history semantics without replaying unclassified messages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-history-race-'))
    const entry = join(root, 'probe.mjs')
    const wrapper = join(root, 'sdk.mjs')
    const sdk = pathToFileURL(
      resolveExternalAcpModule('claude', '@anthropic-ai/claude-agent-sdk')
    ).href
    const adapter = pathToFileURL(externalAcpFile('claude', 'acp-agent.js')).href
    writeFileSync(
      wrapper,
      `
export * from ${JSON.stringify(sdk)};
import { getSessionMessages as read, importSessionToStore as restore } from ${JSON.stringify(sdk)};
import { renameSync, writeFileSync } from 'node:fs';
export async function getSessionMessages(id) {
  const state=globalThis.race;
  state.reads++;
  if(state.mode==='reappeared' && state.reads===2) renameSync(state.file+'.moved',state.file);
  const messages=await read(id);
  if((['replaced','replace-then-missing'].includes(state.mode) && state.reads===1)||state.mode==='replaced-twice') {
    const common={sessionId:id,cwd:process.env.CLAUDE_CONFIG_DIR,timestamp:new Date().toISOString()};
    const user={...common,type:'user',uuid:crypto.randomUUID(),parentUuid:null,message:{role:'user',content:'Question '+state.reads}};
    const assistant={...common,type:'assistant',uuid:crypto.randomUUID(),parentUuid:user.uuid,message:{id:crypto.randomUUID(),role:'assistant',model:'fixture',content:[{type:'text',text:'Replacement answer.'}]}};
    writeFileSync(state.file+'.replacement',[user,assistant].map(record=>JSON.stringify(record)).join('\\n')+'\\n');
    renameSync(state.file+'.replacement',state.file);
  }
  if(state.mode==='replace-then-missing' && state.reads===2) renameSync(state.file,state.file+'.moved');
  if(state.reads===1 && (state.mode==='missing'||state.mode==='reappeared')) renameSync(state.file,state.file+'.moved');
  return messages;
}
export async function importSessionToStore(...args) {
  const state=globalThis.race;
  state.imports++;
  if(state.mode==='eacces') throw Object.assign(new Error('Access denied'),{code:'EACCES',path:state.file});
  if(state.mode==='unrelated-enoent') throw Object.assign(new Error('Other file missing'),{code:'ENOENT',path:state.file+'.other'});
  if(state.mode==='enoent'&&state.imports===1) throw Object.assign(new Error('History disappeared'),{code:'ENOENT',path:state.file});
  try {return await restore(...args);} catch(error) {state.importFailure=error.message;throw error;}
}
`
    )
    writeFileSync(
      entry,
      `
import { registerHooks } from 'node:module';
import { mkdirSync,writeFileSync,realpathSync } from 'node:fs';
import { join } from 'node:path';
registerHooks({resolve(specifier,context,next) {
  if(specifier==='@anthropic-ai/claude-agent-sdk' && context.parentURL===${JSON.stringify(adapter)})
    return {url:${JSON.stringify(pathToFileURL(wrapper).href)},shortCircuit:true};
  return next(specifier,context);
}});
const { ClaudeAcpAgent }=await import(${JSON.stringify(adapter)});
const root=realpathSync(${JSON.stringify(root)});
const project=join(root,'projects',root.replace(/[^a-zA-Z0-9]/g,'-'));
mkdirSync(project,{recursive:true});
const outcomes=[];
for(const mode of ['missing','reappeared','enoent','eacces','unrelated-enoent','replaced','replaced-twice','replace-then-missing']) {
  const sessionId=crypto.randomUUID(),file=join(project,sessionId+'.jsonl');
  globalThis.race={mode,file,reads:0,imports:0};
  let parentUuid=null;
  const records=[{text:'Original answer.',model:'fixture'},{text:'Request timed out.',model:'<synthetic>',error:'server_error',isApiErrorMessage:true}].map(({text,model,...flags})=>{
    const uuid=crypto.randomUUID(),record={type:'assistant',uuid,sessionId,cwd:root,parentUuid,timestamp:new Date().toISOString(),...flags,
      message:{id:crypto.randomUUID(),role:'assistant',model,content:[{type:'text',text}]}};
    parentUuid=uuid;return record;
  });
  writeFileSync(file,records.map(record=>JSON.stringify(record)).join('\\n')+'\\n');
  const updates=[];
  const agent=new ClaudeAcpAgent({sessionUpdate:async update=>updates.push(update)},{log(){},error(){}});
  let failure;
  try {await agent.replaySessionHistory(sessionId);} catch(error) {failure={message:error.message,code:error.code};}
  await agent.dispose();
  const prose=updates.filter(item=>item.update.sessionUpdate==='agent_message_chunk').map(item=>item.update.content.text).join('');
  const questions=updates.filter(item=>item.update.sessionUpdate==='user_message_chunk').map(item=>item.update.content.text);
  outcomes.push({mode,sessionId,prose,questions,failure,...globalThis.race});
}
console.log(JSON.stringify(outcomes));
`
    )
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [entry], {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          TMPDIR: root,
          CLAUDE_CONFIG_DIR: root
        },
        timeout: 20_000
      })
      const outcomes = JSON.parse(stdout) as Array<{
        mode: string
        sessionId: string
        prose: string
        questions: string[]
        reads: number
        imports: number
        importFailure?: string
        failure?: { code: string }
      }>
      expect(outcomes).toHaveLength(8)
      for (const result of outcomes) {
        expect(result.questions).toEqual(result.mode === 'replaced' ? ['Question 1'] : [])
        expect(result.prose).toBe(
          result.mode === 'replaced'
            ? 'Replacement answer.'
            : ['reappeared', 'enoent'].includes(result.mode)
              ? 'Original answer.'
              : ''
        )
        if (result.mode === 'missing') {
          expect(result.importFailure).toBe(`Session ${result.sessionId} not found`)
          expect(result.reads).toBe(2)
          expect(result.failure).toBeUndefined()
        } else if (result.mode === 'replace-then-missing') {
          expect(result.reads).toBe(2)
          expect(result.imports).toBe(2)
          expect(result.failure).toBeUndefined()
        } else if (['reappeared', 'enoent', 'replaced', 'replaced-twice'].includes(result.mode)) {
          expect(result.reads).toBe(2)
          expect(result.imports).toBe(2)
          expect(result.failure).toBeUndefined()
        } else {
          expect(result.reads).toBe(1)
          expect(result.failure?.code).toBe(result.mode === 'eacces' ? 'EACCES' : 'ENOENT')
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30_000)
})
