import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const MANIFEST_PATH = path.join(ROOT, 'manifest.yml');
const SKILL_PATH = path.join(ROOT, 'skills', 'proof-compliance-audit', 'SKILL.md');
const EXPECTED_TOOLS = [
  'check-freeze-zones',
  'audit-brand-guidelines',
  'approve-proof-cert'
];

async function importRovoWithMocks(t) {
  const esbuild = createRequire(path.join(ROOT, 'static/light-table/package.json'))('esbuild');
  const mocks = {
    '@forge/api': `
      const client = () => ({
        requestJira: (...a) => globalThis.__rovoMock.requestJira(...a),
        requestConfluence: (...a) => globalThis.__rovoMock.requestConfluence(...a)
      });
      export const route = (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (i < vals.length ? vals[i] : ''), '');
      export default { asApp: client, asUser: client };`,
    '@forge/kvs': `
      export const kvs = {
        get: async (k) => globalThis.__rovoMock.kvs.get(k),
        set: async (k, v) => { globalThis.__rovoMock.kvs.set(k, v); },
        delete: async (k) => { globalThis.__rovoMock.kvs.delete(k); },
        getSecret: async (k) => globalThis.__rovoMock.kvs.get('secret:' + k),
        setSecret: async (k, v) => { globalThis.__rovoMock.kvs.set('secret:' + k, v); },
        deleteSecret: async (k) => { globalThis.__rovoMock.kvs.delete('secret:' + k); }
      };`
  };
  const bundle = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/rovo.js')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'rovo-forge-mocks',
      setup(build) {
        build.onResolve({ filter: /^@forge\/(api|kvs)$/ }, (args) => ({ path: args.path, namespace: 'forge-mock' }));
        build.onLoad({ filter: /.*/, namespace: 'forge-mock' }, (args) => ({ contents: mocks[args.path], loader: 'js' }));
      }
    }]
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prooflock-rovo-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'rovo.mjs');
  fs.writeFileSync(file, bundle.outputFiles[0].text);
  return import(file);
}

const jsonRes = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body)
});

function getYamlBlock(yamlText, heading) {
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === heading);
  assert.notEqual(startIdx, -1, `Expected YAML block "${heading}" in manifest.yml`);
  const baseIndent = heading.match(/^(\s*)/)[1].length;
  const collected = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      collected.push(line);
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    collected.push(line);
  }
  return collected.join('\n');
}

function extractListUnderKey(blockText, keyName) {
  const lines = blockText.split(/\r?\n/);
  const keyRx = new RegExp(`^(\\s*)${keyName}:\\s*$`);
  const idx = lines.findIndex((line) => keyRx.test(line));
  assert.notEqual(idx, -1, `Expected list key "${keyName}:"`);
  const baseIndent = lines[idx].match(/^(\s*)/)[1].length;
  const items = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const m = line.match(/^\s*-\s+(.+?)\s*$/);
    if (m) items.push(m[1].replace(/^['"]|['"]$/g, ''));
  }
  return items;
}

function extractScalarOrFoldedField(blockText, keyName) {
  const lines = blockText.split(/\r?\n/);
  const keyRx = new RegExp(`^(\\s*)${keyName}:\\s*(.*)$`);
  const idx = lines.findIndex((line) => keyRx.test(line));
  assert.notEqual(idx, -1, `Expected key "${keyName}:"`);
  const match = lines[idx].match(keyRx);
  const baseIndent = match[1].length;
  const parts = [];
  if (match[2] && match[2] !== '>' && match[2] !== '|') {
    parts.push(match[2].trim());
  }
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    parts.push(line.trim());
  }
  return parts.join(' ').trim();
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, 'SKILL.md must start with valid YAML frontmatter delimited by ---');
  const rawFrontmatter = match[1];
  const body = match[2];
  const fields = {};
  for (const line of rawFrontmatter.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const sep = line.indexOf(':');
    assert.notEqual(sep, -1, `Invalid frontmatter line: ${line}`);
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim().replace(/^['"]|['"]$/g, '');
    fields[key] = val;
  }
  return { fields, body };
}

test('manifest.yml declares rovo:agent, rovo:mcp, rovo:skill, and valid app.rovo metadata', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');

  const agentBlock = getYamlBlock(manifest, '  rovo:agent:');
  assert.match(agentBlock, /key:\s*prooflock-auditor/);
  assert.deepEqual(extractListUnderKey(agentBlock, 'actions'), EXPECTED_TOOLS);
  assert.deepEqual(extractListUnderKey(agentBlock, 'skills'), ['prooflock-audit-skill']);

  const mcpBlock = getYamlBlock(manifest, '  rovo:mcp:');
  assert.match(mcpBlock, /key:\s*prooflock-mcp/);
  const mcpName = extractScalarOrFoldedField(mcpBlock, 'name');
  assert.ok(mcpName.length >= 1 && mcpName.length <= 30, `rovo:mcp name must be 1..30 chars, got ${mcpName.length}`);
  assert.deepEqual(extractListUnderKey(mcpBlock, 'tools'), EXPECTED_TOOLS);

  const skillBlock = getYamlBlock(manifest, '  rovo:skill:');
  assert.match(skillBlock, /key:\s*prooflock-audit-skill/);
  assert.match(skillBlock, /dir:\s*skills\/proof-compliance-audit/);
  assert.deepEqual(extractListUnderKey(skillBlock, 'tools'), EXPECTED_TOOLS);

  const appRovoBlock = getYamlBlock(manifest, '  rovo:');
  const tag = extractScalarOrFoldedField(appRovoBlock, 'tag');
  assert.ok(tag.length > 0 && tag.length <= 8, `app.rovo.tag must be 1..8 chars, got ${tag.length}`);

  const keywords = extractListUnderKey(appRovoBlock, 'keywords');
  assert.ok(keywords.length > 0, 'app.rovo.keywords must be non-empty');
  const keywordsTotalChars = keywords.join('').length;
  assert.ok(
    keywordsTotalChars <= 50,
    `app.rovo.keywords total length must be <= 50 chars, got ${keywordsTotalChars}`
  );

  const description = extractScalarOrFoldedField(appRovoBlock, 'description');
  assert.ok(
    description.length > 0 && description.length <= 100,
    `app.rovo.description must be 1..100 chars, got ${description.length}`
  );

  assert.equal(manifest.includes('read:chat:rovo'), false, 'unused read:chat:rovo scope should be removed');
});

test('every tool in rovo:mcp and rovo:skill.dependencies.tools exists under modules.action', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const actionBlock = getYamlBlock(manifest, '  action:');
  const actionKeys = new Set(
    [...actionBlock.matchAll(/^\s*-\s+key:\s*([a-zA-Z0-9._-]+)\s*$/gm)].map((m) => m[1])
  );

  const mcpTools = extractListUnderKey(getYamlBlock(manifest, '  rovo:mcp:'), 'tools');
  const skillTools = extractListUnderKey(getYamlBlock(manifest, '  rovo:skill:'), 'tools');

  for (const tool of [...mcpTools, ...skillTools]) {
    assert.ok(
      actionKeys.has(tool),
      `Tool "${tool}" referenced by rovo:mcp or rovo:skill must exist under modules.action`
    );
  }
});

test('skills/proof-compliance-audit/SKILL.md exists with valid frontmatter and zero em/en dashes', () => {
  assert.ok(fs.existsSync(SKILL_PATH), 'skills/proof-compliance-audit/SKILL.md must exist');
  const content = fs.readFileSync(SKILL_PATH, 'utf8');

  assert.equal(content.includes('\u2014'), false, 'SKILL.md must not contain em-dashes (U+2014)');
  assert.equal(content.includes('\u2013'), false, 'SKILL.md must not contain en-dashes (U+2013)');

  const { fields, body } = parseFrontmatter(content);
  assert.equal(fields.name, 'proof-compliance-audit');
  assert.ok(fields.description && fields.description.length > 20, 'SKILL.md description must be non-empty');
  assert.match(fields.description, /Freeze-Magnet/i);
  assert.match(fields.description, /Brand Guidelines/i);
  assert.match(fields.description, /Publish Gate/i);

  const allowedTools = (fields['allowed-tools'] || '').split(/\s+/).filter(Boolean);
  assert.deepEqual(allowedTools, EXPECTED_TOOLS);

  for (const tool of EXPECTED_TOOLS) {
    assert.ok(body.includes(tool), `SKILL.md instructions must reference ${tool}`);
  }
});

test('src/rovo.js handles invalid issueKey, enforces Jira permissions, and covers happy + blocked paths for all 3 handlers', async (t) => {
  const rovo = await importRovoWithMocks(t);
  const kvsMap = new Map();
  let perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  globalThis.__rovoMock = {
    kvs: kvsMap,
    requestJira: async (url) => {
      if (String(url).startsWith('/rest/api/3/mypermissions')) {
        return jsonRes(200, {
          permissions: {
            BROWSE_PROJECTS: { havePermission: perms.BROWSE_PROJECTS },
            EDIT_ISSUES: { havePermission: perms.EDIT_ISSUES }
          }
        });
      }
      return jsonRes(204);
    },
    requestConfluence: async () => jsonRes(404)
  };
  t.after(() => { delete globalThis.__rovoMock; });

  for (const name of ['checkFreezeZones', 'auditBrandGuidelines', 'approveProofCertificate']) {
    assert.equal(typeof rovo[name], 'function', `src/rovo.js must export function ${name}`);
    for (const badPayload of [undefined, null, {}, { issueKey: '' }, { issueKey: 'not-a-key' }]) {
      const result = await rovo[name](badPayload);
      assert.equal(result.ok, false, `${name} must return ok: false for invalid payload`);
      assert.match(result.error, /issueKey/i);
    }
  }

  // Unauthorized user is blocked before touching KVS.
  perms = { BROWSE_PROJECTS: false, EDIT_ISSUES: false };
  const deniedCheck = await rovo.checkFreezeZones({ issueKey: 'MKT-10' });
  assert.equal(deniedCheck.ok, false);
  assert.match(deniedCheck.error, /BROWSE_PROJECTS/);
  const deniedAudit = await rovo.auditBrandGuidelines({ issueKey: 'MKT-10' });
  assert.equal(deniedAudit.ok, false);
  assert.match(deniedAudit.error, /EDIT_ISSUES/);
  const deniedApprove = await rovo.approveProofCertificate({ issueKey: 'MKT-10' });
  assert.equal(deniedApprove.ok, false);
  assert.match(deniedApprove.error, /EDIT_ISSUES/);

  // Blocked path: violated zone + banned copy prevents approval.
  perms = { BROWSE_PROJECTS: true, EDIT_ISSUES: true };
  kvsMap.set('proof:MKT-10', {
    issueKey: 'MKT-10',
    activeAttachmentId: 'att-2',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: true, driftPct: 4.5, tolerancePct: 1.5 }],
    pins: []
  });
  kvsMap.set('copy:MKT-10:att-2', {
    blocks: [{ text: 'Guaranteed 0% Forever!', xPct: 30, yPct: 45 }]
  });

  const checkBlocked = await rovo.checkFreezeZones({ issueKey: 'MKT-10' });
  assert.equal(checkBlocked.ok, true);
  assert.equal(checkBlocked.publishAllowed, false);
  assert.equal(checkBlocked.violatedFreezeZones.length, 1);

  const auditBlocked = await rovo.auditBrandGuidelines({ issueKey: 'MKT-10' });
  assert.equal(auditBlocked.ok, true);
  assert.equal(auditBlocked.findingCount, 1);
  assert.equal(auditBlocked.gate.allowed, false);

  const approveBlocked = await rovo.approveProofCertificate({ issueKey: 'MKT-10' });
  assert.equal(approveBlocked.ok, false);
  assert.equal(approveBlocked.publishAllowed, false);
  assert.match(approveBlocked.error, /Cannot approve MKT-10/);

  // Happy path: clean zones + compliant copy -> check, audit, approve all succeed.
  kvsMap.set('proof:MKT-11', {
    issueKey: 'MKT-11',
    activeAttachmentId: 'att-3',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
    pins: []
  });
  kvsMap.set('copy:MKT-11:att-3', {
    blocks: [{ text: '0% Introductory APR for 12 Months. Member FDIC. Variable APR applies.', xPct: 50, yPct: 90 }]
  });

  const checkOk = await rovo.checkFreezeZones({ issueKey: 'MKT-11' });
  assert.equal(checkOk.ok, true);
  assert.equal(checkOk.publishAllowed, true);
  assert.equal(checkOk.violatedFreezeZones.length, 0);

  const auditOk = await rovo.auditBrandGuidelines({ issueKey: 'MKT-11' });
  assert.equal(auditOk.ok, true);
  assert.equal(auditOk.findingCount, 0);
  assert.equal(auditOk.gate.allowed, true);

  const approveOk = await rovo.approveProofCertificate({ issueKey: 'MKT-11' });
  assert.equal(approveOk.ok, true);
  assert.equal(approveOk.publishAllowed, true);
  assert.ok(approveOk.approvedAt);
  assert.equal(kvsMap.get('proof:MKT-11').approvedBy, 'ProofLock Rovo Auditor');

  // Pending verification path: zones not yet evaluated against activeAttachmentId report PENDING_VERIFICATION.
  kvsMap.set('proof:MKT-12', {
    issueKey: 'MKT-12',
    activeAttachmentId: 'att-5',
    pendingVerification: true,
    freezeZones: [
      { id: 'fz-p1', label: 'Page 1 Footer', violated: false, driftPct: 0, tolerancePct: 1.5, evaluatedAttachmentId: 'att-5' },
      { id: 'fz-p2', label: 'Page 2 Footer', violated: false, driftPct: 0, tolerancePct: 1.5, evaluatedAttachmentId: 'att-4' },
      { id: 'fz-unseen', label: 'New Lock', violated: false, driftPct: 0, tolerancePct: 1.5 }
    ],
    pins: []
  });
  const checkPending = await rovo.checkFreezeZones({ issueKey: 'MKT-12' });
  assert.equal(checkPending.ok, true);
  assert.equal(checkPending.publishAllowed, false);
  assert.equal(checkPending.freezeZones[0].status, 'VERIFIED');
  assert.equal(checkPending.freezeZones[1].status, 'PENDING_VERIFICATION');
  assert.equal(checkPending.freezeZones[2].status, 'PENDING_VERIFICATION');

  // Separation of Duties in approveProofCertificate:
  kvsMap.set('proof:MKT-13', {
    issueKey: 'MKT-13',
    activeAttachmentId: 'att-6',
    uploadedByAccountId: 'acct-uploader',
    freezeZones: [{ id: 'fz-1', label: 'FDIC Disclaimer', violated: false, driftPct: 0, tolerancePct: 1.5 }],
    pins: []
  });

  // Default (strict: false) allows solo approval by uploader.
  const soloOk = await rovo.approveProofCertificate({
    issueKey: 'MKT-13',
    context: { accountId: 'acct-uploader' }
  });
  assert.equal(soloOk.ok, true);
  assert.equal(soloOk.publishAllowed, true);

  // Strict SoD blocks self-approval by uploader.
  kvsMap.set('sod_policy:MKT', { strict: true });
  const selfBlocked = await rovo.approveProofCertificate({
    issueKey: 'MKT-13',
    context: { accountId: 'acct-uploader' }
  });
  assert.equal(selfBlocked.ok, false);
  assert.equal(selfBlocked.publishAllowed, false);
  assert.match(selfBlocked.error, /Separation of duties/);

  // Strict SoD allows a different reviewer account.
  const secondUserOk = await rovo.approveProofCertificate({
    issueKey: 'MKT-13',
    context: { accountId: 'acct-reviewer-2' }
  });
  assert.equal(secondUserOk.ok, true);
  assert.equal(secondUserOk.publishAllowed, true);
});

test('manifest.yml declares Confluence macro (prooflock-proof-card) and function-backed jira:workflowValidator (publishGateFn)', () => {
  const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');

  const validatorBlock = getYamlBlock(manifest, '  jira:workflowValidator:');
  assert.match(validatorBlock, /key:\s*prooflock-publish-gate/);
  assert.match(validatorBlock, /function:\s*publishGateFn/);
  assert.equal(/\bexpression:/.test(validatorBlock), false, 'workflowValidator must use function, not expression');
  assert.deepEqual(extractListUnderKey(validatorBlock, 'projectTypes'), ['company-managed', 'team-managed']);

  const fnBlock = getYamlBlock(manifest, '  function:');
  assert.match(fnBlock, /key:\s*publishGateFn[\s\S]*handler:\s*index\.validatePublishGate/);

  const macroBlock = getYamlBlock(manifest, '  macro:');
  assert.match(macroBlock, /key:\s*prooflock-proof-card/);
  assert.match(macroBlock, /resource:\s*main/);
  assert.match(macroBlock, /function:\s*resolver/);
  assert.match(macroBlock, /title:\s*PROOFLOCK Proof Card/);

  // Keep webtrigger and 4 chat webhook hosts intact.
  const webtriggerBlock = getYamlBlock(manifest, '  webtrigger:');
  assert.match(webtriggerBlock, /key:\s*prooflock-ingest-hook/);
  assert.equal(manifest.includes('https://hooks.slack.com'), true);
  assert.equal(manifest.includes('https://*.webhook.office.com'), true);
  assert.equal(manifest.includes('https://*.logic.azure.com'), true);
  assert.equal(manifest.includes('https://chat.googleapis.com'), true);
  assert.equal(manifest.includes('@forge/llm'), false);
});
