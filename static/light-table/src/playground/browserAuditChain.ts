// Web Crypto mirror of hashAuditEntry, appendHashedAuditEntry and verifyAuditChain in src/proofHelpers.js.
// The canonical payload string must stay byte-identical to the backend, or chains stop verifying across both.
// The log is newest-first: index 0 is the newest entry and links to index 1 through prevHash.

export interface ChainEntry {
  at?: string;
  actor: string;
  action: string;
  detail: string;
  prevHash?: string;
  entryHash?: string;
}

export interface ChainVerdict {
  valid: boolean;
  count: number;
  brokenIndex: number | null;
}

export interface DetailedChainVerdict extends ChainVerdict {
  expectedHash: string | null;
  actualHash: string | null;
  brokenEntry: ChainEntry | null;
}

const MAX_AUDIT_ENTRIES = 50;

export async function hashAuditEntry(prevHash: string | null | undefined, entry: ChainEntry): Promise<string> {
  const prev = prevHash ?? 'GENESIS';
  const payload = `${prev}|${entry.at ?? ''}|${entry.action ?? ''}|${entry.actor ?? ''}|${entry.detail ?? ''}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function appendHashedAuditEntry(
  auditLog: ChainEntry[],
  input: { action?: string; actor?: string; detail?: string; at?: string }
): Promise<ChainEntry[]> {
  const newest = auditLog[0];
  const prevHash = newest && typeof newest.entryHash === 'string' && newest.entryHash.length > 0 ? newest.entryHash : 'GENESIS';
  const entry: ChainEntry = {
    at: input.at || new Date().toISOString(),
    actor: input.actor || 'System',
    action: input.action || 'UPDATE',
    detail: input.detail || '',
    prevHash
  };
  entry.entryHash = await hashAuditEntry(prevHash, entry);
  return [entry, ...auditLog].slice(0, MAX_AUDIT_ENTRIES);
}

/** Same rules as verifyAuditChain, plus the stored and recomputed hash at the first broken entry. */
export async function verifyAuditChainDetailed(auditLog: ChainEntry[]): Promise<DetailedChainVerdict> {
  const count = auditLog.length;
  const broken = (index: number, expectedHash: string | null): DetailedChainVerdict => ({
    valid: false,
    count,
    brokenIndex: index,
    expectedHash,
    actualHash: auditLog[index]?.entryHash ?? null,
    brokenEntry: auditLog[index] ?? null
  });

  for (let i = 0; i < count; i += 1) {
    const entry = auditLog[i];
    if (!entry || typeof entry !== 'object') return broken(i, null);
    const hasEntryHash = typeof entry.entryHash === 'string' && entry.entryHash.length > 0;
    const hasPrevHash = typeof entry.prevHash === 'string' && entry.prevHash.length > 0;
    if (!hasEntryHash && !hasPrevHash) continue;
    if (!hasEntryHash || !hasPrevHash) return broken(i, null);

    const expectedHash = await hashAuditEntry(entry.prevHash, entry);
    if (entry.entryHash !== expectedHash) return broken(i, expectedHash);

    if (i + 1 < count) {
      const older = auditLog[i + 1];
      const olderHasHash = older && typeof older.entryHash === 'string' && older.entryHash.length > 0;
      if (olderHasHash && entry.prevHash !== older.entryHash) return broken(i, expectedHash);
      if (!olderHasHash && entry.prevHash !== 'GENESIS') return broken(i, expectedHash);
    }
  }
  return { valid: true, count, brokenIndex: null, expectedHash: null, actualHash: null, brokenEntry: null };
}

export async function verifyAuditChain(auditLog: ChainEntry[]): Promise<ChainVerdict> {
  const detailed = await verifyAuditChainDetailed(auditLog);
  return { valid: detailed.valid, count: detailed.count, brokenIndex: detailed.brokenIndex };
}
