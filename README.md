# PROOFLOCK

Visual creative proofing for Jira Cloud, built on Atlassian Forge.
Reviewers pin feedback on banners and PDFs, lock legal copy with pixel-exact Lock Boxes (Freeze-Magnets), and a native workflow validator blocks publish until every lock and blocker pin is clear.
A Rovo agent audits proof copy against Confluence brand guidelines.

## Architecture

```
Jira issue / Apps menu / Project page
        |
        v
static/light-table/      Custom UI (React 19 + Mantine 9, Vite)  -> builds to dist/
  App.tsx                Light-Table studio: canvas, pins, Lock Boxes, Split / Onion / Diff
  pixelDiff.ts           HTML5 canvas pixel drift per Lock Box
  pdfEngine.ts           pdfjs-dist: PDF page -> PNG + positioned text layer (lazy-loaded)
  ConnectToolsModal.tsx  Figma / Slack & Teams / curl integration recipes
  ErrorBoundary.tsx      Fallback card instead of a blank iframe
        |
        | @forge/bridge invoke()
        v
src/                     Forge functions (Node.js 24)
  index.js               UI resolvers + issue-updated trigger (audit trail)
  storage.js             Forge KVS records + "prooflock" issue property (gate result)
  rovo.js                ProofLock Auditor actions (check / audit / approve)
  ingest.js              Web trigger: token-authenticated inbound uploads (Figma, CLI)
  proofHelpers.js        Pure helpers shared by the above (unit-tested)
        |
        v
Jira workflow validator  reads issue.properties['prooflock'].allowed and blocks the transition
```

Modules: `jira:issuePanel`, `jira:issueContext`, `jira:globalPage`, `jira:projectPage`, `jira:workflowValidator`, `trigger`, `webtrigger`, `rovo:agent`, `rovo:mcp`, `rovo:skill` (see `manifest.yml`).
Creative tool integrations: `figma-plugin/` (Figma Desktop) and `adobe-uxp-plugin/` (Adobe Photoshop UXP).
The Light-Table follows Jira's Light or Dark theme automatically.
Design decisions are in [docs/UI_DECISIONS.md](docs/UI_DECISIONS.md).

## Local test and build

Requirements: Node.js 24, Google Chrome (the E2E tests drive headless Chrome), and the [Forge CLI](https://developer.atlassian.com/platform/forge/set-up-forge/).

```bash
npm install
(cd static/light-table && npm install)

# Type-check and build the Custom UI
(cd static/light-table && npx tsc --noEmit && npm run build)

# Unit + headless Chrome E2E tests across all 6 test suites (backend, Rovo, Figma, Photoshop UXP, PDF, pixel diff)
npm test

# Validate the manifest
forge lint
```

Deploy and install:

```bash
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
```

## Figma plugin setup

1. In Figma Desktop, open **Plugins -> Development -> Import plugin from manifest...** and select `figma-plugin/manifest.json`.
2. In Jira, open the PROOFLOCK Light-Table on the target work item and click **Connect tools**.
3. Copy the web trigger URL, the issue key, and the per-issue ingest token into the plugin.
4. Select a Frame, Component, or Group and click **Send Selected Frame to Jira**.

The plugin sends a PNG plus every visible text layer with its position, so the Rovo audit works on Figma pushes immediately.
Details: [figma-plugin/README.md](figma-plugin/README.md).

## Judge quick-start (about 2 minutes)

1. Open any Jira work item and find the **PROOFLOCK Gate** card in the right sidebar, or go to **Apps -> PROOFLOCK Studio**.
2. Click **Launch the NovaCard Pro demo**.
   PROOFLOCK creates a work item with a baseline banner, an agency edit, and two Legal Freeze-Magnets.
3. Compare v1 and v2 with **Split**, **Onion**, or **Diff**.
   The FDIC disclaimer Lock Box shows real pixel drift, and the gate turns **Blocked**.
4. Click **Rovo audit** to flag the banned "Guaranteed 0% Forever" claim with a spatial pin.
5. Try to transition the work item to Done.
   The PROOFLOCK Publish Gate validator blocks it.
6. Click **Upload v3 fix**.
   Drift drops to 0.0%, the gate clears, and the transition goes through.
7. Optional: ask the **ProofLock Auditor** agent in Rovo Chat "Is this campaign ready to publish?".

For the validator, add **PROOFLOCK Publish Gate** to the publish transition of your workflow first.
Core proofing, pixel diff, PDF rendering, and publish gating run inside Jira Cloud and the browser; optional outbound egress is allowlisted only to Slack, Microsoft Teams, and Google Chat webhooks (`manifest.yml`), alongside the token-authenticated inbound Forge `webtrigger`.
