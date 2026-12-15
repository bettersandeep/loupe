# PROOFLOCK Judge Verification Guide

PROOFLOCK is a creative proofing app and publish gate for Jira Cloud and Confluence Cloud.
It is built on Atlassian Forge and makes zero outbound network calls.

## Quick facts

| Item | Value |
| :--- | :--- |
| Install link | `<PASTE DEVELOPER CONSOLE INSTALL LINK>` |
| Demo video | `<PASTE YOUTUBE URL>` |
| Marketplace ticket | `<PASTE ECOHELP TICKET ID>` |
| Runs on Atlassian | 0 external fetch hosts in `manifest.yml` (confirm "Eligible" in the Developer Console) |
| Automated tests | 113 of 113 pass (`npm test`) |
| Source | https://github.com/bettersandeep/prooflock |

## 60-second path

Install PROOFLOCK on Jira and Confluence on the same site first.

1. **One-click demo.**
   Open **Apps -> PROOFLOCK Studio** and click **Launch the NovaCard Pro demo**.
   PROOFLOCK creates a work item with a baseline banner (v1), an agency edit (v2), and two Legal Freeze-Magnets.
2. **Split and Diff with +/-2px alignment.**
   Drag the **Split** curtain, then select **Diff**.
   The "FDIC & APR Legal Disclaimer" Lock Box shows real pixel drift in red.
   The "$59/mo Price Badge" Lock Box stays at 0.00%.
   The diff engine searches a +/-2px shift for each Lock Box, so a 1px re-export does not cause a false alarm.
3. **Brand audit with paraphrase check.**
   Click **Brand audit**.
   PROOFLOCK reads the rules from the Confluence Brand Guidelines page that the demo created.
   It pins the banned claim "Guaranteed 0% Forever" on the banner.
   A second deterministic layer catches reworded claims, for example "zero interest for life".
4. **Live SHA-256 Tamper Drill.**
   In the Inspector, click **Run tamper drill**.
   The backend edits one old audit entry and does not recompute its hash.
   The badge changes to **Chain tampered** and shows the broken entry number.
   The Publish Gate freezes.
   Click **Restore verified chain** to put the chain back to **Chain verified**.
5. **Native Jira block.**
   Add the **PROOFLOCK Publish Gate** validator to the approve or publish transition of the workflow.
   Try to move the work item through that transition.
   Jira blocks it with a "PROOFLOCK Blocked" message.
   Click **Upload v3 fix** and resolve the pins.
   The drift goes to 0.00%, the gate clears, and the transition goes through.
   Click **Export certificate** to attach a SHA-256 approval certificate PNG.
6. **Strict Separation of Duties.**
   In the Inspector, turn on **Strict separation of duties**.
   The account that uploaded the proof can no longer approve it.
   The same check applies to manual approval and to the Rovo and MCP approve tool.
7. **Confluence Approved Proof macro.**
   In a Confluence page, type `/` and insert **PROOFLOCK Proof Card** (`prooflock-proof-card`).
   The card shows the live Publish Gate status, the Freeze-Magnet results, the SHA-256 stamp, and the audit chain status.
8. **Live MCP tool call.**
   The `rovo:mcp` module `prooflock-mcp` exposes 3 tools: `check-freeze-zones`, `audit-brand-guidelines`, and `approve-proof-cert`.
   In Rovo Chat, ask **ProofLock Auditor** "Is this campaign ready to publish?".
   From an MCP client that is connected to your Atlassian site, send this JSON-RPC request:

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
   In Rovo Chat, the agent reports this result in words as ALLOWED or BLOCKED.
   Each tool call adds an `MCP_TOOL_INVOKED` entry to the SHA-256 audit chain, also for refused calls.

## Verify the tests

Requirements: Node.js 24 and Google Chrome (the E2E tests use headless Chrome).

```bash
npm install
(cd static/light-table && npm install)
npm test
```

Expected result: `# tests 113` and `# pass 113`.

| Suite | Tests |
| :--- | ---: |
| `test/prooflock.test.mjs` (backend, gate, audit chain, Separation of Duties, tamper drill, paraphrase layer) | 58 |
| `test/adobe-uxp-plugin.test.mjs` | 20 |
| `test/figma-plugin.test.mjs` | 14 |
| `static/light-table/test/engines.test.mjs` (pixel diff, +/-2px alignment) | 12 |
| `test/rovo-mcp-skill.test.mjs` (Rovo agent, MCP, skill, zero-egress manifest) | 8 |
| `test/pdf-multipage.test.mjs` | 1 |
| **Total** | **113** |

## Honest boundaries

Raster PNG files with no text layer get no OCR.
For these files, the brand audit uses pasted copy.
The paraphrase layer is a fixed list of deterministic rules, not a language model.
Slack, Microsoft Teams, and Google Chat alerts come from your own Jira Automation rules, not from PROOFLOCK.
