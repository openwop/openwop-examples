/**
 * capabilities.md — one well-known resource, header-selected representation:
 *   no header  ⇒ preferredVersion's major (versioning.md §1.3); through the
 *                overlap that is the v1 document with protocolVersions[] +
 *                preferredVersion additive (RFC 0176 §C.1)
 *   OpenWOP-Version: 2 ⇒ the closed v2 root: metadata keys + family records
 *                {status, since, witness, ...facets}; no wrapper, no dotted
 *                mirror, no profiles[], no supportedTransports, no grpc.
 * Both carry a standard ETag and honour If-None-Match with 304.
 */
import { hostEventTypes } from './host-events.js';
import { HTTP_CLIENT } from './safe-fetch.js';
import { BUDGET_DIMENSIONS } from './budget.js';
import { createHash, createPublicKey } from 'node:crypto';
import { SERVED_VERSIONS, V1_RETIRED, ENGINE_VERSION, EVENT_LOG_SCHEMA_VERSION, EXTENSION_ORG, HOST_ID, HOST_NAME, HOST_VENDOR, HOST_VERSION, PROTOCOL_VERSIONS, SEAMS_PROFILE_ID, BUNDLE_SIGNING_KEY_ID, KEYS_DIR, SESSION_ISSUER, API_KEY_ISSUER, V1_VERSION } from './config.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from './host.js';
import { SANDBOX_FACET } from './sandbox.js';
import { SAML_LANE_ISSUER, SUBJECT_LINK_KEY } from './saml-scim.js';
import { a2aFacet, MCP_FACET } from './interop.js';
import { A2A_SERVER_PROFILES, AGENT_CARD_PATH } from './a2a-server.js';
import { MCP_MOUNT_PATH, MCP_SERVER_FEATURES, MCP_SERVER_PROFILES } from './mcp-server.js';
import { secretRotation, signatureAlgorithms } from './webhooks.js';
import { CATALOG, credentialInterruptAdvertised, oauthSupported } from './oauth.js';
import { mcpClientAdvertised } from './mcp-client.js';
import { agentCardsAdvertised } from './agents.js';
import { MAX_PARTICIPANTS, councilSupported } from './council.js';
import { DECLARED_SOURCES, nondeterminismAdvertised } from './nondeterminism.js';
import { relayAvailable } from './purpose.js';
import { OTLP_PROTOCOLS, telemetryEnabled } from './telemetry.js';

const SINCE = '2.0';
/**
 * capabilities.md §8 — the `technical` maturity axis IS the record's `status`,
 * and `until` is REQUIRED when a record is not `stable`. `spec/v2/declaration.json`
 * declares every family this host advertises `technical: experimental` except
 * `limits`, so the records say so rather than over-claiming maturity. `2.1` is
 * the horizon by which each either stabilises or carries a removal row; it is
 * not in the past while the host serves 2.0.
 */
const EXPERIMENTAL_UNTIL = '2.1';

/** Fixtures whose semantics are v2 claims (the v2 quorum rule; cycles), never offered on the v1 document. */
// RFC 0265's unwind fixture is a v2 witness (v2-compensation-unwind); the frozen v1 tree has no scenario for it.
const V2_ONLY_FIXTURES = new Set(['conformance-interrupt-quorum', 'conformance-approval-reject-loopback', 'conformance-replay-ordinal-loop', 'conformance-purpose-relay', 'conformance-compensate-unwind']);

export function advertisedFixtures(host: Host, major: 1 | 2 = 2): string[] {
  // The v1 contract refuses core.conversationGate (conversationPrimitive is a v2-root claim here),
  // so a fixture that needs it is not advertised on the v1 document. Nor is the quorum fixture:
  // this host implements the v2 quorum rule (interrupt.md §Rejection), not the v1
  // openwop-interrupt-quorum profile's incremental vote events.
  return [...host.workflows.entries()].filter(([id, d]) => major === 2 || (!V2_ONLY_FIXTURES.has(id) && !d.nodes.some((n) => n.typeId === 'core.conversationGate'))).map(([id]) => id).sort();
}

/** runs.md §Conversation — presence is the claim; made only when a fixture exercises the gate. */
function conversationAdvertised(host: Host): boolean {
  return [...host.workflows.values()].some((d) => d.nodes.some((n) => n.typeId === 'core.conversationGate'));
}


/**
 * RFC 0168 §E.2 — the public half of the key this host signs bundles with,
 * derived from `keys/host.pub.pem` at startup rather than pasted in.
 *
 * Deriving it matters. A hand-copied constant can drift from the key that
 * actually signs, and the failure is invisible until a verifier tries to check
 * a bundle and cannot — which is the worst place to discover it. Reading the
 * same file the signer reads makes the published value wrong only if the key
 * itself is wrong.
 *
 * The wire form is raw base64url, unpadded (43 chars) — NOT PEM. That is the
 * last 32 bytes of the SPKI DER, which is the Ed25519 point itself.
 */
function signingPublicKeyB64u(): string {
  const pem = readFileSync(join(KEYS_DIR, 'host.pub.pem'), 'utf8');
  const der = createPublicKey(pem).export({ type: 'spki', format: 'der' }) as Buffer;
  return der.subarray(der.length - 32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The `signingKeys[]` record, identical on both roots — a bundle is v3 regardless of major. */
export function signingKeys(): ReadonlyArray<Record<string, unknown>> {
  return [{ keyId: BUNDLE_SIGNING_KEY_ID, alg: 'ed25519', publicKey: signingPublicKeyB64u(), use: 'certification-bundle' }];
}

/** The closed v2 root (schemas/v2/capabilities.schema.json). */
export function v2Document(host: Host, baseUrl: string): Record<string, unknown> {
  const c = host.config;
  const record = (witness: string, facets: Record<string, unknown> = {}): Record<string, unknown> => ({ status: 'experimental', since: SINCE, until: EXPERIMENTAL_UNTIL, witness, ...facets });
  const stable = (witness: string, facets: Record<string, unknown> = {}): Record<string, unknown> => ({ status: 'stable', since: SINCE, witness, ...facets });
  const doc: Record<string, unknown> = {
    protocolVersions: [...SERVED_VERSIONS],
    preferredVersion: c.preferredVersion,
    ...(c.minClientVersion !== null ? { minClientVersion: c.minClientVersion } : {}),
    implementation: { name: HOST_NAME, version: HOST_VERSION, vendor: HOST_VENDOR },
    engineVersion: ENGINE_VERSION,
    eventLogSchemaVersion: EVENT_LOG_SCHEMA_VERSION,
    signingKeys: signingKeys(),
    fixtures: advertisedFixtures(host),
    testing: { testKeyPrefix: 'ow2k_' },
    extensions: {
      [`${EXTENSION_ORG}.host`]: { hostId: HOST_ID, build: c.hostBuild, webhookBackoffBaseMs: c.webhookBackoffBaseMs, deadLetterRetentionDays: c.webhookRetentionDays },
    },
    // ── core families ───────────────────────────────────────────────────
    // host-services.md §`httpClient`: the guarded client behind the reserved safeFetch probe node (safe-fetch.ts).
    httpClient: record('witnessable-gated', { ...HTTP_CLIENT, methods: [...HTTP_CLIENT.methods], safeFetch: {} }),
    // runs.md §`budget` section: the one dimension this host counts (budget.ts). `run` is the only scope with a wire surface.
    // RFC 0231: `onExhaustion` names the behaviours served — `fail` only (budget.ts refuses `interrupt`). Advertised
    // once the installed contract defines the facet; before that the refusal is a stated deviation (README).
    budget: record('witnessable-gated', { dimensions: [...BUDGET_DIMENSIONS], enforce: 'hard', scopes: ['run'], ...(host.artifacts.budgetOnExhaustionFacet ? { onExhaustion: ['fail'] } : {}) }),
    limits: stable('witnessable-gated', { clarificationRounds: 0, maxNodeExecutions: 1000, maxRunDurationMs: 600_000, maxRequestBodyBytes: 4_194_304 }),
    eventLog: record('claims-check', { crossEngineOrdering: { orderingModel: 'global-sequencer' } }),
    // RFC 0259: resolvedVia recorded on every token resolution (runs.ts resolveByToken), once the installed contract defines it.
    interrupt: record('witnessable-gated', { tokenAlgs: ['hs256'], refKinds: ['principal'], ...(host.artifacts.interruptResolvedViaFacet ? { resolvedVia: true } : {}) }),
    runList: record('witnessable-gated', { maxPageSize: 100, filters: ['workflowId', 'status'] }),
    replay: record('witnessable-gated', { modes: ['replay', 'branch'], retention: { days: c.replayRetentionDays }, effectSeamsManifest: '/host/effect-seams' }),
    // host-services.md §secrets (secrets.ts) — the host's own store, which holds the suite's canary.
    // No facet is claimed: no scopes, no runSecrets, no in-pack resolution.
    secrets: record('witnessable-gated'),
    // telemetry.md (RFC 0262) — presence is the claim that this host exports OTLP traces,
    // so it is made only while the operator has configured an endpoint (telemetry.ts).
    ...(telemetryEnabled() ? { telemetry: record('witnessable-gated', { otlp: { protocols: [...OTLP_PROTOCOLS] } }) } : {}),
    // RFC 0188 §A.5 — the DELIVERY dead-letter sink, distinct from the top-level
    // `deadLetter` FAMILY (RFC 0053), which is the RUN sink. `retentionDays` is
    // read from the same config the purge timer uses and that `expiresAt` is
    // derived from, so the advertisement, the record and the mechanism cannot
    // drift apart into a number that is merely restated.
    // RFC 0201: `standard-webhooks-1` and `secretRotation` appear only when the installed contract defines them.
    webhooks: record('witnessable-gated', { signatureAlgorithms: signatureAlgorithms(host), retryPolicy: { maxAttempts: c.webhookMaxAttempts, backoff: 'exponential' }, deadLetter: { retentionDays: c.webhookRetentionDays, maxPageSize: c.webhookDeadLetterMaxPageSize }, ...(secretRotation(host) ? { secretRotation: secretRotation(host) } : {}) }),
    idempotency: record('witnessable-gated', { crossRegion: 'single-region' }),
    compensation: record('seam-gated', { profileVersion: '1', orderingModels: ['reverse-completion'], manualIntervention: false }),
    feedback: record('witnessable-gated', { targets: ['run', 'event', 'node'], signals: ['rating', 'correction', 'label', 'flag'] }),
    heartbeat: record('witnessable-gated', { minIntervalSec: 5, maxRuntimeMs: 1000, deliveryChannel: '/host/events' }),
    // RFC 0236: only the conformance seam's example types, so advertised only when the seams profile is mounted and the contract defines the family.
    ...(hostEventTypes(host).length > 0 ? { hostEvents: record('witnessable-gated', { types: hostEventTypes(host) }) } : {}),
    // interop.md: the facets carry every required field; the seams profile drives the exchange (§22/§23) and the audit event is on the host's own log.
    // RFC 0208: the host is also an A2A 1.0 SERVER (profile a2a-1.0, the card at
    // agentCardUrl, one JSON-RPC interface — a2a-server.ts) and an MCP 2026-07-28
    // SERVER (profile mcp-2026-07-28, a streamable-HTTP mount at serverUrls[0] —
    // mcp-server.ts). The URLs are absolute and derived from the request, so the
    // document names the origin the caller actually reached.
    // RFC 0202: `agentCards` — each GET /agents entry is an A2A card behind its a2aTenant — only when the installed contract defines it.
    a2a: record('seam-gated', { ...a2aFacet(host), profiles: [...A2A_SERVER_PROFILES], agentCardUrl: `${baseUrl}${AGENT_CARD_PATH}`, ...(agentCardsAdvertised(host) ? { agentCards: true } : {}) }),
    // RFC 0204: `client` — pack code gets ctx.mcp (mcp-client.ts) — only when the installed contract defines it and a server is bound.
    mcp: record('seam-gated', { ...MCP_FACET, revisions: [...MCP_FACET.revisions], mrtr: { ...MCP_FACET.mrtr }, profiles: [...MCP_SERVER_PROFILES], features: [...MCP_SERVER_FEATURES], serverMount: { transports: ['streamable-http'] }, serverUrls: [`${baseUrl}${MCP_MOUNT_PATH}`], ...(mcpClientAdvertised(host) ? { client: true } : {}) }),
    // tool-catalog.md (RFC 0204): the executor's node types, classified by hand, plus every bound MCP server's tools (unclassified ⇒ write).
    toolCatalog: record('witnessable-gated', { sources: mcpClientAdvertised(host) ? ['node-pack', 'mcp'] : ['node-pack'] }),
    // workflow-chain-packs.md: registering, expanding and bounding chains is the
    // obligation; the advertised maxDepth IS the enforced one (chains.ts).
    workflowChainPacks: record('witnessable-gated', { subChains: { maxDepth: c.chainMaxDepth } }),
    // No `packs` record. packs.md §"The packs capability": a host MUST NOT advertise
    // `packs` unless it resolves pack references through a registry reachable from its
    // discovery document, and this one resolves none — it validates packs installed
    // through the seams-profile test catalog (`conformance.seamsProfile` below), which is
    // how the spec says a test catalog is exposed. The record carried only the
    // DEPRECATED `testMode` facet, which MUST NOT be a second way to claim that seam.
    // security-defaults.md §Sandbox isolation: the family binds the eight node-pack-sandbox-* invariants; the seam (§8) is how the suite drives them.
    sandbox: record('seam-gated', { isolationModel: SANDBOX_FACET.isolationModel, allowedHostCalls: [...SANDBOX_FACET.allowedHostCalls], memoryLimitBytes: c.sandboxMemoryLimitBytes, wallClockLimitMs: c.sandboxWallClockLimitMs }),
    workspace: record('witnessable-gated', { versioned: false, maxFileBytes: 262_144, maxFiles: 256 }),
    auth: record('seam-gated', c.oidcOnly && c.oidcIssuerUrl !== null ? {
      // RFC 0200 §A.4 (`OPENWOP_AUTH_OIDC_ONLY`): the one lane identity.ts admits.
      lanes: [{ lane: 'oidc', issuers: [c.oidcIssuerUrl], revocation: 'exp-and-recheck', revocationWindowSeconds: 300, minimumAssurance: 'bearer' }],
    } : {
      lanes: [
        { lane: 'api-key', issuers: [API_KEY_ISSUER], revocation: 'next-request', minimumAssurance: 'bearer' },
        { lane: 'session', issuers: [SESSION_ISSUER], revocation: 'next-request', minimumAssurance: 'bearer' },
        // RFC 0159 / RFC 0163: both lanes advertised implies the linking contract; the key class is declared (§A.1) and honoured (§A.2).
        { lane: 'saml', issuers: [SAML_LANE_ISSUER], revocation: 'not-on-or-after', minimumAssurance: 'bearer' },
        { lane: 'scim', issuers: [SAML_LANE_ISSUER], revocation: 'bound-connection', minimumAssurance: 'bearer' },
        { lane: 'workload', issuers: [...c.workloadTrustRoots], revocation: 'delegation-expiry', minimumAssurance: 'key-bound', delegationProofs: ['svid-chain', 'mtls-key-binding'] },
        // RFC 0200: the `oidc` lane exists only when an issuer is configured, because
        // advertising it BINDS this host to identity.md §2.5 (protected-resource metadata
        // and challenges) — and because a lane whose trust root the host cannot reach
        // would be a shape it never honours. Configured, the host really verifies against
        // that issuer's JWKS (oidc-lane.ts), exactly as the `saml` lane really verifies
        // against `urn:openwop:conformance:idp`.
        ...(c.oidcIssuerUrl === null ? [] : [{ lane: 'oidc', issuers: [c.oidcIssuerUrl], revocation: 'exp-and-recheck', revocationWindowSeconds: 300, minimumAssurance: 'bearer' }]),
      ],
      subjectLinkKey: SUBJECT_LINK_KEY,
    }),
  };
  // runs.md §"Conversation and residency capabilities": the conformance mock conversation
  // (open → one auto-resumed exchange → close, executor.ts runConversation). RFC 0205 §B: its
  // turn carries A2A `parts` when the installed contract declares them.
  if (conversationAdvertised(host)) doc['conversationPrimitive'] = record('claims-check');
  // conversation.md §multiPartyConversation (RFC 0239, council.ts): the roster seat, its refusals, and a ceiling below the suite's 64-member fixture.
  // replay.md §Declared nondeterminism (RFC 0237, nondeterminism.ts): the declared sources, each recorded and replayed.
  if (nondeterminismAdvertised(host)) doc['nondeterminismPolicy'] = record('witnessable-gated', { declared: true, sources: [...DECLARED_SOURCES] });
  // security-defaults.md §Onward hops: the relay is this host's one onward hop for labelled data (purpose.ts).
  if (relayAvailable(host)) doc['purposePropagation'] = record('witnessable-gated', { propagatesOnward: true });
  if (councilSupported(host)) doc['multiPartyConversation'] = record('witnessable-gated', { maxParticipants: MAX_PARTICIPANTS });
  // RFC 0199 (oauth.md): the host is an OAuth authorization-code client for the suite's synthetic
  // providers (oauth.ts). Advertised only when the installed contract carries RFC 0199. Every
  // provider sends PKCE S256 (so no `pkce` member is needed); none has a static issuer — the seam
  // points them at an authorization-server double, and an issuer-less one gets its own redirect URI.
  // `credentialInterrupt` needs an https connectUrl, so it appears only with an https public base.
  if (oauthSupported(host)) {
    doc['oauth'] = record('witnessable-gated', {
      grants: ['authorization_code', 'refresh_token'],
      providers: CATALOG.map((p) => ({ id: p.id, scopesSupported: [...p.scopesSupported], pkce: 'S256' })),
      ...(credentialInterruptAdvertised(host) ? { credentialInterrupt: true } : {}),
    });
  }
  // RFC 0072 §A / 0074 (agents.ts): the manifest-agent inventory, tenant-scoped, with the host's bundled
  // agent pack; shipped with RFC 0202's per-agent cards, so advertised on the same contract gate.
  // RFC 0224 (audit.ts): the chained, checkpointed audit log and GET /audit/verify, when the installed contract defines the family.
  // conformance.md §Production profile: claimed only when the operator sets a cap (OPENWOP_INFLIGHT_CAP),
  // and then only the `backpressure` facet. `retention` and `debugBundle` are not claimed.
  if (host.config.inflightCap !== null) {
    doc['production'] = record('witnessable-gated', { backpressure: { inflightCap: host.config.inflightCap, retryAfterSeconds: host.config.backpressureRetryAfterSeconds } });
  }
  if (host.audit !== null) doc['auditLogIntegrity'] = record('witnessable-gated', host.audit.facets());
  if (agentCardsAdvertised(host)) doc['agents'] = record('witnessable-gated', { manifestRuntime: { installScope: 'tenant', handoffValidation: false } });
  if (c.seamsProfile) {
    // RFC 0168 §C.1 reconciliation (suite lib/seams.ts): the seams profile is
    // advertised under the `conformance` METADATA key. NOTE: the generated
    // capabilities.schema.json still closes `conformance` without
    // `seamsProfile` — see README "Known corpus defects".
    doc['conformance'] = { seamsProfile: SEAMS_PROFILE_ID };
  }
  return doc;
}

/** The v1 document through the overlap: protocolVersion + the three v1 REQUIRED keys, plus protocolVersions[] and preferredVersion (RFC 0165 §A, RFC 0179). */
export function v1Document(host: Host): Record<string, unknown> {
  const c = host.config;
  return {
    protocolVersion: V1_VERSION,
    protocolVersions: [...SERVED_VERSIONS],
    preferredVersion: c.preferredVersion,
    ...(c.minClientVersion !== null ? { minClientVersion: c.minClientVersion } : {}),
    implementation: { name: HOST_NAME, version: HOST_VERSION, vendor: HOST_VENDOR },
    engineVersion: ENGINE_VERSION,
    eventLogSchemaVersion: EVENT_LOG_SCHEMA_VERSION,
    // Present on the v1 root too: a certification bundle is v3 regardless of
    // major, so a verifier resolving signature.keyId may only have this
    // document to resolve it against (RFC 0168 §E.2, v1.x additive half).
    signingKeys: signingKeys(),
    supportedEnvelopes: [],
    schemaVersions: {},
    limits: { clarificationRounds: 0, schemaRounds: 0, envelopesPerTurn: 0, maxNodeExecutions: 1000, maxRunDurationMs: 600_000 },
    fixtures: advertisedFixtures(host, 1),
    // v1 readers: the surfaces this host serves under /v1/ keys through the overlap.
    interrupt: { supported: true, tokenAlgs: ['hs256'] },
    replay: { supported: true, fork: true, modes: ['replay', 'branch'] },
    webhooks: { supported: true, durable: true, signatureAlgorithms: signatureAlgorithms(host), retryPolicy: { maxAttempts: c.webhookMaxAttempts, backoff: 'exponential' }, ...(secretRotation(host) ? { secretRotation: secretRotation(host) } : {}) },
    idempotency: { supported: true, crossRegion: 'single-region' },
  };
}

/**
 * `If-None-Match` as RFC 9110 §13.1.2 defines it (runs.md §Caching and
 * encoding, RFC 0235): `*`, or a list of entity tags any of which matches
 * `etag` under weak comparison — the `W/` prefix is ignored on either side.
 * The caller evaluates it only where it would otherwise answer 2xx.
 */
export function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const opaque = (t: string): string => t.trim().replace(/^W\//, '');
  return header.split(',').some((t) => t.trim() === '*' || opaque(t) === opaque(etag));
}

export function etagOf(body: string): string {
  return `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
}
