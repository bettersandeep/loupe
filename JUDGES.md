# Loupe: Judge Guide

> Before you start, turn on Loupe MCP.
> A site admin opens Administration -> Apps -> Connected apps, selects Loupe, and turns on Loupe MCP.
> Until then, MCP clients such as Claude Code, Cursor, and Codex cannot see the 6 Loupe tools.

Loupe is a creative proofing app and publish gate for Jira Cloud and Confluence Cloud.
It runs on Atlassian Forge and makes no outbound network calls.

A Lock Box is a pixel-locked area of a proof, for example a legal disclaimer.
Older screens call it a Freeze-Magnet. It is the same thing.

## Quick facts

| Item | Value |
| :--- | :--- |
| Install link | `<PASTE DEVELOPER CONSOLE INSTALL LINK>` |
| Demo video | `<PASTE YOUTUBE URL>` |
| Marketplace ticket | `<PASTE ECOHELP TICKET ID>` |
| Runs on Atlassian | 0 external hosts in `manifest.yml` (confirm "Eligible" in the Developer Console) |
| Automated tests | 137 of 137 pass (`npm test`) |
| Benchmark | 30 cases, see [benchmarks/RESULTS.md](benchmarks/RESULTS.md) |
| Source | https://github.com/bettersandeep/prooflock |

## Benchmark in one table

| Check | Loupe | Baseline |
| :--- | :--- | :--- |
| False alarms on 1px and 2px re-export shifts (10 cases) | 0% | Naive pixel diff: 100% |
| Visual tamper caught (10 cases) | 100% | Default Jira workflow: 0% |
| Copy and integrity problems caught (10 cases) | 100% | Default Jira workflow: 0% |
| Latency per case | p50 1.37 ms | - |

The engines in the benchmark are the production modules.
Only `@forge/api` and `@forge/kvs` are stubbed.

## 60-second path

Install Loupe on Jira and Confluence on the same site first.

1. One-click demo.
   Open Apps -> Loupe Studio and click Launch the NovaCard Pro demo.
   Loupe creates a work item with a baseline banner (v1), an agency edit (v2), and two Lock Boxes.
2. Split and Diff with 2px alignment.
   Drag the Split curtain, then select Diff.
   The "FDIC & APR Legal Disclaimer" Lock Box shows real pixel drift in red.
   The "$59/mo Price Badge" Lock Box stays at 0.00%.
   The diff tries every shift up to 2px for each Lock Box, so a 1px re-export does not raise an alarm.
3. Brand audit.
   Click Brand audit.
   Loupe reads the rules from the Confluence Brand Guidelines page that the demo created.
   It pins the banned claim "Guaranteed 0% Forever" on the banner.
   A second set of fixed rules catches reworded claims, for example "zero interest for life".
4. Tamper Drill.
   In the Inspector, click Run tamper drill.
   The backend edits one old audit entry and does not recompute its hash.
   The badge changes to Chain tampered and shows the broken entry number.
   The Publish Gate freezes.
   Click Restore verified chain to get back to Chain verified.
5. Jira block with two checks.
   Add the Loupe Publish Gate validator to the approve or publish transition of the workflow.
   Try to move the work item through that transition.
   Jira blocks it and names the Lock Box that failed.
   Click Upload v3 fix.
   The v3 proof stays pending until the Light-Table measures each Lock Box again, and the brand audit runs again on the v3 copy.
   Drift goes to 0.00% and the gate clears.
   A second account clicks Export certificate (see step 6).
   At publish time, the validator reads the live SHA-256 of the attachment and recomputes the proof fingerprint.
   If the attachment, a Lock Box, or a blocker pin changed after approval, Jira blocks the transition.
6. Separation of Duties (on by default).
   The account that uploaded a proof cannot approve it.
   The same check applies to manual approval and to the Rovo and MCP approve tool.
   For a solo test, a project admin can turn off Strict separation of duties in the Inspector.
7. Offline certificate.
   Export certificate attaches a certificate PNG and a signed certificate JSON to the work item.
   Download the JSON and the proof file, then run:

   ```bash
   node scripts/verify-certificate.mjs PROOFLOCK_CERTIFICATE_<KEY>_<TIME>.json novacard_banner_v3_fixed.png
   ```

   The script needs no dependencies and no network.
   It checks the Ed25519 signature, the SHA-256 audit chain, the proof file SHA-256, and the proof fingerprint.
8. Confluence proof card.
   On a Confluence page, type `/` and insert Loupe Proof Card (`prooflock-proof-card`).
   The card shows the live Publish Gate status, the Lock Box results, the SHA-256 stamp, and the audit chain status.
9. Compliance Radar.
   On a Jira dashboard, add the Loupe Compliance Radar gadget.
   It shows blocked, cleared, and tampered proofs, the most broken clauses, and the mean number of revisions for each project.
10. Live MCP tool call.
    The `rovo:mcp` module `prooflock-mcp` exposes 6 tools:

    | Tool | Effect |
    | :--- | :--- |
    | `check-freeze-zones` | Read: Lock Box results, open blocker pins, gate status |
    | `audit-brand-guidelines` | Write: a pin for each brand violation |
    | `approve-proof-cert` | Write: approval, signed certificate, and an approval comment on the work item |
    | `list-open-proofs` | Read: status of every open proof in a project |
    | `get-guideline-impact` | Read: every proof in a project that breaks the current Confluence Brand Guidelines |
    | `verify-audit-chain` | Read: SHA-256 chain status, tamper status, and proof fingerprint status |

    In Rovo Chat, ask Loupe Auditor "Is this campaign ready to publish?".
    Each tool call on an issue adds an `MCP_TOOL_INVOKED` entry to the audit chain. Refused calls are logged too.
11. Sidebar badge.
    Open a gated work item and look at the collapsed Loupe Gate card in the right sidebar.
    Before you expand it, a lozenge shows the live gate result, for example "Blocked - 1 Lock Box" in red or "Cleared" in green.
    The badge comes from `dynamicProperties` on `jira:issueContext`, which reads the `prooflock` issue property.
12. JQL functions.
    In Jira issue search, run `issue in prooflockBlocked()` to list every blocked proof.
    Run `issue in prooflockTampered()` to list every proof with a tamper freeze or a broken audit chain.
    Both functions also accept `not in`.
    They scan only the projects you can browse, and they drop issues that issue security hides from you.

## Connect an MCP client

Turn on Loupe MCP first (see the note at the top).
Then connect the Atlassian Rovo MCP server.

Claude Code:

```bash
claude mcp add --transport http atlassian https://mcp.atlassian.com/v1/mcp
```

Cursor and Codex use the same server URL, `https://mcp.atlassian.com/v1/mcp`.
On the first tool call, sign in with an Atlassian account that can see the demo project.
Then send this JSON-RPC request, or ask the client to call the tool:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": { "name": "check-freeze-zones", "arguments": { "issueKey": "<DEMO ISSUE KEY>" } }
}
```

The result has `"publishAllowed": false` before the v3 fix and `"publishAllowed": true` after it.
The `summary` field gives the reason, for example `Blocked: 1 Lock Box violation(s): ...`.
The `freezeZones[].status` field is `VIOLATED`, `PENDING_VERIFICATION`, or `VERIFIED` for each Lock Box.

## Run the tests

You need Node.js 24 and Google Chrome (the E2E tests use headless Chrome).

```bash
npm install
(cd static/light-table && npm install)
npm test
```

Expected result: `# tests 137` and `# pass 137`.
CI (`.github/workflows/ci.yml`) runs the same tests, the Custom UI build, and a zero-egress check of `manifest.yml`.

| Suite | Tests |
| :--- | ---: |
| `test/prooflock.test.mjs` (backend, two-phase gate, audit chain, Separation of Duties, certificate, radar, Lock Box templates, guideline impact, Teamwork Graph fallback, JQL functions, sidebar badge) | 69 |
| `test/adobe-uxp-plugin.test.mjs` | 20 |
| `test/figma-plugin.test.mjs` | 14 |
| `static/light-table/test/engines.test.mjs` (pixel diff, 2px alignment) | 12 |
| `test/rovo-mcp-skill.test.mjs` (Rovo agent, 6 MCP tool contracts, skill, zero-egress manifest) | 9 |
| `test/pdf-multipage.test.mjs` | 1 |
| Total | 137 |

## Platform behavior to know

- MCP clients see the Loupe tools only after a site admin turns on Loupe MCP under Connected apps.
- Jira does not add the Publish Gate validator to a workflow on its own. A Jira admin adds it to the publish transition.
- Strict Separation of Duties is on for every new project. One account cannot approve its own upload until a project admin turns the switch off.
- Atlassian Teamwork Graph can return no data on a new or small site. The campaign context then shows a Degraded status with the reason, and Loupe uses Jira and Confluence REST data.
- The certificate binds to the SHA-256 of the raw Jira attachment. For a PDF, the hash on the certificate PNG is the hash of the rendered page. The audit entry records both.
- The audit log keeps the newest 500 entries for each proof. The chain still verifies after older entries drop off.

## Limits

PNG files with no text layer are read by WASM OCR in the browser.
No image leaves the browser, so the app keeps zero egress.
The paraphrase check is a fixed list of rules, not a language model.
Slack, Microsoft Teams, and Google Chat alerts come from your own Jira Automation rules, not from Loupe.
