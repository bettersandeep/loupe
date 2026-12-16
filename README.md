# PROOFLOCK

Visual creative proofing for Jira Cloud and Confluence Cloud, built on Atlassian Forge.
Reviewers pin feedback on banners and PDFs, lock legal copy with pixel-exact Lock Boxes (Freeze-Magnets), and a native workflow validator blocks publish until every lock and blocker pin is clear.
A Rovo agent and an MCP server audit proof copy against Confluence brand guidelines.
Every action goes into a SHA-256 hash-chained audit log.

PROOFLOCK is a Runs on Atlassian app with zero egress.
The `permissions.external` section of `manifest.yml` is empty, so the app makes no outbound calls.

Judges: start with [JUDGES.md](JUDGES.md).
Legal and support: [PRIVACY.md](PRIVACY.md), [TERMS.md](TERMS.md), [SUPPORT.md](SUPPORT.md).

## Features

- **Light-Table compare:** Split curtain, Onion skin, and pixel Diff for banners and multi-page PDFs.
- **+/-2px alignment tolerance:** `pixelDiff.ts` searches a shift of up to 2px for each Lock Box, so a 1px re-export shows 0.00% drift and causes no false alarm.
- **Native Jira Publish Gate with two-phase validation:** a `jira:workflowValidator` blocks the transition while a Lock Box fails, a blocker pin is open, or the audit chain is broken. At publish it also reads the live attachment SHA-256 and recomputes the proof fingerprint that the approval stored.
- **Brand audit with paraphrase check:** deterministic rules from a Confluence Brand Guidelines page, then a second layer of deterministic paraphrase rules for reworded claims.
- **Guideline Impact:** checks every proof in a project against the current Confluence Brand Guidelines and lists each affected work item with its violated clauses.
- **Live SHA-256 Tamper Drill:** one click edits an old audit entry, the chain check finds the exact entry, and the gate freezes until you restore the chain.
- **Strict Separation of Duties, on by default:** the uploader cannot approve their own proof, for manual and agent approvals. A project admin can turn it off.
- **Offline-verifiable certificate:** each approval signs an Ed25519 certificate. `node scripts/verify-certificate.mjs` checks it outside Jira with zero dependencies.
- **Executive Compliance Radar:** a Jira dashboard gadget with blocked, cleared, and tampered counts, top violated clauses, and mean revisions.
- **Sidebar status badge:** `dynamicProperties` on `jira:issueContext` shows the live gate result (for example **Blocked - 1 Lock Box** or **Cleared**) on the collapsed PROOFLOCK Gate card, before anyone opens it.
- **JQL functions:** `issue in prooflockBlocked()` lists blocked proofs and `issue in prooflockTampered()` lists proofs with a tamper freeze or a broken SHA-256 audit chain. Both scan only projects the user can browse and drop issues hidden by issue security.
- **In-browser OCR for flat images:** raster PNG files with no text layer are read by WASM OCR inside the Custom UI, so no image leaves the browser and the app keeps zero egress.
- **Lock Box templates:** save a set of Lock Boxes once and apply it to any work item in the project.
- **Campaign context:** reads the parent epic, linked work items, and linked Confluence pages, through Atlassian Teamwork Graph when it answers, and through Jira and Confluence REST when it does not.
- **6 MCP tools with audit:** each Rovo or MCP tool call on a work item writes an `MCP_TOOL_INVOKED` entry to the audit chain, also for refused calls.
- **Confluence Approved Proof macro:** `prooflock-proof-card` shows live gate status, Freeze-Magnet results, and the SHA-256 stamp in a Confluence page.
- **Design tool plugins:** Figma Desktop and Adobe Photoshop UXP plugins push artboards and text layers to a Jira issue.
- **Chat alerts without egress:** Slack, Microsoft Teams, and Google Chat alerts come from a native Jira Automation recipe, not from the app.

## Architecture

```
Jira issue / Apps menu / Project page / Confluence macro
        |
        v
static/light-table/        Custom UI (React 19 + Mantine 9, Vite)  -> builds to dist/
  App.tsx                  Light-Table studio: canvas, pins, Lock Boxes, Split / Onion / Diff
  pixelDiff.ts             HTML5 canvas pixel drift per Lock Box, +/-2px alignment search
  pdfEngine.ts             pdfjs-dist: PDF page -> PNG + positioned text layer (lazy-loaded)
  InspectorPanel.tsx       Audit chain badge, Tamper Drill, Separation of Duties switch
  ConfluenceProofCard.tsx  Confluence Approved Proof macro
  ConnectToolsModal.tsx    Figma / Photoshop / curl ingest and native Jira Automation recipe
  ErrorBoundary.tsx        Fallback card instead of a blank iframe
        |
        | @forge/bridge invoke()
        v
src/                       Forge functions (Node.js 24)
  index.js                 UI resolvers, issue-updated trigger, Publish Gate validator, Tamper Drill
  storage.js               Forge KVS records + "prooflock" issue property (gate result), Separation of Duties
  jql.js                   prooflockBlocked() / prooflockTampered() JQL functions, sidebar badge (dynamicProperties)
  rovo.js                  ProofLock Auditor and 6 MCP tools with audit logging
  twg.js                   Campaign context: Teamwork Graph with Jira and Confluence REST fallback
  ingest.js                Web trigger: token-authenticated inbound uploads (Figma, Photoshop, CLI)
  proofHelpers.js          Pure helpers shared by the above (unit-tested)
        |
        v
Jira workflow validator    reads the proof record, the live attachment SHA-256, and blocks the transition

scripts/verify-certificate.mjs   Offline certificate check (Ed25519, audit chain, proof SHA-256, fingerprint)
```

Modules: `jira:issuePanel`, `jira:issueContext`, `jira:jqlFunction`, `jira:globalPage`, `jira:projectPage`, `jira:workflowValidator`, `jira:dashboardGadget`, `macro`, `trigger`, `webtrigger`, `rovo:agent`, `rovo:mcp`, `rovo:skill`, `action` (see `manifest.yml`).
Creative tool integrations: `figma-plugin/` (Figma Desktop) and `adobe-uxp-plugin/` (Adobe Photoshop UXP).
The Light-Table follows the Jira Light or Dark theme automatically.

## Local test and build

Requirements: Node.js 24, Google Chrome (the E2E tests drive headless Chrome), and the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/).

```bash
npm install
(cd static/light-table && npm install)

# Type-check and build the Custom UI
(cd static/light-table && npx tsc --noEmit && npm run build)

# 137 unit + headless Chrome E2E tests across 6 suites (backend, Rovo/MCP, Figma, Photoshop UXP, PDF, pixel diff)
npm test

# Validate the manifest
forge lint
```

Expected test result: 137 of 137 pass.
CI runs the same tests, the Custom UI build, and a zero-egress check of `manifest.yml` (`.github/workflows/ci.yml`).

Deploy and install:

```bash
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
forge install --non-interactive --site <your-site>.atlassian.net --product confluence --environment development
```

## Figma plugin setup

1. In Figma Desktop, open **Plugins -> Development -> Import plugin from manifest...** and select `figma-plugin/manifest.json`.
2. In Jira, open the PROOFLOCK Light-Table on the target work item and click **Connect tools**.
3. Copy the web trigger URL, the issue key, and the per-issue ingest token into the plugin.
4. Select a Frame, Component, or Group and click **Send Selected Frame to Jira**.

The plugin sends a PNG plus every visible text layer with its position, so the brand audit works on Figma pushes immediately.
Details: [figma-plugin/README.md](figma-plugin/README.md).
Photoshop UXP setup: [adobe-uxp-plugin/README.md](adobe-uxp-plugin/README.md).

## Judge quick-start (about 2 minutes)

1. Go to **Apps -> PROOFLOCK Studio**, or open the **PROOFLOCK Gate** card in the right sidebar of a Jira work item.
2. Click **Launch the NovaCard Pro demo**.
   PROOFLOCK creates a work item with a baseline banner, an agency edit, and two Legal Freeze-Magnets.
3. Compare v1 and v2 with **Split**, **Onion**, or **Diff**.
   The FDIC disclaimer Lock Box shows real pixel drift, and the gate turns **Blocked**.
4. Click **Brand audit** to flag the banned "Guaranteed 0% Forever" claim with a spatial pin.
5. In the Inspector, click **Run tamper drill**, then **Restore verified chain**.
6. Try to transition the work item to Done.
   The PROOFLOCK Publish Gate validator blocks it.
7. Click **Upload v3 fix**.
   The Light-Table measures the Lock Boxes again and the brand audit runs on the v3 copy.
   Drift drops to 0.00% and the gate clears.
8. With a second account, click **Export certificate** (strict Separation of Duties is on by default).
   The transition now goes through.
9. Optional: ask the **ProofLock Auditor** agent in Rovo Chat "Is this campaign ready to publish?".

For the validator, add **PROOFLOCK Publish Gate** to the publish transition of your workflow first.
The full judge guide is in [JUDGES.md](JUDGES.md).

## Security

All computation and storage stay in Atlassian Forge and the browser.
The only inbound endpoint is the Forge web trigger `prooflock-ingest-hook`.
It needs a per-issue 192-bit token, stored with `kvs.setSecret()` and checked in constant time before the app reads the payload.
Only a user with the Jira "Create attachments" permission can get or rotate a token.

## License

MIT
