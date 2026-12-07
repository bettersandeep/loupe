# PROOFLOCK - Send Frame to Jira (Figma Plugin)

Zero-egress inbound creative proofing bridge for **PROOFLOCK**. Designers push a selected Figma Frame/Component/Group - including a ~960px PNG export and all visible `TEXT` layer coordinates - directly into a Jira issue via your Forge Web Trigger without granting PROOFLOCK any outbound internet access. Note: the Forge webtrigger returns a dynamic response, so `forge eligibility` flags the app as not eligible for Runs on Atlassian (`HAS_EGRESS_WEBTRIGGER_MODULE`).

## 4-Step Setup in Figma Desktop

1. Open **Figma Desktop** and navigate to **Plugins → Development → Import plugin from manifest…**.
2. Select [`figma-plugin/manifest.json`](./manifest.json) from this repository.
3. In Jira, open the **PROOFLOCK Light-Table** panel on your target issue and copy the **Web Trigger URL**, **Issue Key**, and per-issue **Ingest Token**.
4. Select any Frame, Component, or Group in Figma, run **PROOFLOCK - Send Frame to Jira**, paste your credentials (saved automatically via `figma.clientStorage`), and click **Send Selected Frame to Jira**.

## What Happens on Send

- Exports the selected frame as PNG (`SCALE: 1`, or capped to `WIDTH: 960` for large frames to stay well under the 4.5 MB limit).
- Walks all visible child `TEXT` layers and extracts `{ text, fontSize, xPct, yPct }` relative to the frame bounding box so **ProofLock Rovo Auditor** can immediately run brand compliance checks.
- Displays the live Jira Publish Gate status (**`CLEARED`** or **`BLOCKED`**) inside Figma.
