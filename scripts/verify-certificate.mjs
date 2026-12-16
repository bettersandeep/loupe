#!/usr/bin/env node
// Verifies a PROOFLOCK certificate offline, outside Jira, with zero dependencies.
// Checks: certificate format, Ed25519 algorithm/key type/signature, optional signer key pinning,
// cleared Lock Boxes and open blocker pins, hash-chained audit trail count and integrity,
// and (with a proof file) the proof SHA-256 and two-phase proof fingerprint.
// Usage: node scripts/verify-certificate.mjs [--public-key <pem-file>] [--public-key-sha256 <hex>] <certificate.json> [proof-file]
import crypto from 'node:crypto';
import fs from 'node:fs';

const USAGE =
  'Usage: node scripts/verify-certificate.mjs [--public-key <pem-file>] [--public-key-sha256 <hex>] <certificate.json> [proof-file]';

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

// Parse optional pinning flags and positional arguments in any order.
function parseArgs(argv) {
  let pinnedKeyPath = null;
  let pinnedKeySha256 = null;
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--public-key') {
      if (i + 1 >= argv.length) return { error: 'Missing value for --public-key.' };
      pinnedKeyPath = argv[++i];
    } else if (arg.startsWith('--public-key=')) {
      pinnedKeyPath = arg.slice('--public-key='.length);
      if (!pinnedKeyPath) return { error: 'Missing value for --public-key.' };
    } else if (arg === '--public-key-sha256') {
      if (i + 1 >= argv.length) return { error: 'Missing value for --public-key-sha256.' };
      pinnedKeySha256 = argv[++i];
    } else if (arg.startsWith('--public-key-sha256=')) {
      pinnedKeySha256 = arg.slice('--public-key-sha256='.length);
      if (!pinnedKeySha256) return { error: 'Missing value for --public-key-sha256.' };
    } else if (arg.startsWith('--')) {
      return { error: `Unknown option: ${arg}` };
    } else {
      positional.push(arg);
    }
  }

  if (positional.length < 1 || positional.length > 2) {
    return { error: USAGE };
  }
  return {
    certificatePath: positional[0],
    proofPath: positional[1] || null,
    pinnedKeyPath,
    pinnedKeySha256
  };
}

const parsedArgs = parseArgs(process.argv.slice(2));
if (parsedArgs.error) {
  console.error(parsedArgs.error);
  if (parsedArgs.error !== USAGE) console.error(USAGE);
  process.exit(2);
}

const { certificatePath, proofPath, pinnedKeyPath, pinnedKeySha256 } = parsedArgs;

let cert;
try {
  cert = JSON.parse(fs.readFileSync(certificatePath, 'utf8'));
} catch (err) {
  console.log('FAIL  Certificate JSON');
  console.error(`Could not read or parse certificate file: ${err?.message || err}`);
  process.exit(1);
}

const payload = cert && typeof cert === 'object' && !Array.isArray(cert) ? cert.payload : null;
const signature = cert && typeof cert === 'object' && !Array.isArray(cert) ? cert.signature : null;
const auditTrail = Array.isArray(cert?.auditTrail) ? cert.auditTrail : [];
const checks = [];

// 1. Certificate format check.
const formatOk = Boolean(payload && typeof payload === 'object' && payload.format === 'prooflock-certificate/v1');
checks.push(['Certificate format (prooflock-certificate/v1)', formatOk]);

// 2. Ed25519 algorithm, key type, and cryptographic signature verification (never crash on malformed keys).
const pubPem = typeof signature?.publicKeyPem === 'string' ? signature.publicKeyPem : '';
const algoOk = signature?.algorithm === 'Ed25519';
let certKeyObj = null;
let keyTypeOk = false;
let sigOk = false;

try {
  if (pubPem) {
    certKeyObj = crypto.createPublicKey(pubPem);
    keyTypeOk = certKeyObj.asymmetricKeyType === 'ed25519';
  }
  if (
    algoOk &&
    keyTypeOk &&
    payload &&
    typeof payload === 'object' &&
    typeof signature?.value === 'string' &&
    signature.value.length > 0
  ) {
    const signed = Buffer.from(canonicalJson(payload), 'utf8');
    sigOk = crypto.verify(null, signed, certKeyObj, Buffer.from(signature.value, 'base64'));
  }
} catch {
  certKeyObj = null;
  keyTypeOk = false;
  sigOk = false;
}

checks.push(['Ed25519 signature algorithm & key type', algoOk && keyTypeOk]);
checks.push(['Ed25519 signature', sigOk]);

// 3. Optional signer public key pinning (--public-key and/or --public-key-sha256).
const pubPemSha256 = pubPem ? sha256(pubPem) : null;
let pubDerSha256 = null;
if (certKeyObj) {
  try {
    pubDerSha256 = sha256(certKeyObj.export({ type: 'spki', format: 'der' }));
  } catch {
    pubDerSha256 = null;
  }
}

if (pinnedKeyPath !== null) {
  let pinnedPemOk = false;
  try {
    const pinnedPem = fs.readFileSync(pinnedKeyPath, 'utf8');
    const pinnedKeyObj = crypto.createPublicKey(pinnedPem);
    pinnedPemOk =
      Boolean(certKeyObj) &&
      certKeyObj.asymmetricKeyType === 'ed25519' &&
      pinnedKeyObj.asymmetricKeyType === 'ed25519' &&
      certKeyObj
        .export({ type: 'spki', format: 'der' })
        .equals(pinnedKeyObj.export({ type: 'spki', format: 'der' }));
  } catch {
    pinnedPemOk = false;
  }
  checks.push(['Pinned public key matches signer', pinnedPemOk]);
}

if (pinnedKeySha256 !== null) {
  const expectedHex = pinnedKeySha256.trim().toLowerCase();
  const validHex = /^[a-f0-9]{64}$/.test(expectedHex);
  const pinnedHashOk =
    validHex &&
    Boolean(pubPemSha256) &&
    (pubPemSha256 === expectedHex || (Boolean(pubDerSha256) && pubDerSha256 === expectedHex));
  checks.push(['Pinned public key SHA-256 matches signer', pinnedHashOk]);
}

// 4. Approval state invariants inside the signed payload.
const lockBoxesOk =
  Array.isArray(payload?.lockBoxResults) &&
  payload.lockBoxResults.every((z) => z && typeof z === 'object' && !z.violated);
checks.push(['Lock Boxes all cleared (0 violations)', lockBoxesOk]);

const blockersOk =
  Array.isArray(payload?.fingerprintInputs?.openBlockerPinIds) &&
  payload.fingerprintInputs.openBlockerPinIds.length === 0;
checks.push(['Open blocker pins (0 open)', blockersOk]);

// 5. Non-empty hash-chained audit trail matching payload.auditChainCount and payload.auditChainHead.
const expectedChainCount = payload?.auditChainCount;
const countOk =
  auditTrail.length > 0 &&
  typeof expectedChainCount === 'number' &&
  Number.isInteger(expectedChainCount) &&
  auditTrail.length === expectedChainCount;
let chainOk =
  countOk &&
  typeof payload?.auditChainHead === 'string' &&
  payload.auditChainHead.length > 0 &&
  auditTrail[0]?.entryHash === payload.auditChainHead;

for (let i = 0; chainOk && i < auditTrail.length; i += 1) {
  const entry = auditTrail[i];
  const older = auditTrail[i + 1];
  if (!entry || typeof entry !== 'object') {
    chainOk = false;
    break;
  }
  const expected = sha256(`${entry.prevHash}|${entry.at}|${entry.action}|${entry.actor}|${entry.detail}`);
  chainOk = entry.entryHash === expected && (!older || entry.prevHash === older.entryHash);
}
checks.push([`Audit chain (${auditTrail.length} entries from the signed head)`, chainOk]);

const headHash = payload?.fingerprintInputs?.auditHeadHash;
const boundOk =
  typeof headHash === 'string' &&
  headHash.length > 0 &&
  (headHash === 'GENESIS' || auditTrail.some((e) => e?.entryHash === headHash));
checks.push(['Approval bound to an entry in the chain', boundOk]);

// 6. Optional proof file byte hash and two-phase proof fingerprint verification.
if (proofPath) {
  let fileSha256 = null;
  try {
    fileSha256 = sha256(fs.readFileSync(proofPath));
  } catch {
    fileSha256 = null;
  }
  checks.push([
    'Proof file SHA-256',
    Boolean(fileSha256 && payload?.activeAttachmentSha256 && fileSha256 === payload.activeAttachmentSha256)
  ]);
  const fpOk =
    Boolean(fileSha256 && payload?.fingerprintInputs && typeof payload.fingerprintInputs === 'object') &&
    sha256(canonicalJson({ version: 1, activeAttachmentSha256: fileSha256, ...payload.fingerprintInputs })) ===
      payload?.proofFingerprint;
  checks.push(['Proof fingerprint', fpOk]);
}

for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
}

if (pinnedKeyPath === null && pinnedKeySha256 === null) {
  console.log(
    'WARNING: Signer public key is not pinned. Pass --public-key <pem-file> or --public-key-sha256 <hex> to pin your Jira site key.'
  );
}

console.log(
  `Signer public key SHA-256: ${pubPemSha256 || '(missing)'} (compare with other certificates from the same site)`
);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
