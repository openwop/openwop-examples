/**
 * RFC 0208 — the host as an A2A 1.0 SERVER, held to the `a2a.*` rows of
 * `spec/v2/interop-map.json` (`spec/v2/core/interop.md` §"The operation
 * mappings"). interop.ts is the host's A2A CLIENT; this is the other half.
 *
 *   GET  /.well-known/agent-card.json   the Agent Card (unauthenticated)
 *   POST /a2a/jsonrpc                   the one JSONRPC interface at 1.0
 *
 * Every operation is a v2 operation under the caller's Subject — the same
 * functions REST uses (acceptRun + scheduleRun, resolveAndResume, requestCancel,
 * store.listRuns), so authorization, tenant scoping, interrupt eligibility and
 * the event log are the REST ones, not a copy. What A2A adds is persisted per
 * run in `a2a_tasks` (contextId + the Messages exchanged on the task).
 *
 * Skill routing: an A2A 1.0 Message carries no skill selector, so one interface
 * routes one skill — the workflow `OPENWOP_A2A_WORKFLOW_ID` names (default
 * conformance-approval). The card lists exactly that skill.
 *
 * Advertised: streaming false, durableTasks false — so SendStreamingMessage /
 * SubscribeToTask / returnImmediately are -32004 (the rows' own errors).
 * pushNotifications follows `OPENWOP_A2A_PUSH` (RFC 0214, a2a-push.ts): off,
 * the four push-config methods are -32003; on, they are served.
 *
 * RFC 0202 (only when the installed contract defines `a2a.agentCards`):
 * `extendedAgentCard: true`, and every request's `tenant` is read. Absent, the
 * request addresses the host interface (the host's own extended card is the
 * public one: this host has no skill a caller cannot use). Present, it MUST be
 * a per-agent routing value in the CALLER's inventory (agents.ts): the request
 * then addresses that agent — `GetExtendedAgentCard` returns its card,
 * `SendMessage` starts a run of its routed workflow in the caller's tenant with
 * the agent on `RunSnapshot.agent`, `ListTasks` lists its tasks. Any other value
 * — another tenant's agent or one never minted — is the ONE refusal
 * `UNROUTED_TENANT`, byte-identical apart from the JSON-RPC id. The router
 * authenticates before this module runs, so nothing is resolved for an
 * unauthenticated caller. Without the facet (older contract), `tenant` is not
 * read and GetExtendedAgentCard is -32007.
 */
import { HOST_NAME, HOST_VENDOR, HOST_VERSION } from './config.js';
import { HostError } from './errors.js';
import { requestCancel, resolveAndResume, scheduleRun, applyPinDisposition } from './executor.js';
import { principalRef } from './identity.js';
import { nowIso, opaque } from './ids.js';
import { inboundTraceContext, type TraceContext } from './trace-context.js';
import { acceptRun } from './runs.js';
import { route, JSONRPC_INTERFACE_PATHS, type Ctx, type Reply, type Route } from './router.js';
import { TERMINAL, type Host, type Subject } from './host.js';
import type { RunRow } from './store.js';
import { A2A_FACET, auditInbound, decideInbound } from './interop.js';
import { createPushConfig, deletePushConfig, getPushConfig, listPushConfigs, PushError, subscribePush } from './a2a-push.js';
import { agentCardsAdvertised, agentRefOf, resolveRoutingValue, routedWorkflows, type InventoryEntry } from './agents.js';
import { RELAY_WORKFLOW_ID, inboundLabel, inboundOf } from './purpose.js';

export const A2A_SERVER_PROFILES = ['a2a-1.0'] as const;
export const AGENT_CARD_PATH = '/.well-known/agent-card.json';
export const A2A_JSONRPC_PATH = '/a2a/jsonrpc';
const A2A_VERSION = '1.0';

/** A2A 1.0.1 JSON-RPC error codes (interop-map.json a2a.errors). */
export const A2A_ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  EXTENDED_CARD_NOT_CONFIGURED: -32007,
  VERSION_NOT_SUPPORTED: -32009,
} as const;

/**
 * RFC 0211 (interop.md §"The operation mappings", A2A error details): an A2A
 * error's `error.data` is an array of ProtoJSON `Any`, carrying exactly one
 * `google.rpc.ErrorInfo` whose `reason` is the interop-map `a2a.errors` row's
 * and whose `domain` is `a2a-protocol.org` (A2A 1.0.1 §9.5). The standard
 * JSON-RPC codes (-32700…-32603) are not A2A errors and carry no ErrorInfo.
 */
export const ERROR_INFO_TYPE = 'type.googleapis.com/google.rpc.ErrorInfo';
export const A2A_ERROR_DOMAIN = 'a2a-protocol.org';
export const A2A_REASON: Readonly<Record<number, string>> = {
  [-32001]: 'TASK_NOT_FOUND',
  [-32002]: 'TASK_NOT_CANCELABLE',
  [-32003]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [-32004]: 'UNSUPPORTED_OPERATION',
  [-32005]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [-32006]: 'INVALID_AGENT_RESPONSE',
  [-32007]: 'EXTENDED_AGENT_CARD_NOT_CONFIGURED',
  [-32008]: 'EXTENSION_SUPPORT_REQUIRED',
  [-32009]: 'VERSION_NOT_SUPPORTED',
};

/** The JSON-RPC `error` member for `code`: A2A codes carry `data: [ErrorInfo]`; metadata is `map<string,string>`. */
export function rpcErrorMember(code: number, message: string, metadata?: Record<string, string>): Record<string, unknown> {
  const reason = A2A_REASON[code];
  if (reason === undefined) return { code, message };
  const info: Record<string, unknown> = { '@type': ERROR_INFO_TYPE, reason, domain: A2A_ERROR_DOMAIN };
  if (metadata !== undefined && Object.keys(metadata).length > 0) info['metadata'] = metadata;
  return { code, message, data: [info] };
}

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly metadata?: Record<string, string>) { super(message); }
}

/** The run status → Task.status.state projection (interop-map.json a2a.taskState). */
const TASK_STATE: Record<string, string> = {
  pending: 'TASK_STATE_SUBMITTED',
  running: 'TASK_STATE_WORKING',
  paused: 'TASK_STATE_WORKING',
  cancelling: 'TASK_STATE_WORKING',
  'waiting-approval': 'TASK_STATE_INPUT_REQUIRED',
  'waiting-input': 'TASK_STATE_INPUT_REQUIRED',
  'waiting-external': 'TASK_STATE_INPUT_REQUIRED',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  cancelled: 'TASK_STATE_CANCELED',
};

const isSuspended = (status: string): boolean => status.startsWith('waiting-');
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Block (bounded) until the run is terminal or suspended. Both server
 * interfaces answer a blocking request with the run's state at that point; the
 * log stays the source of truth — this only reads the store.
 */
export async function waitForSettle(host: Host, runId: string, capMs: number): Promise<RunRow | undefined> {
  const deadline = Date.now() + capMs;
  for (;;) {
    const run = host.store.getRun(runId);
    if (!run || TERMINAL.has(run.status) || isSuspended(run.status) || Date.now() >= deadline) return run;
    await new Promise((ok) => setTimeout(ok, 20));
  }
}

// ── the Agent Card ─────────────────────────────────────────────────────────

function routedWorkflow(host: Host, workflowId: string = host.config.a2aWorkflowId): { id: string; name: string; description: string; tags: string[] } | null {
  const def = host.workflows.get(workflowId);
  if (!def) return null;
  const tags = Array.isArray(def.metadata?.['tags']) ? (def.metadata['tags'] as unknown[]).map(String) : [];
  return { id: def.id, name: def.name ?? def.id, description: def.description ?? `Runs the OpenWOP workflow ${def.id}`, tags: tags.length > 0 ? tags : ['openwop'] };
}

export function agentCard(host: Host, baseUrl: string): Record<string, unknown> {
  const extended = agentCardsAdvertised(host);
  const skill = routedWorkflow(host);
  return {
    name: HOST_NAME,
    description: `OpenWOP v2 reference host. The interface routes one skill: the workflow ${host.config.a2aWorkflowId}, one run per task.`,
    version: HOST_VERSION,
    // a2a.card supportedInterfaces[]: only interfaces the host routes; the protocolVersion set equals a2a.versions.
    supportedInterfaces: [{ url: `${baseUrl}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION }],
    provider: { organization: HOST_VENDOR, url: 'https://openwop.dev' },
    // a2a.card capabilities: equal to the a2a facets; extendedAgentCard is true iff GetExtendedAgentCard is served (RFC 0202).
    capabilities: { streaming: A2A_FACET.streaming, pushNotifications: host.config.a2aPush, extendedAgentCard: extended },
    // a2a.card securitySchemes | securityRequirements: exactly the authentication the endpoint enforces.
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'An OpenWOP api-key or session credential (Authorization: Bearer <credential>); the Subject it resolves to owns the task.' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    // a2a.card skills[]: skills[].id is the routed workflowId; no skill the host does not route.
    skills: skill === null ? [] : [skill],
  };
}

/**
 * RFC 0202 §C.4 — one inventory entry's card: identity from the entry, never the
 * manifest (SR-1); interfaces, capabilities and security from the host card,
 * each interface carrying `tenant: R`; one skill per routed workflow.
 */
export function perAgentCard(host: Host, baseUrl: string, e: InventoryEntry): Record<string, unknown> {
  const hostCard = agentCard(host, baseUrl);
  const r = e.a2aTenant as string;
  return {
    ...hostCard,
    name: e.persona,
    description: e.description ?? e.label,
    version: e.packVersion,
    // RFC 0202 §C.4: one skill per workflow the host routes to THIS agent.
    skills: routedWorkflows(host, e.agentId).flatMap((id) => { const k = routedWorkflow(host, id); return k === null ? [] : [k]; }),
    supportedInterfaces: (hostCard['supportedInterfaces'] as Array<Record<string, unknown>>).map((i) => ({ ...i, tenant: r })),
  };
}

async function cardHandler(ctx: Ctx): Promise<Reply> {
  return { status: 200, body: agentCard(ctx.host, ctx.baseUrl), headers: { 'Cache-Control': 'public, max-age=60' } };
}

// ── the task projection ────────────────────────────────────────────────────

interface A2AMessage { messageId: string; role: string; parts: unknown[]; taskId?: string; contextId?: string; metadata?: Record<string, unknown> }

function contextOf(host: Host, run: RunRow): string {
  // A run not created over A2A has no persisted A2ATaskState; its contextId falls back to its runId.
  return host.store.a2aTask(run.run_id)?.context_id ?? run.run_id;
}

function historyOf(host: Host, run: RunRow): A2AMessage[] {
  const row = host.store.a2aTask(run.run_id);
  return row ? (JSON.parse(row.history_json) as A2AMessage[]) : [];
}

export function taskOf(host: Host, run: RunRow, historyLength?: number): Record<string, unknown> {
  const history = historyOf(host, run);
  const task: Record<string, unknown> = {
    id: run.run_id,
    contextId: contextOf(host, run),
    status: { state: TASK_STATE[run.status] ?? 'TASK_STATE_WORKING', timestamp: run.updated_at },
    history: historyLength === undefined ? history : historyLength === 0 ? [] : history.slice(-historyLength),
    artifacts: [],
  };
  if (isSuspended(run.status) && run.current_node_id !== null) {
    const pending = host.store.pendingInterruptForNode(run.run_id, run.current_node_id);
    if (pending) task['metadata'] = { openwop: { interrupt: { kind: pending.kind, nodeId: pending.node_id } } };
    if (pending?.kind === 'credential') {
      // RFC 0199 §D.1 (interop-map.json a2a.taskState override (waiting-input, credential)):
      // TASK_STATE_AUTH_REQUIRED, with a status message naming the provider and carrying connectUrl —
      // A2A §7.6.1's out-of-band means. The message carries no credential and no interrupt token.
      const data = (JSON.parse(pending.payload_json) as { data?: { provider?: string; scopes?: string[]; connectUrl?: string } }).data ?? {};
      const scopes = Array.isArray(data.scopes) && data.scopes.length > 0 ? ` (${data.scopes.join(' ')})` : '';
      task['status'] = { state: 'TASK_STATE_AUTH_REQUIRED', timestamp: run.updated_at, message: { messageId: `auth-${pending.interrupt_id.split('/')[1] ?? pending.interrupt_id}`, role: 'ROLE_AGENT', parts: [{ text: `Authorize ${String(data.provider)}${scopes}: ${String(data.connectUrl)}` }], taskId: run.run_id, contextId: contextOf(host, run) } };
    }
  }
  return task;
}

/** A task the caller cannot read is answered exactly as a nonexistent one (Isolation) — including a foreign tenant REST refuses 403. */
function readableRun(host: Host, subject: Subject, id: unknown): RunRow {
  if (typeof id !== 'string' || id.length === 0) throw new RpcError(A2A_ERR.TASK_NOT_FOUND, 'task not found');
  const run = host.store.getRun(id);
  if (!run || run.tenant !== subject.tenant) throw new RpcError(A2A_ERR.TASK_NOT_FOUND, 'task not found');
  return applyPinDisposition(host, run);
}

function parseMessage(raw: unknown): A2AMessage {
  if (!isObject(raw)) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'params.message MUST be a Message object');
  const { messageId, role, parts } = raw;
  if (typeof messageId !== 'string' || messageId.length === 0) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.messageId is REQUIRED');
  if (typeof role !== 'string' || role.length === 0) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.role is REQUIRED');
  if (!Array.isArray(parts)) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.parts MUST be an array');
  for (const p of parts) if (!isObject(p) || !('text' in p || 'data' in p || 'raw' in p || 'url' in p)) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'a Part is discriminated by member presence (text | raw | url | data)');
  if (raw['taskId'] !== undefined && typeof raw['taskId'] !== 'string') throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.taskId MUST be a string');
  if (raw['contextId'] !== undefined && typeof raw['contextId'] !== 'string') throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.contextId MUST be a string');
  if (raw['metadata'] !== undefined && !isObject(raw['metadata'])) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.metadata MUST be an object');
  const m: A2AMessage = { messageId, role, parts };
  if (typeof raw['taskId'] === 'string') m.taskId = raw['taskId'];
  if (typeof raw['contextId'] === 'string') m.contextId = raw['contextId'];
  if (isObject(raw['metadata'])) m.metadata = raw['metadata'];
  return m;
}

/** The resumeValue a message carries: `metadata.openwop.interrupt`, else the first `data` part. */
function resumeValueOf(m: A2AMessage): unknown {
  const openwop = m.metadata?.['openwop'];
  if (isObject(openwop) && 'interrupt' in openwop) return openwop['interrupt'];
  const data = m.parts.find((p): p is Record<string, unknown> => isObject(p) && 'data' in p);
  return data === undefined ? undefined : data['data'];
}

function appendHistory(host: Host, run: RunRow, m: A2AMessage): void {
  const history = historyOf(host, run);
  history.push({ ...m, taskId: run.run_id, contextId: contextOf(host, run) });
  host.store.setA2AHistory(run.run_id, JSON.stringify(history));
}

/** A REST refusal from a shared code path, rendered in the binding's vocabulary. */
function fromHostError(e: HostError): RpcError {
  if (e.code === 'run_terminal' || e.code === 'interrupt_already_resolved') return new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, e.message);
  if (e.status === 404) return new RpcError(A2A_ERR.TASK_NOT_FOUND, 'task not found');
  if (e.status === 400 || e.status === 403 || e.status === 422) return new RpcError(A2A_ERR.INVALID_PARAMS, e.message);
  if (e.status === 409) return new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, e.message);
  return new RpcError(A2A_ERR.INTERNAL, 'the host failed to serve the request');
}

const BLOCK_CAP_MS = 3000;

// ── the methods ────────────────────────────────────────────────────────────

async function sendMessage(host: Host, subject: Subject, params: Record<string, unknown>, agent: InventoryEntry | null, trace: TraceContext | null): Promise<Record<string, unknown>> {
  const m = parseMessage(params['message']);
  const configuration = params['configuration'];
  if (configuration !== undefined && !isObject(configuration)) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'configuration MUST be an object');
  if (isObject(configuration) && configuration['returnImmediately'] === true) {
    throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, 'configuration.returnImmediately requires a2a.durableTasks, which this host does not advertise');
  }
  // message.messageId is the idempotency seed: a repeat from the same principal answers the task it already reached.
  const principal = `${subject.tenant}|${principalRef(subject)}`;
  const seen = host.store.a2aMessageRun(principal, m.messageId);
  if (seen !== undefined) {
    const run = readableRun(host, subject, seen);
    return { task: taskOf(host, (await waitForSettle(host, run.run_id, BLOCK_CAP_MS)) ?? run) };
  }

  if (m.taskId === undefined) {
    const workflowId = agent !== null ? routedWorkflows(host, agent.agentId)[0] : host.config.a2aWorkflowId;
    const def = workflowId === undefined ? undefined : host.workflows.get(workflowId);
    if (!def) throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, 'the interface routes no skill on this host');
    const inputs = Object.fromEntries(def.variables.filter((v) => v.defaultValue !== undefined).map((v) => [v.name, v.defaultValue]));
    // security-defaults.md §Onward hops: the relay forwards this message's text, carrying its label.
    const label = inboundLabel(m.metadata);
    if (label === 'invalid') throw new RpcError(A2A_ERR.INVALID_PARAMS, 'metadata.openwop.permittedPurposes MUST be an array of strings');
    const a2aInbound = def.id === RELAY_WORKFLOW_ID ? { a2aInbound: inboundOf(m.parts, label) } : {};
    // RFC 0202 §D.9: a run started through R is created in the CALLER'S tenant of record, the agent pinned.
    const run = acceptRun(host, subject, def.id, inputs, { transport: 'a2a', ...(agent !== null ? { agent: agentRefOf(agent) } : {}), ...(trace !== null ? { traceContext: trace } : {}), ...a2aInbound }, null);
    const contextId = m.contextId ?? `ctx-${opaque()}`;
    host.store.insertA2ATask({ run_id: run.run_id, tenant: subject.tenant, context_id: contextId, history_json: '[]', created_at: nowIso() });
    appendHistory(host, run, m);
    host.store.recordA2AMessage(principal, m.messageId, run.run_id);
    scheduleRun(host, run.run_id);
    return { task: taskOf(host, (await waitForSettle(host, run.run_id, BLOCK_CAP_MS)) ?? run) };
  }

  const run = readableRun(host, subject, m.taskId);
  // A2A §3.4.3: a message whose contextId is not its task's is refused, and NOTHING changes.
  if (m.contextId !== undefined && m.contextId !== contextOf(host, run)) {
    throw new RpcError(A2A_ERR.INVALID_PARAMS, 'message.contextId is not the task\'s contextId');
  }
  // a2a.operations SendMessage (taskId, run terminal and retained): no event is appended.
  if (TERMINAL.has(run.status)) throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, `the task is ${TASK_STATE[run.status] ?? run.status}; a terminal task accepts no message`);
  if (!isSuspended(run.status) || run.current_node_id === null) {
    // a2a.operations (taskId, run not suspended and not terminal): no declared input path on this host.
    throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, 'the task is not waiting for input; this host declares no input path for a running task');
  }
  const pending = host.store.pendingInterruptForNode(run.run_id, run.current_node_id);
  if (!pending) throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, 'the task has no open interrupt');
  const resumeValue = resumeValueOf(m);
  if (resumeValue === undefined) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'the message carries no resumeValue (metadata.openwop.interrupt or a data part)');
  // The REST resolveInterruptByRun path: validation, approver eligibility, the atomic claim, the log.
  resolveAndResume(host, run, pending, resumeValue, subject);
  const fresh = host.store.getRun(run.run_id) ?? run;
  appendHistory(host, fresh, m);
  host.store.recordA2AMessage(principal, m.messageId, run.run_id);
  return { task: taskOf(host, (await waitForSettle(host, run.run_id, BLOCK_CAP_MS)) ?? fresh) };
}

function historyLengthOf(params: Record<string, unknown>): number | undefined {
  const h = params['historyLength'];
  if (h === undefined || h === null) return undefined;
  if (typeof h !== 'number' || !Number.isInteger(h) || h < 0) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'historyLength MUST be a non-negative integer');
  return h;
}

function getTask(host: Host, subject: Subject, params: Record<string, unknown>): Record<string, unknown> {
  const historyLength = historyLengthOf(params);
  return taskOf(host, readableRun(host, subject, params['id']), historyLength);
}

const WIRE_STATES = new Set(Object.values(TASK_STATE));

/**
 * a2a.operations ListTasks: exactly the set listRuns returns to this Subject
 * (tenant is a WHERE clause there), filtered by contextId and status; the
 * `tenant` parameter never selects a tenant — at most it narrows to one agent
 * of the caller's own inventory (RFC 0202; resolved in dispatch).
 */
const agentIdOf = (r: RunRow): string | undefined => (JSON.parse(r.options_json) as { agent?: { agentId?: string } }).agent?.agentId;

function listTasks(host: Host, subject: Subject, params: Record<string, unknown>, agent: InventoryEntry | null): Record<string, unknown> {
  const contextId = params['contextId'];
  if (contextId !== undefined && typeof contextId !== 'string') throw new RpcError(A2A_ERR.INVALID_PARAMS, 'contextId MUST be a string');
  const status = params['status'];
  if (status !== undefined && (typeof status !== 'string' || !WIRE_STATES.has(status))) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'status MUST be a TaskState this host projects');
  const pageSizeRaw = params['pageSize'];
  let pageSize = 50;
  if (pageSizeRaw !== undefined) {
    if (typeof pageSizeRaw !== 'number' || !Number.isInteger(pageSizeRaw) || pageSizeRaw < 1 || pageSizeRaw > 100) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'pageSize MUST be an integer 1-100');
    pageSize = pageSizeRaw;
  }
  const tokenRaw = params['pageToken'];
  let offset = 0;
  if (tokenRaw !== undefined && tokenRaw !== '') {
    const decoded = typeof tokenRaw === 'string' ? Buffer.from(tokenRaw, 'base64url').toString('utf8') : '';
    if (!/^o:(0|[1-9][0-9]*)$/.test(decoded)) throw new RpcError(A2A_ERR.INVALID_PARAMS, 'pageToken is not one this host minted');
    offset = Number(decoded.slice(2));
  }
  const historyLength = historyLengthOf(params);
  const runs = host.store.listRuns(subject.tenant, { limit: 100_000 })
    .filter((r) => contextId === undefined || contextOf(host, r) === contextId)
    .filter((r) => agent === null || agentIdOf(r) === agent.agentId)
    .filter((r) => status === undefined || TASK_STATE[r.status] === status)
    // ordered by status timestamp, newest first
    .sort((a, b) => (a.updated_at === b.updated_at ? (a.run_id < b.run_id ? 1 : -1) : a.updated_at < b.updated_at ? 1 : -1));
  const page = runs.slice(offset, offset + pageSize);
  const next = offset + pageSize < runs.length ? Buffer.from(`o:${offset + pageSize}`).toString('base64url') : '';
  return { tasks: page.map((r) => taskOf(host, applyPinDisposition(host, r), historyLength)), nextPageToken: next, pageSize, totalSize: runs.length };
}

function cancelTask(host: Host, subject: Subject, params: Record<string, unknown>): Record<string, unknown> {
  const run = readableRun(host, subject, params['id']);
  if (TERMINAL.has(run.status)) throw new RpcError(A2A_ERR.TASK_NOT_CANCELABLE, `the task is ${TASK_STATE[run.status] ?? run.status}`);
  try {
    requestCancel(host, run, 'a2a-cancel-task');
  } catch (e) {
    if (e instanceof HostError && e.code === 'run_terminal') throw new RpcError(A2A_ERR.TASK_NOT_CANCELABLE, e.message);
    throw e;
  }
  return taskOf(host, host.store.getRun(run.run_id) ?? run);
}

/** The run for a push-config read/delete, or null when the caller cannot read it (answered as an unknown id, never as a distinct refusal). */
function readableOrNull(host: Host, subject: Subject, id: unknown): RunRow | null {
  try { return readableRun(host, subject, id); } catch (e) { if (e instanceof RpcError) return null; throw e; }
}

/** RFC 0214 — the four push-config methods (interop-map a2a.operations push rows). */
function pushMethod(host: Host, subject: Subject, method: string, params: Record<string, unknown>): Record<string, unknown> {
  try {
    switch (method) {
      case 'CreateTaskPushNotificationConfig': {
        const run = readableRun(host, subject, params['taskId']);
        if (TERMINAL.has(run.status)) throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, 'a terminal task has no further state to push');
        return createPushConfig(host, run, params, statusOf(host, run).state);
      }
      case 'GetTaskPushNotificationConfig': return getPushConfig(host, readableOrNull(host, subject, params['taskId']), params['id']);
      case 'ListTaskPushNotificationConfigs': return listPushConfigs(host, readableRun(host, subject, params['taskId']), params['pageSize'], params['pageToken']);
      default: return deletePushConfig(host, readableOrNull(host, subject, params['taskId']), params['id']);
    }
  } catch (e) {
    if (e instanceof PushError) throw new RpcError(e.kind === 'invalid' ? A2A_ERR.INVALID_PARAMS : A2A_ERR.TASK_NOT_FOUND, e.message);
    throw e;
  }
}

/** The status a push carries: taskOf's projection, as a TaskStatusUpdateEvent. */
function statusOf(host: Host, run: RunRow): { state: string; update: Record<string, unknown> } {
  const task = taskOf(host, run);
  const status = task['status'] as { state: string };
  return { state: status.state, update: { taskId: run.run_id, contextId: task['contextId'], status } };
}

/** Wire the push worker onto the host's live event bus (server.ts boot). */
export function startA2APush(host: Host): void {
  if (host.config.a2aPush) subscribePush(host, (run) => statusOf(host, run));
}

/** RFC 0202 §D.7 — the one refusal for a `tenant` that is not a routing value in the caller's inventory. */
const UNROUTED_TENANT = (): RpcError => new RpcError(A2A_ERR.INVALID_PARAMS, 'tenant does not name an agent this caller can address');

async function dispatch(host: Host, subject: Subject, method: string, params: Record<string, unknown>, baseUrl: string, trace: TraceContext | null): Promise<Record<string, unknown>> {
  let agent: InventoryEntry | null = null;
  if (agentCardsAdvertised(host) && params['tenant'] !== undefined && params['tenant'] !== '') {
    if (typeof params['tenant'] !== 'string') throw UNROUTED_TENANT();
    agent = resolveRoutingValue(host, subject, params['tenant']);
    if (agent === null) throw UNROUTED_TENANT();
  }
  switch (method) {
    case 'SendMessage': return sendMessage(host, subject, params, agent, trace);
    case 'GetTask': return getTask(host, subject, params);
    case 'ListTasks': return listTasks(host, subject, params, agent);
    case 'CancelTask': return cancelTask(host, subject, params);
    case 'SendStreamingMessage':
    case 'SubscribeToTask':
      throw new RpcError(A2A_ERR.UNSUPPORTED_OPERATION, `${method} requires a2a.streaming, which this host does not advertise`);
    case 'CreateTaskPushNotificationConfig':
    case 'GetTaskPushNotificationConfig':
    case 'ListTaskPushNotificationConfigs':
    case 'DeleteTaskPushNotificationConfig':
      if (!host.config.a2aPush) throw new RpcError(A2A_ERR.PUSH_NOT_SUPPORTED, `${method} requires a2a.pushNotifications, which this host does not advertise`);
      return pushMethod(host, subject, method, params);
    case 'GetExtendedAgentCard':
      if (!agentCardsAdvertised(host)) throw new RpcError(A2A_ERR.EXTENDED_CARD_NOT_CONFIGURED, 'capabilities.extendedAgentCard is false on this host');
      return agent === null ? agentCard(host, baseUrl) : perAgentCard(host, baseUrl, agent);
    default:
      throw new RpcError(A2A_ERR.METHOD_NOT_FOUND, `method ${method} is not served`);
  }
}

type RpcId = string | number | null;
const rpcError = (id: RpcId, code: number, message: string, metadata?: Record<string, string>): Reply => ({ status: 200, body: { jsonrpc: '2.0', id, error: rpcErrorMember(code, message, metadata) }, headers: { 'A2A-Version': A2A_VERSION } });

async function jsonRpcHandler(ctx: Ctx): Promise<Reply> {
  const subject = ctx.subject;
  if (subject === null) return rpcError(null, A2A_ERR.INTERNAL, 'the interface is authenticated');
  let parsed: unknown;
  try { parsed = JSON.parse((await ctx.raw()).toString('utf8')); } catch { return rpcError(null, A2A_ERR.PARSE, 'the request body is not JSON'); }
  if (!isObject(parsed) || parsed['jsonrpc'] !== '2.0' || typeof parsed['method'] !== 'string') return rpcError(null, A2A_ERR.INVALID_REQUEST, 'not a JSON-RPC 2.0 request');
  const rawId = parsed['id'];
  const id: RpcId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
  const version = ctx.header('a2a-version');
  // RFC 0242 §B.2: every inbound negotiation, accepted or refused, is recorded for the caller's tenant.
  const named = version !== null && version.trim() !== '' ? version.trim() : undefined;
  auditInbound(ctx.host, subject.tenant, 'a2a', named, decideInbound('a2a', named));
  if (version !== null && version.trim() !== '' && version.trim() !== A2A_VERSION) {
    // RFC 0211 §E: the versions this interface serves, comma-joined (ErrorInfo.metadata is map<string,string>).
    return rpcError(id, A2A_ERR.VERSION_NOT_SUPPORTED, `A2A-Version ${version.trim()} is not served; this interface serves ${A2A_VERSION}`, { supportedVersions: A2A_VERSION });
  }
  const params = parsed['params'] === undefined ? {} : parsed['params'];
  if (!isObject(params)) return rpcError(id, A2A_ERR.INVALID_PARAMS, 'params MUST be an object');
  try {
    // interop.md §Trace context (RFC 0207): Message.metadata.openwop.traceparent, when valid, is the parent — else the header; malformed is ignored.
    const message = isObject(params['message']) ? params['message'] : {};
    const openwop = isObject(message['metadata']) && isObject(message['metadata']['openwop']) ? message['metadata']['openwop'] : null;
    const trace = inboundTraceContext(openwop, (n) => ctx.header(n));
    const startedAt = new Date().toISOString();
    let ok = false;
    try {
      const result = await dispatch(ctx.host, subject, parsed['method'], params, ctx.baseUrl, trace);
      ok = true;
      return { status: 200, body: { jsonrpc: '2.0', id, result }, headers: { 'A2A-Version': A2A_VERSION } };
    } finally {
      // telemetry.ts exports this as the SERVER span of the request, on the trace it adopted:
      // the run it starts may still be running when the caller looks for that trace.
      if (trace !== null) {
        const ex: A2aExchange = { method: String(parsed['method']), traceparent: trace.traceparent, startedAt, endedAt: new Date().toISOString(), ok };
        ctx.host.bus.emit('a2a-exchange', ex);
      }
    }
  } catch (e) {
    if (e instanceof RpcError) return rpcError(id, e.code, e.message, e.metadata);
    if (e instanceof HostError) { const r = fromHostError(e); return rpcError(id, r.code, r.message); }
    process.stderr.write(`[a2a] ${String((e as Error)?.stack ?? e)}\n`);
    return rpcError(id, A2A_ERR.INTERNAL, 'the host failed to serve the request');
  }
}

/** One inbound A2A JSON-RPC request that carried a valid trace context (RFC 0207). A method and an outcome: never the message. */
export interface A2aExchange {
  readonly method: string;
  readonly traceparent: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly ok: boolean;
}

export function a2aServerRoutes(): Route[] {
  JSONRPC_INTERFACE_PATHS.add(A2A_JSONRPC_PATH);
  return [
    route('GET', AGENT_CARD_PATH, false, cardHandler, 'both'),
    route('POST', A2A_JSONRPC_PATH, true, jsonRpcHandler, 'both'),
  ];
}
