// JSON-RPC 2.0 dispatcher for the prooflock-mcp tools, mirroring src/rovo.js against the in-memory playground store.
// Every tools/call with a valid issueKey appends an MCP_TOOL_INVOKED entry to the SHA-256 audit chain,
// including refused calls, exactly like safeAction() + appendToolInvocationAudit() on the backend.
import { appendHashedAuditEntry } from './browserAuditChain';
import type { BrandAuditResult, PlaygroundRecord } from './forgeBridgeShim';

export interface McpStore {
  loadRecord(issueKey: string): Promise<PlaygroundRecord | null>;
  saveRecord(issueKey: string, record: PlaygroundRecord): Promise<PlaygroundRecord>;
  runBrandAudit(issueKey: string): Promise<BrandAuditResult>;
  assertSeparationOfDuties(record: PlaygroundRecord, approverAccountId: string): void;
  callerAccountId: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } };

type ToolPayload = Record<string, unknown> & { ok: boolean };

const ISSUE_KEY_RX = /^[A-Z][A-Z0-9_]*-\d+$/;
const ROVO_ACTOR = 'ProofLock Rovo Auditor';
const MISSING_KEY: ToolPayload = {
  ok: false,
  error: 'Missing or invalid issueKey. Provide a Jira issue key such as MKT-1.'
};

function issueKeySchema(verb: string) {
  return {
    type: 'object',
    properties: {
      issueKey: {
        type: 'string',
        title: 'Jira Issue Key',
        description: `The Jira issue key (e.g. MKT-12) to ${verb}.`
      }
    },
    required: ['issueKey']
  };
}

/** Tool definitions copied from the `action` modules in manifest.yml. */
export const MCP_TOOLS = [
  {
    name: 'check-freeze-zones',
    title: 'Check Legal Freeze-Magnets',
    description: 'Checks if a Jira issue passes all pixel-locked Legal Freeze-Magnets and blocker pins.',
    inputSchema: issueKeySchema('verify')
  },
  {
    name: 'audit-brand-guidelines',
    title: 'Audit Brand Guidelines',
    description: 'Audits creative proof copy against Confluence Brand Guidelines and pins violations.',
    inputSchema: issueKeySchema('audit')
  },
  {
    name: 'approve-proof-cert',
    title: 'Approve Proof Gate',
    description: 'Verifies zero violations or blocker pins and unlocks the Jira publish gate.',
    inputSchema: issueKeySchema('approve')
  }
];

function extractIssueKey(args: Record<string, unknown> | undefined): string | null {
  const key = String(args?.issueKey ?? '').trim().toUpperCase();
  return ISSUE_KEY_RX.test(key) ? key : null;
}

async function checkFreezeZones(issueKey: string, store: McpStore): Promise<ToolPayload> {
  const record = await store.loadRecord(issueKey);
  if (!record) throw new Error(`Issue ${issueKey} does not exist in the playground.`);
  const isPending = Boolean(record.pendingVerification);
  const activeId = record.activeAttachmentId ? String(record.activeAttachmentId) : null;
  const zones = [];
  for (const z of record.freezeZones || []) {
    const zoneEvalId = z.evaluatedAttachmentId ? String(z.evaluatedAttachmentId) : null;
    const zonePending = isPending && (!activeId || zoneEvalId !== activeId);
    zones.push({
      id: z.id,
      label: z.label,
      violated: Boolean(z.violated),
      driftPct: Number(z.driftPct || 0),
      tolerancePct: Number(z.tolerancePct ?? 1.5),
      status: z.violated ? 'VIOLATED' : zonePending ? 'PENDING_VERIFICATION' : 'VERIFIED'
    });
  }
  const openBlockerPins = [];
  for (const p of record.pins || []) {
    if (p.resolved || p.severity !== 'blocker') continue;
    openBlockerPins.push({ id: p.id, title: p.title || 'Compliance Blocker', text: p.text, author: p.author });
  }
  return {
    ok: true,
    issueKey,
    publishAllowed: record.gate.allowed,
    summary: record.gate.summary,
    freezeZoneCount: zones.length,
    violatedFreezeZones: zones.filter((z) => z.violated),
    freezeZones: zones,
    openBlockerPins,
    approvedAt: record.approvedAt
  };
}

async function auditBrandGuidelines(issueKey: string, store: McpStore): Promise<ToolPayload> {
  const result = await store.runBrandAudit(issueKey);
  return { ok: true, ...result };
}

async function approveProofCertificate(issueKey: string, store: McpStore): Promise<ToolPayload> {
  const record = await store.loadRecord(issueKey);
  if (!record) throw new Error(`Issue ${issueKey} does not exist in the playground.`);
  if (!record.activeAttachmentId && (record.freezeZones || []).length === 0) {
    return {
      ok: false,
      issueKey,
      publishAllowed: false,
      error: `No proof found on ${issueKey} yet. Open PROOFLOCK on the issue to upload a proof or seed the demo first.`
    };
  }
  if (!record.gate.allowed) {
    return { ok: false, issueKey, publishAllowed: false, error: `Cannot approve ${issueKey}. ${record.gate.summary}` };
  }
  try {
    store.assertSeparationOfDuties(record, store.callerAccountId);
  } catch (err) {
    return { ok: false, issueKey, publishAllowed: false, error: err instanceof Error ? err.message : String(err) };
  }

  record.approvedAt = new Date().toISOString();
  record.approvedBy = ROVO_ACTOR;
  record.auditLog = await appendHashedAuditEntry(record.auditLog, {
    at: record.approvedAt,
    actor: ROVO_ACTOR,
    action: 'APPROVED_CERTIFICATE',
    detail: `Verified ${record.freezeZones.length} Freeze-Magnet(s) and 0 blocker pins. Publish gate unlocked.`
  });
  const saved = await store.saveRecord(issueKey, record);
  return {
    ok: true,
    issueKey,
    publishAllowed: true,
    approvedAt: saved.approvedAt,
    summary: `Approved! ${saved.gate.summary}`
  };
}

const TOOL_HANDLERS: Record<string, (issueKey: string, store: McpStore) => Promise<ToolPayload>> = {
  'check-freeze-zones': checkFreezeZones,
  'audit-brand-guidelines': auditBrandGuidelines,
  'approve-proof-cert': approveProofCertificate
};

async function callTool(name: string, args: Record<string, unknown> | undefined, store: McpStore): Promise<ToolPayload> {
  const issueKey = extractIssueKey(args);
  if (!issueKey) return MISSING_KEY;
  let result: ToolPayload;
  try {
    result = await TOOL_HANDLERS[name](issueKey, store);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result = { ok: false, issueKey, error: `Could not complete ${name} for ${issueKey}: ${message}` };
  }

  // Issues without a proof record are skipped, like appendToolInvocationAudit on the backend.
  const record = await store.loadRecord(issueKey);
  if (record) {
    record.auditLog = await appendHashedAuditEntry(record.auditLog, {
      actor: `${ROVO_ACTOR} (on behalf of ${store.callerAccountId})`,
      action: 'MCP_TOOL_INVOKED',
      detail: `source=playground-mcp tool=${name} outcome=${result.ok ? 'ok' : 'refused'}`
    });
    await store.saveRecord(issueKey, record);
  }
  return result;
}

export async function handleMcpJsonRpc(request: JsonRpcRequest, store: McpStore): Promise<JsonRpcResponse> {
  const id = request?.id ?? null;
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC 2.0 object with a method.' } };
  }

  if (request.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (request.method === 'tools/call') {
    const name = request.params?.name;
    // Object.hasOwn so names like "constructor" or "__proto__" never resolve to inherited properties.
    if (typeof name !== 'string' || !Object.hasOwn(TOOL_HANDLERS, name)) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name)}` } };
    }
    const payload = await callTool(name, request.params?.arguments, store);
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: !payload.ok
      }
    };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${request.method}` } };
}
