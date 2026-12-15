// Browser mirror of the brand audit in src/storage.js (fetchConfluenceBrandGuidelines + auditAndPinBrandViolations)
// and the rules in src/proofHelpers.js (PARAPHRASED_CLAIM_RULES, findUndersizedDisclaimers).
// The Confluence page is the exact storage body that ensureConfluenceBrandGuide() in src/index.js creates.
import type { CopyBlock, ProofPin } from '../types';

export const BRAND_GUIDE_TITLE = 'NovaCard Brand & Regulatory Compliance Guidelines';
const BUILT_IN_RULES_SOURCE = 'Built-in Brand & Compliance Rules';
const SEMANTIC_RULES_SOURCE = 'Semantic Paraphrase Rules';
const ROVO_ACTOR = 'ProofLock Rovo Auditor';
const MIN_DISCLAIMER_FONT_PX = 11;
const DISCLAIMER_TEXT_RX = /disclaimer|terms|\bAPR\b|FDIC|subject\s+to\s+approval/i;

export const BRAND_GUIDE_STORAGE_HTML = [
  '<h2>NovaCard Brand &amp; Regulatory Compliance Guidelines</h2>',
  '<p>This page is the authoritative compliance source read by <strong>PROOFLOCK</strong> and <strong>ProofLock Rovo Auditor</strong>.</p>',
  '<h3>1. Mandatory FDIC &amp; APR Disclosures</h3>',
  '<p><strong>MANDATORY:</strong> Member FDIC, variable APR.</p>',
  '<p>Every promotional banner, card art, and paid acquisition asset must display the full <strong>Member FDIC</strong> and <strong>variable APR</strong> disclosure footer. Legal Freeze-Magnets enforce a strict 1.5% pixel-drift tolerance on all approved disclaimer zones.</p>',
  '<h3>2. Approved Q1 Commercial Pricing</h3>',
  '<p><strong>RETIRED_PRICE:</strong> $49/mo, $39/mo.</p>',
  '<p>The canonical NovaCard Pro pricing tier is <strong>$59/mo</strong>. Legacy promotional rates ($49/mo or $39/mo) are retired and must never appear in active campaign creatives.</p>',
  '<h3>3. Prohibited Marketing Claims</h3>',
  '<p><strong>BANNED:</strong> guaranteed, zero risk, 0% forever, risk-free, free forever.</p>',
  '<p>Use factual introductory copy such as <em>"0% Introductory APR for 12 Months"</em> instead of absolute claims.</p>'
].join('');

interface BrandRule {
  id: string;
  name: string;
  pattern?: string;
  requireTerms?: { term: string; pattern: string }[];
  severity: 'blocker';
  source: string;
  suggestion: string;
}

export interface BrandFinding {
  ruleId: string;
  ruleName: string;
  severity: 'blocker';
  source: string;
  matchedText: string;
  fullBlockText: string;
  suggestion: string;
  xPct: number;
  yPct: number;
}

export interface BrandGuide {
  source: string;
  pages: { id: string; title: string }[];
  excerpt: string;
  rules: BrandRule[];
}

const DEFAULT_BRAND_RULES: BrandRule[] = [
  {
    id: 'rule-no-guaranteed',
    name: 'No Unsubstantiated Guarantees',
    pattern: 'guaranteed|100%\\s+risk[- ]?free|risk[- ]?free|zero\\s+risk|forever\\s+free|free\\s+forever|0%\\s+forever',
    severity: 'blocker',
    source: BUILT_IN_RULES_SOURCE,
    suggestion: 'Replace absolute claims with factual, verifiable terms.'
  }
];

const PARAPHRASED_CLAIM_RULES = [
  {
    id: 'semantic-no-interest-forever',
    name: 'Paraphrased Permanent No-Interest Claim',
    pattern: /\bnever\s+(?:pay|be\s+charged)\s+(?:any\s+)?interest\b|\bno\s+interest,?\s+ever\b|\binterest[- ]free\s+(?:forever|for\s+life)\b|\b(?:zero|no)\s+interest\s+(?:forever|for\s+life|permanently)\b|(?<![\d.])0%\s*(?:apr|interest)?\s*(?:for\s+life|permanently|for\s+all\s+time)\b|\blifetime\s+0%/i,
    suggestion: 'State the real introductory period and the variable APR that applies after it.'
  },
  {
    id: 'semantic-no-risk',
    name: 'Paraphrased Risk-Free Claim',
    pattern: /\b(?:100\s*%|100\s+percent|one\s+hundred\s+percent)\s+(?:safe|secure|risk[- ]?free)\b|\bno\s+risk\s+(?:at\s+all|whatsoever)\b|\bwithout\s+any\s+risk\b|\bcan(?:no|')t\s+lose\b|\bnothing\s+to\s+lose\b|\bzero\s+(?:chance|possibility)\s+of\s+(?:loss|losing)\b/i,
    suggestion: 'Remove absolute safety claims and describe the risks and terms factually.'
  },
  {
    id: 'semantic-assured-approval',
    name: 'Paraphrased Guaranteed Approval Claim',
    pattern: /\b(?:everyone|anyone|all\s+applicants)\s+(?:is|are|gets?|will\s+be)\s+approved\b|\bapproval\s+(?:is\s+)?(?:assured|certain|promised)\b|\bno\s+credit\s+check\b|\bwe\s+promise\s+(?:you(?:'ll|\s+will)\s+)?(?:be\s+|get\s+)?approv/i,
    suggestion: 'Approval depends on a credit review. Use "Subject to credit approval."'
  },
  {
    id: 'semantic-free-forever',
    name: 'Paraphrased Free-Forever Claim',
    pattern: /\bnever\s+pay\s+(?:a|any)\s+(?:fee|dime|cent)\b|\bno\s+fees?,?\s+ever\b|\bfree\s+for\s+life\b|\bfree\s+money\b/i,
    suggestion: 'List the fees that apply and the period of any fee waiver.'
  }
];

function escapeTermPattern(term: string): string {
  return term
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s*\/\s*/g, '\\s*/\\s*')
    .replace(/\s+/g, '\\s+');
}

/** Parses the Confluence storage HTML into rules, exactly like fetchConfluenceBrandGuidelines. */
export function parseBrandGuide(html: string = BRAND_GUIDE_STORAGE_HTML, title: string = BRAND_GUIDE_TITLE): BrandGuide {
  const withLineBreaks = html
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(?:p|li|div|h[1-6]|tr|br)\b[^>]*>/gi, '\n');
  const plain = withLineBreaks
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '\n')
    .trim();

  const collectTerms = (regex: RegExp, target: string[], seen: Set<string>) => {
    for (const match of plain.matchAll(regex)) {
      for (const raw of match[1].split(',')) {
        const term = raw.trim().replace(/^["']+|["']+$/g, '').trim();
        const key = term.toLowerCase();
        if (term && !seen.has(key)) {
          seen.add(key);
          target.push(term);
        }
      }
    }
  };

  const source = `Confluence: "${title}"`;
  const rules: BrandRule[] = [...DEFAULT_BRAND_RULES];
  const defaultBannedRx = new RegExp(DEFAULT_BRAND_RULES[0].pattern as string, 'i');

  const bannedTerms: string[] = [];
  const seenBanned = new Set<string>();
  collectTerms(/BANNED\s*:\s*([^\n.;]+)/gi, bannedTerms, seenBanned);
  collectTerms(/^\s*[-*•]\s*\b(?:ban|avoid|do\s+not\s+use)\b\s*:?\s+([^\n.;]+)/gim, bannedTerms, seenBanned);
  const extraBannedTerms = bannedTerms.filter((t) => !defaultBannedRx.test(t));
  if (extraBannedTerms.length > 0) {
    rules.push({
      id: 'rule-confluence-banned',
      name: `Confluence Banned Terms (${title})`,
      pattern: extraBannedTerms.map(escapeTermPattern).join('|'),
      severity: 'blocker',
      source,
      suggestion: `Remove banned phrase per Confluence page "${title}".`
    });
  }

  const mandatoryTerms: string[] = [];
  collectTerms(/MANDATORY\s*:\s*([^\n.;]+)/gi, mandatoryTerms, new Set<string>());
  if (mandatoryTerms.length > 0) {
    rules.push({
      id: 'rule-confluence-mandatory',
      name: `Mandatory Disclosures (${title})`,
      requireTerms: mandatoryTerms.map((term) => ({ term, pattern: escapeTermPattern(term) })),
      severity: 'blocker',
      source,
      suggestion: `Include all mandatory disclosures (${mandatoryTerms.join(', ')}) per Confluence page "${title}".`
    });
  }

  const retiredPrices: string[] = [];
  collectTerms(/RETIRED_PRICE\s*:\s*([^\n.;]+)/gi, retiredPrices, new Set<string>());
  if (retiredPrices.length > 0) {
    rules.push({
      id: 'rule-confluence-retired-price',
      name: `Retired Pricing (${title})`,
      pattern: retiredPrices.map(escapeTermPattern).join('|'),
      severity: 'blocker',
      source,
      suggestion: `Remove retired pricing (${retiredPrices.join(', ')}) per Confluence page "${title}".`
    });
  }

  return {
    source,
    pages: [{ id: 'playground-brand-guide', title }],
    excerpt: plain.replace(/\n/g, ' ').slice(0, 600),
    rules
  };
}

function findParaphrasedClaim(text: string) {
  const normalized = String(text || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
  for (const rule of PARAPHRASED_CLAIM_RULES) {
    const match = normalized.match(rule.pattern);
    if (match) {
      return { ruleId: rule.id, ruleName: rule.name, matchedText: match[0], suggestion: rule.suggestion };
    }
  }
  return null;
}

type AuditBlock = CopyBlock & { fontSize?: number };

function findUndersizedDisclaimers(blocks: AuditBlock[]): BrandFinding[] {
  const findings: BrandFinding[] = [];
  for (const b of blocks) {
    if (typeof b.fontSize !== 'number' || b.fontSize <= 0 || b.fontSize >= MIN_DISCLAIMER_FONT_PX) continue;
    if (!DISCLAIMER_TEXT_RX.test(b.text)) continue;
    findings.push({
      ruleId: 'rule-min-disclaimer-font-size',
      ruleName: `Minimum Legal Disclaimer Font Size (${MIN_DISCLAIMER_FONT_PX}px)`,
      severity: 'blocker',
      source: 'Disclaimer Legibility Rule',
      matchedText: `Disclaimer font size is ${b.fontSize}px, below the ${MIN_DISCLAIMER_FONT_PX}px minimum legibility rule`,
      fullBlockText: b.text,
      suggestion: `Increase the disclaimer text to at least ${MIN_DISCLAIMER_FONT_PX}px.`,
      xPct: b.xPct,
      yPct: b.yPct
    });
  }
  return findings;
}

/** Runs deterministic rules, then paraphrase rules on unflagged blocks, then the disclaimer size rule. */
export function auditCopyBlocks(blocks: AuditBlock[], guide: BrandGuide): BrandFinding[] {
  const findings: BrandFinding[] = [];
  const fullText = blocks.map((b) => b.text).join(' \n ');

  for (const rule of guide.rules) {
    if (rule.pattern) {
      const rx = new RegExp(rule.pattern, 'i');
      for (const block of blocks) {
        const match = block.text.match(rx);
        if (!match) continue;
        findings.push({
          ruleId: rule.id,
          ruleName: rule.name,
          severity: rule.severity,
          source: rule.source,
          matchedText: match[0],
          fullBlockText: block.text,
          suggestion: rule.suggestion,
          xPct: block.xPct,
          yPct: block.yPct
        });
      }
    }
    if (rule.requireTerms && rule.requireTerms.length > 0) {
      const missingTerms: string[] = [];
      for (const { term, pattern } of rule.requireTerms) {
        if (!new RegExp(pattern, 'i').test(fullText)) missingTerms.push(term);
      }
      if (missingTerms.length > 0) {
        findings.push({
          ruleId: rule.id,
          ruleName: rule.name,
          severity: rule.severity,
          source: rule.source,
          matchedText: `Missing mandatory disclosure: ${missingTerms.join(', ')}`,
          fullBlockText: '',
          suggestion: rule.suggestion,
          xPct: 50,
          yPct: 90
        });
      }
    }
  }

  const flaggedBlockTexts = new Set(findings.map((f) => f.fullBlockText).filter(Boolean));
  for (const block of blocks) {
    if (flaggedBlockTexts.has(block.text)) continue;
    const claim = findParaphrasedClaim(block.text);
    if (!claim) continue;
    findings.push({
      ruleId: claim.ruleId,
      ruleName: claim.ruleName,
      severity: 'blocker',
      source: SEMANTIC_RULES_SOURCE,
      matchedText: claim.matchedText,
      fullBlockText: block.text,
      suggestion: claim.suggestion,
      xPct: block.xPct,
      yPct: block.yPct
    });
  }

  findings.push(...findUndersizedDisclaimers(blocks));
  return findings;
}

function rovoPinKey(ruleId: string | undefined, text: string, xPct: number, yPct: number): string {
  return `${ruleId || ''}|${text || ''}|${Number(xPct)}|${Number(yPct)}`;
}

/** Replaces Rovo pins on the active proof with one pin per finding, like auditAndPinBrandViolations. */
export function pinBrandFindings(pins: ProofPin[], findings: BrandFinding[], activeId: string | null): ProofPin[] {
  const existingRovoByKey = new Map<string, ProofPin>();
  const keptPins: ProofPin[] = [];
  for (const pin of pins) {
    if (pin.authorType === 'rovo' && pin.attachmentId === activeId) {
      existingRovoByKey.set(rovoPinKey(pin.ruleId, pin.text, pin.xPct, pin.yPct), pin);
    } else if (pin.authorType === 'rovo' && !pin.resolved && pin.attachmentId && pin.attachmentId !== activeId) {
      keptPins.push({ ...pin, resolved: true });
    } else {
      keptPins.push(pin);
    }
  }

  const newPins: ProofPin[] = [];
  for (const f of findings) {
    const text = `Flagged "${f.matchedText}" (${f.source}). ${f.suggestion}`;
    const existing = existingRovoByKey.get(rovoPinKey(f.ruleId, text, f.xPct, f.yPct));
    if (existing) {
      newPins.push({ ...existing, ruleId: f.ruleId, severity: f.severity, title: f.ruleName, text });
      continue;
    }
    newPins.push({
      id: `rovo-${crypto.randomUUID()}`,
      ruleId: f.ruleId,
      attachmentId: activeId,
      xPct: f.xPct,
      yPct: f.yPct,
      severity: f.severity,
      author: ROVO_ACTOR,
      authorType: 'rovo',
      title: f.ruleName,
      text,
      resolved: false,
      createdAt: new Date().toISOString()
    });
  }
  return [...keptPins, ...newPins];
}
