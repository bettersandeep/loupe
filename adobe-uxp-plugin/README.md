# PROOFLOCK - Send to Jira (Adobe Photoshop UXP Plugin)

Send the active Photoshop document to a Jira issue through your PROOFLOCK Forge Web Trigger.
The panel exports a PNG and every visible text layer, so **ProofLock Rovo Auditor** can run brand and legal checks at once.

## 4-Step Setup with Adobe UXP Developer Tool (UDT)

1. Open **Adobe UXP Developer Tool** (install it from Creative Cloud) and start **Photoshop 2023 (24.0) or newer**.
2. In UDT, click **Add Plugin** and select [`adobe-uxp-plugin/manifest.json`](./manifest.json) from this repository.
3. In the plugin row, click **Actions -> Load**. Photoshop opens the **PROOFLOCK - Send to Jira** panel (also under **Plugins -> PROOFLOCK - Send to Jira**).
4. In Jira, open PROOFLOCK on your issue, click **Connect tools**, and copy the **Web Trigger URL**, **Issue Key**, and **Ingest Token** into the panel. Open a document and click **Send Active Document to Jira**.

The panel saves the three values in `localStorage`, so you paste them only once.

## What Happens on Send

- Exports the flattened document as PNG to the plugin temporary folder. Documents wider than 960px are downscaled on a temporary copy to stay under the 3 MB ingest limit.
- Walks all visible text layers (hidden layers and hidden groups are skipped) and sends `{ text, fontSize, xPct, yPct }` relative to the document size.
- Shows the Jira Publish Gate result: **`CLEARED`** or **`BLOCKED`**, with the Lock Box drift violation count and open blocker pin count.

## Permissions

- `network.domains`: only `https://*.atlassian-dev.net` (Forge Web Triggers).
- `localFileSystem: "plugin"`: only for the temporary PNG export.

## Note

`fontSize` comes from `textItem.characterStyle.size`, which Photoshop reports in points.
At 72 ppi, points and pixels are equal.
