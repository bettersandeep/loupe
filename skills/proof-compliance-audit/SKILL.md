---
name: proof-compliance-audit
description: Check Legal Freeze-Magnets, audit creative copy against Confluence Brand Guidelines, and clear the Jira Publish Gate only when zero violations and zero open blocker pins remain.
allowed-tools: check-freeze-zones audit-brand-guidelines approve-proof-cert
---

# Proof Compliance Audit

Run this procedure whenever a user asks to verify a Jira creative proof, audit brand copy, or approve a Jira Publish Gate.

## Procedure

1. Identify the target Jira issue key (for example `MKT-12`). If the key is missing, ask the user for it before calling any tool.
2. Call `check-freeze-zones` with `issueKey` to verify every pixel-locked Legal Freeze-Magnet and inspect open compliance blocker pins.
3. Call `audit-brand-guidelines` with `issueKey` to compare creative copy against Confluence Brand Guidelines and place spatial pins on violations.
4. Review both tool outputs carefully:
   - List each violated Freeze-Magnet lock box by name with its exact pixel drift percentage and tolerance.
   - List each offending brand claim and open blocker pin.
   - State the current gate status explicitly as `ALLOWED` or `BLOCKED`.
5. Call `approve-proof-cert` ONLY when ALL of the following conditions hold:
   - The user explicitly asks to approve or clear the publish gate.
   - Zero Freeze-Magnet violations remain.
   - Zero brand compliance violations or open blocker pins remain.
6. If any violation or open blocker pin remains, refuse approval, report `BLOCKED`, and state the exact items the team must fix before re-auditing.
