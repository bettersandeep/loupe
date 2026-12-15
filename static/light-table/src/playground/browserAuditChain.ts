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

/**
 * At a content break, expectedHash is the recomputed entryHash and actualHash is the stored entryHash.
 * At a link break, expectedHash is the older entry's entryHash (or GENESIS) and actualHash is the stored prevHash.
 */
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

/**
 * Same rules as verifyAuditChain, plus the expected and actual hash at the first broken entry.
 * Unhashed legacy entries are allowed only as the oldest tail of the log. An unhashed entry that is
 * newer than a hashed entry means someone stripped the hashes, so the chain is broken there.
 */
export async function verifyAuditChainDetailed(auditLog: ChainEntry[]): Promise<DetailedChainVerdict> {
  const count = auditLog.length;
  const broken = (index: number, expectedHash: string | null, actualHash: string | null): DetailedChainVerdict => ({
    valid: false,
    count,
    brokenIndex: index,
    expectedHash,
    actualHash,
    brokenEntry: auditLog[index] ?? null
  });

  // Index of the newest unhashed entry seen so far. Every entry older than it must also be unhashed.
  let firstUnhashedIndex: number | null = null;

  for (let i = 0; i < count; i += 1) {
    const entry = auditLog[i];
    if (!entry || typeof entry !== 'object') return broken(i, null, null);
    const hasEntryHash = typeof entry.entryHash === 'string' && entry.entryHash.length > 0;
    const hasPrevHash = typeof entry.prevHash === 'string' && entry.prevHash.length > 0;
    if (!hasEntryHash && !hasPrevHash) {
      if (firstUnhashedIndex === null) firstUnhashedIndex = i;
      continue;
    }
    if (firstUnhashedIndex !== null) {
      // A hashed entry is older than an unhashed one: the unhashed entry is the forged link.
      return broken(firstUnhashedIndex, null, null);
    }
    if (!hasEntryHash || !hasPrevHash) return broken(i, null, entry.entryHash ?? null);

    const recomputedHash = await hashAuditEntry(entry.prevHash, entry);
    if (entry.entryHash !== recomputedHash) return broken(i, recomputedHash, entry.entryHash ?? null);

    if (i + 1 < count) {
      const older = auditLog[i + 1];
      const olderHasHash = older && typeof older.entryHash === 'string' && older.entryHash.length > 0;
      const expectedPrevHash = olderHasHash ? (older.entryHash as string) : 'GENESIS';
      if (entry.prevHash !== expectedPrevHash) return broken(i, expectedPrevHash, entry.prevHash ?? null);
    }
  }
  return { valid: true, count, brokenIndex: null, expectedHash: null, actualHash: null, brokenEntry: null };
}

export async function verifyAuditChain(auditLog: ChainEntry[]): Promise<ChainVerdict> {
  const detailed = await verifyAuditChainDetailed(auditLog);
  return { valid: detailed.valid, count: detailed.count, brokenIndex: detailed.brokenIndex };
}
