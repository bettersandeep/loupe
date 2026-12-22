# Loupe User Guide

Loupe is a visual proofing and creative approval app for Jira Cloud and Confluence Cloud, built on Atlassian Forge.
It runs 100% inside Atlassian Cloud (`Runs on Atlassian` eligible) with zero external network egress.

## Who Uses Loupe

- **Marketing & Growth:** Lock approved promo prices, campaign dates, and CTAs across agency revisions (`v1 -> v2 -> v3`).
- **Design & Creative Ops:** Compare versions side by side (Split, Onion skin, Diff), drop pinned feedback on exact coordinates, and check WCAG AA contrast.
- **Brand & Content:** Audit proof copy automatically against a live Confluence Brand Guidelines page.
- **Product, Sales Enablement, & External Agencies:** Review slide decks, pricing cards, and multi-page PDFs with a clear approval trail.
- **Legal & Compliance:** Lock mandatory disclaimers and FDA/FDIC notices with Strict Separation of Duties.

## 1. Open Loupe Studio & Seed Demo Tickets

1. In Jira Cloud, open **Apps -> Loupe Studio** (or open any Jira issue and open **Loupe Light-Table** or the **Loupe Gate** sidebar card).
2. On an empty project, click **Launch the NovaCard Pro demo**. Once tickets exist in the queue, click **Seed 3 demo tickets** in the Creative proof queue header to add three multi-version tickets (`NovaCard Pro`, `CardioClear 20mg`, and `NovaCard Enterprise`).
3. Click **Open** on any ticket to launch the Light-Table.

## 2. Compare Artwork Versions

- Switch between **Split** (drag the vertical curtain), **Onion** (adjust opacity slider), and **Diff** (pixel difference overlay).
- Use the zoom controls (`-`, `+`, `100%`, fit) or `Ctrl/Cmd + scroll` to inspect fine print.
- Upload new PNG, JPG, WebP, or multi-page PDF proofs directly via **Upload proof**.

## 3. Draw Lock Boxes (`+/-2px` Shift-Tolerant)

1. Press `L` (or click **Lock Box**) and drag over any region that must not change (for example, a price badge, logo, or legal disclaimer).
2. Loupe runs a local 4-channel RGBA alignment search (`+/-2px`) inside each Lock Box in your browser.
3. Harmless 1px-2px layout shifts report `0.00%` drift (`0%` false positives), while real text or pixel edits turn the Lock Box red and block publish.
4. Save reusable zones with **Templates** so you can apply the same Lock Boxes across every ticket in a project.

## 4. Drop Spatial Review Pins

1. Press `P` (or click **Pin**) and click directly on the artwork to drop a comment pin (`Info`, `Change`, or `Blocker`).
2. Open blocker pins keep the Publish Gate blocked until resolved.

## 5. Run Brand Audit & In-Browser OCR

1. Click **Brand audit** to check proof text against your Confluence Brand Guidelines page.
2. For flat raster images (PNG/JPG with no embedded text layer), Loupe runs local WebAssembly OCR (`tesseract.js`) directly in your browser. No image leaves your browser.
3. Any off-brand claim, retired price, or undersized disclaimer creates a pinned blocker on the proof.
4. Click **Guideline impact** to scan every proof in the project against updated Confluence brand rules.

## 6. Enforce the Native Jira Publish Gate

1. As a Jira project admin, open your workflow editor and add the **Loupe Publish Gate** (`jira:workflowValidator`) to your approval or publish transition.
2. Jira blocks the transition while any Lock Box is violated, any blocker pin is open, the audit chain is broken, or Separation of Duties is not met.
3. **Strict Separation of Duties** is enabled by default: the account that uploaded a proof cannot approve it. A second verified reviewer must approve.

## 7. Export & Verify the Offline Approval Certificate

1. Once all Lock Boxes and pins are clear, click **Export certificate**.
2. Loupe attaches an Ed25519-signed certificate (`.png` + `.json`) bound to the live SHA-256 digest of the proof attachment and writes the event to the SHA-256 hash-chained audit log.
3. Verify any exported certificate offline without trusting Jira or Loupe:

```bash
node scripts/verify-certificate.mjs <certificate.json> <proof.png>
```

## 8. Confluence Proof Card, Compliance Radar, & JQL

- **Confluence Proof Card:** Type `/Loupe Proof Card` on any Confluence page to embed live gate status, Lock Box results, and the approval SHA-256 stamp.
- **Compliance Radar Gadget:** Add the **Loupe Compliance Radar** gadget to any Jira dashboard to track blocked, cleared, and tampered proofs across projects.
- **JQL Functions:** Search blocked proofs with `issue in prooflockBlocked()` and tampered proofs with `issue in prooflockTampered()`.

## 9. Rovo Agent & MCP Tools

1. In Atlassian Administration, go to **Apps -> Connected apps** and enable **Loupe MCP** (`prooflock-mcp`).
2. In Rovo Chat, ask **Loupe Auditor**: `"Is this campaign ready to publish?"`
3. External MCP clients (Claude Code, Cursor, Codex) can invoke all 6 tools (`check-freeze-zones`, `audit-brand-guidelines`, `approve-proof-cert`, `list-open-proofs`, `get-guideline-impact`, `verify-audit-chain`). Every call is recorded in the SHA-256 audit chain.
