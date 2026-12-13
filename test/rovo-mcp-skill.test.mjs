import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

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

// Stub ./storage so src/rovo.js can be imported directly in Node without Forge runtime globals.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './storage' && context.parentURL?.endsWith('/src/rovo.js')) {
      return {
        url:
          'data:text/javascript,' +
          'export async function loadProofRecord() { return { freezeZones: [], pins: [], gate: { allowed: false, summary: "" } }; } ' +
          'export async function saveProofRecord() {} ' +
          'export async function runDeterministicBrandAudit() { return { findings: [] }; }',
        shortCircuit: true
      };
    }
    return nextResolve(specifier, context);
  }
});

function readManifest() {
  return fs.readFileSync(MANIFEST_PATH, 'utf8');
}

// Extract an indented YAML block starting at a specific heading line (e.g. "  rovo:mcp:").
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
  const manifest = readManifest();

  const agentBlock = getYamlBlock(manifest, '  rovo:agent:');
  assert.match(agentBlock, /key:\s*prooflock-auditor/);
  assert.deepEqual(extractListUnderKey(agentBlock, 'actions'), EXPECTED_TOOLS);

  const mcpBlock = getYamlBlock(manifest, '  rovo:mcp:');
  assert.match(mcpBlock, /key:\s*prooflock-mcp/);
  const mcpNameMatch = mcpBlock.match(/name:\s*(.+)/);
  assert.ok(mcpNameMatch, 'rovo:mcp must declare a name');
  const mcpName = mcpNameMatch[1].trim();
  assert.ok(mcpName.length >= 1 && mcpName.length <= 30, `rovo:mcp name must be 1..30 chars, got ${mcpName.length}`);
  assert.deepEqual(extractListUnderKey(mcpBlock, 'tools'), EXPECTED_TOOLS);

  const skillBlock = getYamlBlock(manifest, '  rovo:skill:');
  assert.match(skillBlock, /key:\s*prooflock-audit-skill/);
  assert.match(skillBlock, /dir:\s*skills\/proof-compliance-audit/);
  assert.deepEqual(extractListUnderKey(skillBlock, 'tools'), EXPECTED_TOOLS);

  const appRovoBlock = getYamlBlock(manifest, '  rovo:');
  const tagMatch = appRovoBlock.match(/tag:\s*(\S+)/);
  assert.ok(tagMatch, 'app.rovo.tag must be defined');
  assert.ok(tagMatch[1].length <= 8, `app.rovo.tag must be <= 8 chars, got ${tagMatch[1].length}`);

  const keywords = extractListUnderKey(appRovoBlock, 'keywords');
  assert.ok(keywords.length > 0, 'app.rovo.keywords must be non-empty');
  const keywordsTotalChars = keywords.join('').length;
  assert.ok(
    keywordsTotalChars <= 50,
    `app.rovo.keywords total length must be <= 50 chars, got ${keywordsTotalChars}`
  );

  // Extract single-line or folded multi-line description under app.rovo
  const descMatch = appRovoBlock.match(/description:\s*([\s\S]+)$/);
  assert.ok(descMatch, 'app.rovo.description must be defined');
  const description = descMatch[1].replace(/\s+/g, ' ').trim();
  assert.ok(
    description.length > 0 && description.length <= 100,
    `app.rovo.description must be 1..100 chars, got ${description.length}`
  );
});

test('every tool in rovo:mcp and rovo:skill.dependencies.tools exists under modules.action', () => {
  const manifest = readManifest();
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

test('src/rovo.js exports all 3 handlers and handles missing issueKey gracefully', async () => {
  const rovo = await import('../src/rovo.js');
  const handlerNames = [
    'checkFreezeZones',
    'auditBrandGuidelines',
    'approveProofCertificate'
  ];

  for (const name of handlerNames) {
    assert.equal(typeof rovo[name], 'function', `src/rovo.js must export function ${name}`);

    for (const badPayload of [undefined, null, {}, { issueKey: '' }, { issueKey: 'not-a-key' }]) {
      const result = await rovo[name](badPayload);
      assert.equal(result.ok, false, `${name} must return ok: false for invalid payload`);
      assert.equal(typeof result.error, 'string', `${name} must return an error message`);
      assert.match(result.error, /issueKey/i);
    }
  }
});
