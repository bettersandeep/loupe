#!/usr/bin/env node
// Verifies a PROOFLOCK certificate offline, outside Jira, with zero dependencies.
// Checks: Ed25519 signature, audit chain from the signed head, and (with a proof file) its SHA-256 and the proof fingerprint.
// Usage: node scripts/verify-certificate.mjs <certificate.json> [proof-file]
import crypto from 'node:crypto';
import fs from 'node:fs';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Same as canonicalJson in src/proofHelpers.js: sorted object keys, no whitespace.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const [certificatePath, proofPath] = process.argv.slice(2);
if (!certificatePath) {
  console.error('Usage: node scripts/verify-certificate.mjs <certificate.json> [proof-file]');
  process.exit(2);
}
const { payload, signature, auditTrail = [] } = JSON.parse(fs.readFileSync(certificatePath, 'utf8'));
const checks = [];

const signed = Buffer.from(canonicalJson(payload), 'utf8');
checks.push(['Ed25519 signature', crypto.verify(null, signed, signature.publicKeyPem, Buffer.from(signature.value, 'base64'))]);

let chainOk = auditTrail.length > 0 && auditTrail[0].entryHash === payload.auditChainHead;
for (let i = 0; chainOk && i < auditTrail.length; i += 1) {
  const entry = auditTrail[i];
  const older = auditTrail[i + 1];
  const expected = sha256(`${entry.prevHash}|${entry.at}|${entry.action}|${entry.actor}|${entry.detail}`);
  chainOk = entry.entryHash === expected && (!older || entry.prevHash === older.entryHash);
}
checks.push([`Audit chain (${auditTrail.length} entries from the signed head)`, chainOk]);
const headHash = payload.fingerprintInputs.auditHeadHash;
checks.push(['Approval bound to an entry in the chain', headHash === 'GENESIS' || auditTrail.some((e) => e.entryHash === headHash)]);

if (proofPath) {
  const fileSha256 = sha256(fs.readFileSync(proofPath));
  checks.push(['Proof file SHA-256', fileSha256 === payload.activeAttachmentSha256]);
  const fingerprint = sha256(canonicalJson({ version: 1, activeAttachmentSha256: fileSha256, ...payload.fingerprintInputs }));
  checks.push(['Proof fingerprint', fingerprint === payload.proofFingerprint]);
}

for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
console.log(`Signer public key SHA-256: ${sha256(signature.publicKeyPem)} (compare with other certificates from the same site)`);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
