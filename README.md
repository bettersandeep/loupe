# Loupe

Loupe is a creative proofing app for Jira Cloud and Confluence Cloud, built on Atlassian Forge.
The name comes from the small magnifier that printers use to check a proof before a press run.

Reviewers pin comments on banners and PDFs.
Legal copy goes inside Lock Boxes (older screens call them Freeze-Magnets), and Loupe checks every pixel in each box against the approved baseline.
A Jira workflow validator stops the publish transition until every Lock Box and every blocker pin is clear.
A Rovo agent and an MCP server check proof copy against your Confluence brand guidelines.
Every action goes into a SHA-256 hash chain.

Loupe has zero egress.
`manifest.yml` has no `permissions.external` section, so the app makes no outbound calls, and it is eligible for Runs on Atlassian.

Judges: start with [JUDGES.md](JUDGES.md).
User guide: [docs/USER_GUIDE.md](docs/USER_GUIDE.md).
Legal and support: [PRIVACY.md](PRIVACY.md), [TERMS.md](TERMS.md), [SUPPORT.md](SUPPORT.md).

![Loupe Light-Table in Jira showing Split diff, Lock Boxes, WCAG AA contrast check, and zero-egress WASM OCR](docs/screenshots/loupe-light-table.png)

## Numbers

From [benchmarks/RESULTS.md](benchmarks/RESULTS.md), 30 cases on a 960x540 banner:

| Check | Loupe | Baseline |
| :--- | :--- | :--- |
| False alarms on 1px and 2px re-export shifts (10 cases) | 0% | Naive pixel diff: 100% |
| Visual tamper caught (10 cases) | 100% | Default Jira workflow: 0% |
| Copy and integrity problems caught (10 cases) | 100% | Default Jira workflow: 0% |
| Latency per case | p50 1.37 ms, p95 4.46 ms | - |

Tests: 137 of 137 pass.

## Features

- Light-Table compare: Split curtain, Onion skin, and pixel Diff for banners and multi-page PDFs.
- 2px alignment search: `pixelDiff.ts` tries every shift up to 2px in each direction for each Lock Box. A 1px re-export shows 0.00% drift and raises no alarm.
- Publish Gate: a `jira:workflowValidator` blocks the transition while a Lock Box fails, a blocker pin is open, or the audit chain is broken. At publish time it also reads the live SHA-256 of the attachment and recomputes the proof fingerprint that the approval stored.
- Brand audit: rules come from a Confluence Brand Guidelines page. A second set of fixed rules catches reworded claims, such as "never pay any interest".
- Guideline Impact: checks every proof in a project against the current brand guidelines and lists each affected work item with the clauses it breaks.
- Tamper Drill: one click edits an old audit entry. The chain check finds that entry, and the gate stays frozen until you restore the chain.
- Separation of Duties, on by default: the person who uploaded a proof cannot approve it. This applies to people and to the agent. A project admin can turn it off.
- Offline certificate: each approval signs an Ed25519 certificate. `node scripts/verify-certificate.mjs` checks it outside Jira with no dependencies.
- Compliance Radar: a Jira dashboard gadget with blocked, cleared, and tampered counts, the most broken clauses, and mean revisions.
- Sidebar badge: `dynamicProperties` on `jira:issueContext` shows the gate result (for example "Blocked - 1 Lock Box" or "Cleared") on the collapsed Loupe Gate card.
- JQL functions: `issue in prooflockBlocked()` lists blocked proofs. `issue in prooflockTampered()` lists proofs with a tamper freeze or a broken audit chain. Both scan only projects the user can browse and drop issues hidden by issue security.
- OCR for flat images: PNG files with no text layer are read by WASM OCR in the browser. No image leaves the browser.
- Lock Box templates: save a set of Lock Boxes once and apply it to any work item in the project.
- Campaign context: reads the parent epic, linked work items, and linked Confluence pages through Atlassian Teamwork Graph, and falls back to Jira and Confluence REST when the graph has no answer.
- 6 MCP tools with audit: each Rovo or MCP tool call on a work item writes an `MCP_TOOL_INVOKED` entry to the audit chain. Refused calls are logged too.
- Confluence macro: the Loupe Proof Card (`prooflock-proof-card`) shows live gate status, Lock Box results, and the SHA-256 stamp on a Confluence page.
- Design tool plugins: Figma Desktop and Adobe Photoshop UXP plugins send artboards and text layers to a Jira issue.
- Chat alerts: Slack, Microsoft Teams, and Google Chat alerts come from a Jira Automation recipe, not from the app.

## Architecture

```
Jira issue / Apps menu / Project page / Confluence macro
        |
        v
static/light-table/        Custom UI (React 19 + Mantine 9, Vite)  -> builds to dist/
  App.tsx                  Light-Table: canvas, pins, Lock Boxes, Split / Onion / Diff
  pixelDiff.ts             Canvas pixel drift per Lock Box, +/-2px alignment search
  pdfEngine.ts             pdfjs-dist: PDF page -> PNG + positioned text layer (lazy-loaded)
  InspectorPanel.tsx       Audit chain badge, Tamper Drill, Separation of Duties switch
  ConfluenceProofCard.tsx  Confluence proof card macro
  ConnectToolsModal.tsx    Figma / Photoshop / curl setup and the Jira Automation recipe
  ErrorBoundary.tsx        Fallback card instead of a blank iframe
        |
        | @forge/bridge invoke()
        v
src/                       Forge functions (Node.js 24)
  index.js                 UI resolvers, issue-updated trigger, Publish Gate validator, Tamper Drill
  storage.js               Forge KVS records + "prooflock" issue property (gate result), Separation of Duties
  jql.js                   prooflockBlocked() / prooflockTampered() JQL functions, sidebar badge
  rovo.js                  Loupe Auditor and the 6 MCP tools with audit logging
  twg.js                   Campaign context: Teamwork Graph with Jira and Confluence REST fallback
  ingest.js                Token-checked inbound uploads (Figma, Photoshop, CLI)
  proofHelpers.js          Pure helpers shared by the above (unit-tested)
        |
        v
Jira workflow validator    reads the proof record and the live attachment SHA-256, then allows or blocks

scripts/verify-certificate.mjs   Offline certificate check (Ed25519, audit chain, proof SHA-256, fingerprint)
```

Modules: `jira:issuePanel`, `jira:issueContext`, `jira:jqlFunction`, `jira:globalPage`, `jira:projectPage`, `jira:workflowValidator`, `jira:dashboardGadget`, `macro`, `trigger`, `rovo:agent`, `rovo:mcp`, `rovo:skill`, and `action` (see `manifest.yml`).
Design tool plugins: `figma-plugin/` (Figma Desktop) and `adobe-uxp-plugin/` (Adobe Photoshop UXP).
The Light-Table follows the Jira light or dark theme.

Internal names still use `prooflock` (module keys, storage keys, JQL functions, the issue property).
We kept them so existing installs and stored data keep working.

## Build and test

You need Node.js 24, Google Chrome (the E2E tests drive headless Chrome), and the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/).

```bash
npm install
(cd static/light-table && npm install)

# Type-check and build the Custom UI
(cd static/light-table && npx tsc --noEmit && npm run build)

# 137 unit and headless Chrome tests in 6 suites
npm test

# Validate the manifest
forge lint
```

All 137 tests must pass.
CI (`.github/workflows/ci.yml`) runs the same tests, the Custom UI build, and a zero-egress check of `manifest.yml`.

Deploy and install:

```bash
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
forge install --non-interactive --site <your-site>.atlassian.net --product confluence --environment development
```

## Figma plugin setup

1. In Figma Desktop, open Plugins -> Development -> Import plugin from manifest, and select `figma-plugin/manifest.json`.
2. In Jira, open the Loupe Light-Table on the target work item and click Connect tools.
3. Copy the web trigger URL, the issue key, and the ingest token for that issue into the plugin.
4. Select a Frame, Component, or Group and click Send Selected Frame to Jira.

The plugin sends a PNG and every visible text layer with its position, so the brand audit works on the first push.
Details: [figma-plugin/README.md](figma-plugin/README.md).
Photoshop UXP setup: [adobe-uxp-plugin/README.md](adobe-uxp-plugin/README.md).

## Two-minute tour

1. Open Apps -> Loupe Studio, or the Loupe Gate card in the right sidebar of a Jira work item.
2. Click Launch the NovaCard Pro demo.
   Loupe creates a work item with a baseline banner, an agency edit, and two Lock Boxes.
3. Compare v1 and v2 with Split, Onion, or Diff.
   The FDIC disclaimer Lock Box shows real pixel drift, and the gate turns Blocked.
4. Click Brand audit. Loupe pins the banned claim "Guaranteed 0% Forever" on the banner.
5. In the Inspector, click Run tamper drill, then Restore verified chain.
6. Try to move the work item to Done. The Loupe Publish Gate blocks it.
7. Click Upload v3 fix.
   The Light-Table measures the Lock Boxes again and the brand audit runs on the v3 copy.
   Drift drops to 0.00% and the gate clears.
8. Sign in as a second user and click Export certificate (Separation of Duties is on by default).
   The transition now goes through.
9. Optional: in Rovo Chat, ask Loupe Auditor "Is this campaign ready to publish?".

Before step 6, add the Loupe Publish Gate validator to the publish transition of your workflow.
The full judge guide is in [JUDGES.md](JUDGES.md).

## Security

All computation and storage stay in Atlassian Forge and the browser.
The only inbound endpoint is the Forge web trigger `prooflock-ingest-hook`.
Each call needs a 192-bit token for one issue.
The token is stored with `kvs.setSecret()` and checked in constant time before the app reads the payload.
Only a user with the Jira "Create attachments" permission can get or rotate a token.

## License

MIT
