# PROOFLOCK User Guide

Visual creative proofing for Jira Cloud.
This guide is for reviewers (Marketing, Legal, Brand, Finance), designers, external agencies, and Jira administrators.

A visual version of this guide with screenshots is in [`guide/index.html`](guide/index.html).
Open it directly in a browser; it needs no server and no internet connection.

---

## Contents

1. [What PROOFLOCK does](#1-what-prooflock-does)
2. [Quick Start: the 60-second Golden Demo](#2-quick-start-the-60-second-golden-demo)
3. [Where to find PROOFLOCK in Jira](#3-where-to-find-prooflock-in-jira)
4. [Visual review tools](#4-visual-review-tools)
5. [Legal Freeze-Magnets (Lock Boxes)](#5-legal-freeze-magnets-lock-boxes)
6. [Spatial comment pins, replies, and linked Jira tasks](#6-spatial-comment-pins-replies-and-linked-jira-tasks)
7. [ProofLock Rovo Auditor](#7-prooflock-rovo-auditor)
8. [Multi-page PDF proofing](#8-multi-page-pdf-proofing)
9. [Ecosystem Connector Hub (Connect tools)](#9-ecosystem-connector-hub-connect-tools)
10. [Slack, Microsoft Teams, and Google Chat alerts](#10-slack-microsoft-teams-and-google-chat-alerts)
11. [Export and attach a Verified Proof Certificate](#11-export-and-attach-a-verified-proof-certificate)
12. [Jira Admin guide](#12-jira-admin-guide)
13. [Troubleshooting](#13-troubleshooting)

---

## 1. What PROOFLOCK does

PROOFLOCK turns a Jira work item into a light-table for creative proofs (banners, ads, brochures, PDFs).

- Compare versions side by side with **Split**, **Onion**, and **Diff**.
- Lock legal copy, prices, and logos with **Legal Freeze-Magnets**.
  If a locked region changes by more than its tolerance, the **Publish Gate** blocks the work item.
- Drop **spatial pins** on the exact pixel that needs a change, reply in a thread, and turn a pin into a linked Jira task.
- Ask the **ProofLock Rovo Auditor** to check copy against your Confluence brand guidelines.
- Export a **Verified Proof Certificate** when everything is clear.

The Publish Gate is a native Jira workflow validator.
Nobody can move a blocked work item to Done, Publish, or Approve, from the board, the issue view, or the API.

![Light-Table showing a Freeze-Magnet violation](guide/assets/01-light-table-violation.png)

---

## 2. Quick Start: the 60-second Golden Demo

The Golden Demo creates a realistic campaign: the "NovaCard Pro" Q1 launch banner.
It contains a v1 baseline, a v2 agency edit with a shrunken FDIC disclaimer and a banned claim, and two Legal Freeze-Magnets.

1. Open **Apps -> PROOFLOCK Studio** in the Jira top navigation.
   You can also open any work item and use the **PROOFLOCK Gate** card in the right sidebar.
2. Click **Launch the NovaCard Pro demo** (Studio) or **Seed golden demo** (sidebar card).
   PROOFLOCK creates or uses a work item, attaches the v1 and v2 banners, and locks two regions:
   - **FDIC & APR Legal Disclaimer** (owner: Legal Compliance)
   - **Approved $59/mo Price Badge** (owner: Finance & Pricing)
3. Look at the canvas.
   The disclaimer Lock Box turns red with about **11.3% drift** (the allowed maximum is 1.5%).
   The price badge stays green at **0.0%**.
   The top bar shows **Blocked · 1 lock, 0 blockers**.
4. Click **Rovo audit**.
   Rovo pins the banned claim "Guaranteed 0% Forever" on the banner as a Compliance Blocker.
5. Open **Move** next to the status and choose **Done** (or Publish).
   Jira refuses the transition and PROOFLOCK shows **Transition blocked by the Publish Gate**.
6. Click **Upload v3 fix**.
   The fixed banner is attached, drift drops to **0.0%**, the Rovo pins from v2 are resolved automatically, and the gate shows **Publish gate cleared**.
7. Click **Export certificate**, then **Attach to Jira issue**.
8. Move the work item to Done.
   The transition now goes through.

---

## 3. Where to find PROOFLOCK in Jira

PROOFLOCK appears in four places.
All of them use the same data, so a change in one place shows everywhere.

| Location | How to open it | Best for |
|---|---|---|
| **PROOFLOCK Gate** card (right sidebar of a work item) | Always visible in the work item's right sidebar | Quick status: Cleared or Blocked, drift per Lock Box, open pins, **Rovo audit**, **Upload v3 fix** |
| **PROOFLOCK Light-Table** (inline in the work item) | In the work item, click the **Apps** button next to the title, then **PROOFLOCK Light-Table** | Reviewing one work item without leaving it |
| **PROOFLOCK Studio** (full screen) | **Apps -> PROOFLOCK Studio** in the top navigation | Full-size canvas, side-by-side inspector, campaign queue |
| **PROOFLOCK Studio** (project page) | Project sidebar -> **PROOFLOCK Studio** | The proof queue for one project |

In Studio and on the project page, PROOFLOCK first shows the **Creative proof queue**.
Each row shows the work item, its Jira status, the number of proofs, and a **Cleared** or **Blocked** badge.
Click **Open** to load the Light-Table, and use the back arrow to return to the queue.

### Light and Dark theme

PROOFLOCK follows your Jira theme automatically.
If you switch Jira between Light and Dark, the Light-Table switches with it, without a reload.

![PROOFLOCK in Jira Light Mode](guide/assets/05-light-mode.png)

---

## 4. Visual review tools

### Layout of the Light-Table

- **Top bar:** work item key, live Jira status with the **Move** menu, the Publish Gate badge, the canvas tools (**Inspect**, **Pin**, **Lock box**), **Upload proof** (1-click chunked upload supporting up to 3 MB PNG, JPG, WebP, GIF, or PDF past Forge's 500 KB invoke limit), **Rovo audit**, **Upload v3 fix** (demo only), **Export certificate**, and **Connect tools**.
- **Compare bar:** **Split**, **Onion**, **Diff**, the slider for the current mode, zoom controls, and **Fit to view**.
- **Canvas:** the proof with Lock Boxes and pins drawn on top.
- **Versions strip:** every proof attachment (v1, v2, v3, ...).
  Click a version to view it (filmstrip viewing is view-only; the Publish Gate always evaluates the latest proof).
  Click **Set base** to make it the baseline that Lock Boxes compare against.
- **Inspector (right):** **Publish gate**, **Freeze-Magnets**, **Pins**, and **Audit trail**.

### Split Curtain

**Split** shows the baseline on the left and the active version on the right.

- Drag the round handle on the divider to move the curtain.
- Or use the **Baseline / Active** slider in the compare bar.
- Double-click the handle to reset it to the middle.

### Onion Skin

**Onion** stacks the active version over the baseline.
Move the slider to change the opacity of the active layer (0-100%).
Use it to spot small shifts in position, size, or kerning.

### Pixel Diff Heatmap

**Diff** highlights every changed pixel in red over a dimmed copy of the proof.
Unchanged areas fade out, so edits are visible at a glance.

![Pixel Diff Heatmap mode](guide/assets/02-pixel-diff-heatmap.png)

### Cursor-anchored zoom and pan

- Hold **Ctrl** (Windows) or **Cmd** (Mac) and scroll to zoom from 50% to 250%.
  The point under your cursor stays in place.
- Use the **-** and **+** buttons, or **Fit to view** to reset.
- Above 100% zoom, drag the canvas in **Inspect** mode to pan.
- Pins and Lock Box labels keep the same on-screen size at every zoom level, so they stay readable.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `P` | Switch to the **Pin** tool |
| `L` | Switch to the **Lock box** tool |
| `Esc` | Back to **Inspect**; press again to clear the selected pin or Lock Box |
| `Ctrl` / `Cmd` + scroll | Zoom in or out at the cursor |
| Drag (zoom above 100%, Inspect) | Pan the canvas |
| Double-click the proof | Drop a pin at that spot |
| Double-click the Split handle | Reset the curtain to 50% |
| `Enter` (Lock Box label field) | Save the new Lock Box |
| `Ctrl` / `Cmd` + `Enter` (pin comment) | Save the new pin |
| `Enter` (reply field) | Send the reply |

Single-letter shortcuts do not fire while you type in a text field or while a dialog is open.

---

## 5. Legal Freeze-Magnets (Lock Boxes)

A Freeze-Magnet (also called a Lock Box) is a rectangle on the proof whose pixels must not change between the baseline and the active version.
Use them for legal disclaimers, prices, rates, logos, and any approved copy.

### Draw a Freeze-Magnet

1. Press `L`, choose **Lock box** in the top bar, or click **Draw** in the **Freeze-Magnets** section.
2. Drag a rectangle over the region on the canvas.
3. Type a **Label** (for example, "FDIC disclaimer" or "$59/mo price badge") and save.

PROOFLOCK compares the region immediately and shows the drift.

### Move and resize

1. In **Inspect** mode, click a Lock Box to select it.
   A blue outline and a resize handle (bottom-right corner) appear.
2. Drag the box to move it, or drag the handle to resize it.
3. Release the mouse.
   PROOFLOCK compares the new region again and saves it.

A box cannot be smaller than 2% of the proof on either side, and it cannot leave the proof.
If the save fails, the box goes back to its previous position and an error message appears.

### Drift and tolerance

- **Drift** is the percentage of pixels inside the box that changed between the baseline and the active version.
- **Tolerance** is the maximum allowed drift.
  The default is **1.5%**, which absorbs compression noise but catches real edits.
- A box is **violated** (red, with a warning icon) when drift is above tolerance.
  It is **verified** (green, with a lock icon) when drift is at or below tolerance.

Each card in the **Freeze-Magnets** section shows the drift, the tolerance, and the owner, for example "Drift 11.27% of 1.5% allowed · Legal Compliance".
On a violated box, click **Create fix ticket** to open a linked Jira task for the owner.
To remove a box, click the trash icon on its card.

### How the Publish Gate blocks a work item

PROOFLOCK calculates the gate every time a proof, Lock Box, or pin changes.
The gate is **Blocked** when any of these is true:

- One or more Freeze-Magnets are violated.
- One or more **Blocker** pins are open.
- A new attachment has arrived and PROOFLOCK has not verified it yet.

The result is written to the work item's `prooflock` issue property.
The **PROOFLOCK Publish Gate** workflow validator reads this property and refuses the transition while the gate is blocked.
The Jira error message is: "PROOFLOCK Blocked: fix Freeze-Magnet violations and blocker pins before publishing."

Inside the Light-Table, the **Move** menu also checks the gate before it calls Jira.
Transitions to a Done-category status, or with "approve", "publish", "done", or "complete" in their name, are refused and a banner explains why.

---

## 6. Spatial comment pins, replies, and linked Jira tasks

### Add a pin

1. Press `P` (or choose **Pin**), then click the proof.
   You can also double-click the proof in **Inspect** mode.
2. Enter a **Title** and a **Comment**.
3. Choose a **Severity**:
   - **Info**: a note or question.
   - **Change**: a requested edit.
   - **Blocker**: a compliance problem.
     Open Blocker pins block the Publish Gate.
4. Click **Save pin**.

Pins from the Rovo Auditor show a violet sparkle icon and the **Rovo** tag.

### Reply in a thread

1. Click a pin on the canvas or its card in the **Pins** section.
   The card expands into a thread.
2. Type in **Write a reply…** and click **Reply**.

Every reply shows the author and time, and is recorded in the **Audit trail**.

### Resolve, reopen, delete

- Click the check icon on a pin card to **Resolve** it; click it again to **Reopen** it.
- Click the trash icon to delete the pin.

### Turn a pin into a linked Jira task

1. On the pin card, click **Create Jira task**.
2. PROOFLOCK creates a task in the same project with the pin text and a link back to the proof work item.
3. The pin shows a status chip, for example **MKT-2 · To Do**.

The status chip is live.
When someone moves the linked task to In Progress or Done, the chip updates the next time the Light-Table loads.

![Selected pin with replies and a linked Jira task](guide/assets/03-pin-thread-linked-task.png)

---

## 7. ProofLock Rovo Auditor

The ProofLock Auditor is a Rovo agent that audits proofs against your brand guidelines and the Freeze-Magnets.

### Run an audit from the Light-Table

Click **Rovo audit** in the top bar or in the sidebar card.
Each finding becomes a pin on the exact text that broke a rule.
Automated copy auditing works on PDFs, Figma frames, Photoshop documents, and JSON `copyBlocks`.
Plain raster PNG or JPG uploads without a text layer report that no text layer is present instead of faking OCR.

### Ask in Rovo Chat

Open Rovo Chat, choose **ProofLock Auditor**, and ask in plain language.
Always include the work item key.

```text
Check if MKT-1 passes all Legal Freeze-Magnets.
```

```text
Audit the latest banner on MKT-1 against our Brand Guidelines.
```

```text
Is MKT-1 ready to publish?
```

```text
Approve the proof on MKT-1 if there are no violations or blocker pins.
```

The agent reports exact drift percentages, the names of violated Lock Boxes, the offending claims, and a clear **ALLOWED** or **BLOCKED** answer.
It approves only when there are zero violations and zero open blocker pins.

### Reusable actions for other Rovo agents

PROOFLOCK publishes three Rovo actions that any agent in your site can use.
Each action takes one input, `issueKey` (for example `MKT-12`).

| Action | What it does |
|---|---|
| **Check Legal Freeze-Magnets** (`check-freeze-zones`) | Returns drift per Lock Box, open blocker pins, and ALLOWED or BLOCKED |
| **Audit Brand Guidelines** (`audit-brand-guidelines`) | Checks proof copy against the brand rules and pins every finding |
| **Approve Proof Gate** (`approve-proof-cert`) | Verifies zero violations and zero open blocker pins, records a verified approval timestamp, and unlocks the gate |

To use them in your own agent, open **Rovo -> Agents -> Create agent**, go to **Actions**, and add the PROOFLOCK actions.

### ProofLock MCP (`rovo:mcp`)

**ProofLock MCP** (key `prooflock-mcp`) exposes `check-freeze-zones`, `audit-brand-guidelines`, and `approve-proof-cert` as Model Context Protocol (MCP) tools.
External MCP-compatible AI clients and Atlassian Rovo MCP workflows pass an `issueKey` to inspect Legal Freeze-Magnets, audit Confluence brand guidelines, and approve cleared proofs.
Every MCP call runs the same deterministic checks as the Light-Table.

### Proof Compliance Audit Skill (`rovo:skill`)

The `proof-compliance-audit` skill (key `prooflock-audit-skill`, directory `skills/proof-compliance-audit`, file `SKILL.md`) is wired to `prooflock-auditor` and packages deterministic step-by-step creative compliance instructions bound to those same three tools.
It enforces the audit sequence: check Freeze-Magnets first, audit copy against brand guidelines second, and call `approve-proof-cert` to record a verified approval timestamp only when zero violations and zero open blocker pins remain.
Together with **ProofLock Auditor** (`rovo:agent`) and **ProofLock MCP** (`rovo:mcp`), it completes PROOFLOCK's Rovo trifecta.

### Confluence brand guidelines format

Install PROOFLOCK on both **Jira and Confluence** to enable automatic Confluence Brand Guidelines reading and seeding.
When Confluence is not connected, the auditor falls back to the built-in universal rules below.

The auditor reads the first Confluence page whose title contains "brand", "guideline", "compliance", "marketing", "legal", or "policy".
To create a ready-made page, open **Connect tools -> Brand guide** and click **Seed Confluence brand guidelines**.
If the page already exists, nothing changes.

To add your own banned phrases, put one line like this on the page:

```text
BANNED: Guaranteed, Risk-free, Lowest rate ever, No credit check
```

Separate terms with commas and end the line with a period or a new line.

These built-in rules always apply, with or without Confluence:

| Rule | Severity | Example trigger |
|---|---|---|
| No Unsubstantiated Guarantees | Blocker | "guaranteed", "zero risk", "0% forever" |
| Mandatory APR & FDIC Disclosure | Blocker | No "Member FDIC" or "variable APR" anywhere in the copy |
| Approved Q1 Pro Tier Price ($59/mo) | Blocker | "$49/mo" or "$39/mo" |
| Disclaimer legibility | Blocker | Disclaimer, APR, FDIC, or terms text smaller than 11 px (when the font size is known, for example from Figma or Photoshop) |

If Confluence is not available, the audit uses the built-in rules and says so in the result.

---

## 8. Multi-page PDF proofing

Any tool that exports PDF works with PROOFLOCK, including Google Docs, Microsoft Word, PowerPoint, Canva, and Adobe InDesign.

1. Export the document as PDF.
2. Attach the PDF to the work item (or push it with the agency drop-in, see section 9).
3. Open the Light-Table.
   PROOFLOCK renders the PDF in your browser.
   Core proofing, pixel-diff math, PDF rendering, and Jira workflow gating run inside Jira Cloud and your browser with zero external backend servers.
4. Use the page control in the compare bar (**Page 1 of N**, with previous and next buttons) to move between pages.

PROOFLOCK extracts the text of each page with its position, so **Rovo audit** can pin findings on the right line.
Freeze-Magnets, pins, Split, Onion, and Diff work on PDF pages the same way as on images.

Tips:

- Export each version at the same page size, so Lock Boxes line up across versions.
- Use "PDF (high quality print)" or a similar preset; very low resolutions can add drift from compression.

---

## 9. Ecosystem Connector Hub (Connect tools)

Click **Connect tools** in the Light-Table top bar to open the Ecosystem Connector Hub.
It has 5 tabs:

| Tab | Who uses it | What it does |
|---|---|---|
| **Design plugins** | Designers | Figma Plugin and Adobe Photoshop UXP Plugin push frames and artboards into the work item. |
| **Cloud & automation** | Ops, marketing ops, CI owners | Cloud storage, no-code, and CI tools push raw file bytes with one HTTP POST. |
| **Chat alerts** | Team leads | Live Slack, Microsoft Teams, and Google Chat webhook alerts, plus a native Jira Automation recipe. |
| **Agency drop-in** | External agencies, build scripts | A ready-made `curl` command to push files without a Jira seat. |
| **Brand guide** | Jira or Confluence admins | Seeds the Confluence brand guidelines page that the Rovo audit reads. |

![Ecosystem Connector Hub, Cloud & automation tab](guide/assets/04-connect-tools.png)

All inbound integrations push files **into** Jira through PROOFLOCK's inbound Forge webtrigger.
Each work item has its own secret **ingest token**, which is issued only after checking the user's `CREATE_ATTACHMENTS` permission.
The webtrigger verifies that per-issue Bearer token before accepting any file.
The person who pushes needs the URL and the token, but no Jira seat.
The limit is **3 MB** per file.

### Find the credentials

1. Open the Light-Table on the target work item.
2. Click **Connect tools**.
   The **Design plugins** tab shows:
   - **Web trigger URL**
   - **Issue key**
   - **Ingest token** (masked; click the eye icon to show it)
3. Use the copy buttons next to each field.

### Design plugins: Figma Plugin

1. In **Figma Desktop**, open **Plugins -> Development -> Import plugin from manifest…**.
2. Select `figma-plugin/manifest.json` from the PROOFLOCK repository.
3. Select a Frame, Component, or Group.
4. Run **PROOFLOCK - Send Frame to Jira** and paste the URL, issue key, and token.
   The plugin remembers them.
5. Click **Send Selected Frame to Jira**.

The plugin sends a PNG (up to 960 px wide) and every visible text layer with its position and font size.
The frame appears as a new version in the Light-Table, every Freeze-Magnet is checked again, and the plugin shows the gate result (**CLEARED** or **BLOCKED**).

### Design plugins: Adobe Photoshop UXP Plugin

In **Connect tools -> Design plugins**, select **Adobe Photoshop UXP** to see these steps in the app.

1. Install **Adobe UXP Developer Tool** from Creative Cloud and start **Photoshop 2023 (24.0) or newer**.
2. In the UXP Developer Tool, click **Add Plugin** and select `adobe-uxp-plugin/manifest.json` from the PROOFLOCK repository.
3. In the plugin row, click **Actions -> Load**.
   Photoshop opens the **PROOFLOCK - Send to Jira** panel (also under **Plugins -> PROOFLOCK - Send to Jira**).
4. Paste the URL, issue key, and token.
   The panel remembers them.
5. Open a document and click **Send Active Document to Jira**.

The panel exports the document as a PNG (documents wider than 960 px are downscaled on a temporary copy) and sends every visible text layer with its position and font size.
Hidden layers and hidden groups are skipped.
Disclaimer text below 11 px becomes a Compliance Blocker, the same as with Figma.
The panel shows the gate result (**CLEARED** or **BLOCKED**).

The plugin can only connect to `https://*.atlassian-dev.net` (Forge web triggers).

### Cloud & automation: Raw Binary HTTP POST

Cloud storage, no-code, and CI tools push a file with one HTTP POST and no OAuth.
The body is the raw file bytes; there is no base64 step.
Metadata goes in headers:

| Header | Value |
|---|---|
| `Content-Type` | `image/png` or `application/pdf` (must match the file) |
| `Authorization` | `Bearer <ingest token>` |
| `X-ProofLock-Issue` | The work item key, for example `MKT-1` |
| `X-ProofLock-Filename` | The file name shown in the Light-Table, for example `banner_v2.png` |
| `X-ProofLock-Source` | The tool name shown in the audit trail, for example `zapier` |

The limit is 3 MB per file.
Open **Connect tools -> Cloud & automation** and copy the **HTTP request configuration** or the **Binary curl** command:

```bash
curl -sS -X POST "<web trigger URL>" \
  -H "Authorization: Bearer <ingest token>" \
  -H "X-ProofLock-Issue: MKT-1" \
  -H "X-ProofLock-Filename: banner_v2.png" \
  -H "X-ProofLock-Source: cli" \
  -H "Content-Type: image/png" \
  --data-binary @banner_v2.png
```

Point the HTTP or webhook step of any of these tools at the request:

| Category | Tools |
|---|---|
| Cloud storage | Dropbox, Box, Google Drive, SharePoint / OneDrive |
| Design | Canva |
| No-code automation | Zapier, Make.com, n8n, Microsoft Power Automate |
| CI / CD | GitHub Actions, Bitbucket Pipelines |

A typical flow: "When a file is added to the *Approved Drafts* folder, POST it to PROOFLOCK."
The file appears as a new version, and every Freeze-Magnet is checked again.

### Agency drop-in with curl (agencies, build scripts)

Open **Connect tools -> Agency drop-in** and copy the ready-made command.
This JSON form can also send copy text, so the Rovo audit can check it with the file:

```bash
FILE=./banner.png   # any .png, .jpg, .webp or .pdf up to 3 MB
COPY_BLOCKS='[]'    # optional: '[{"text":"Only $59/mo","xPct":12,"yPct":80}]'

printf '{"issueKey":"%s","filename":"%s","source":"Agency CLI","copyBlocks":%s,"base64Data":"%s"}' \
  "MKT-1" "$(basename "$FILE")" "$COPY_BLOCKS" "$(base64 < "$FILE" | tr -d '\n')" \
| curl -sS -X POST "<web trigger URL>" \
    -H "Authorization: Bearer <ingest token>" \
    -H "Content-Type: application/json" \
    --data-binary @-
```

- The file type comes from the file extension.
- The limit is 3 MB per file.
- For a file without copy text, the raw binary command above is simpler.
- The copied command contains the real token.
  Treat it like a password.

### Rotate the token

Rotate the token when an agency engagement ends or when a token may have leaked.

1. Open **Connect tools -> Design plugins**.
2. Click **Rotate**, then **Confirm rotate**.
3. Send the new token to the people and tools that still need access (design plugins, automations, scripts).

The old token stops working immediately.

---

## 10. Slack, Microsoft Teams, and Google Chat alerts

Open **Connect tools -> Chat alerts**.
There are 2 options.

### Option A: Live webhook alerts (direct from PROOFLOCK)

PROOFLOCK posts directly to a **Slack**, **Microsoft Teams**, or **Google Chat** incoming webhook, per Jira project.

1. Create an incoming webhook in your chat tool:
   - **Slack:** an Incoming Webhook (`https://hooks.slack.com/services/...`).
   - **Microsoft Teams:** an Incoming Webhook or Workflows webhook (`*.webhook.office.com` or `*.logic.azure.com`).
   - **Google Chat:** a space webhook (`https://chat.googleapis.com/v1/spaces/.../messages?key=...&token=...`).
2. Paste the URL in **Webhook URL** and click **Save**.
   PROOFLOCK detects the provider from the URL.
3. Make sure **Send alerts** is on.
4. Click **Send test alert** to check the connection.

How alerts behave:

- Alerts go out only when a **new** problem appears (clean to blocked, or a different set of violations), so the same problem never spams the channel.
- Slack messages use Block Kit, Teams messages use an Adaptive Card, and Google Chat messages use a Cards v2 card.
  All include the work item, the gate summary, the violated Lock Boxes, and a link back to Jira.
- Allowed hosts are `hooks.slack.com`, `*.webhook.office.com`, `*.logic.azure.com`, and `chat.googleapis.com` only.
- The webhook URL is stored as an encrypted secret and is never sent back to the browser; the UI shows a masked version.
- Only users with **Edit Issues** or **Administer Projects** permission in the project can change the webhook or send a test alert.
- A webhook failure never blocks or undoes a save.
- To stop alerts, turn off **Send alerts**, or click **Remove** twice to delete the webhook.

### Option B: Native Jira Automation (no webhook)

PROOFLOCK writes the gate result to the `prooflock` issue property, so a native Jira Automation rule can alert a channel.
The exact recipe is under the live webhook settings in **Connect tools -> Chat alerts**, with copy buttons for each value.

In **Project settings -> Automation -> Create rule**:

1. **When:** `Field value changed`, field `Attachment`.
   Alternative: `Work item transitioned`, to alert on gated transitions.
2. **Then:** `Re-fetch work item data`.
   This waits for PROOFLOCK to write the new gate result.
3. **If:** Smart values condition `{{issue.properties.prooflock.allowed}}` equals `false`.
4. **Then:** `Send Slack message`, `Send Microsoft Teams message`, or `Send web request` (Google Chat) with:

```text
PROOFLOCK blocked {{issue.key}}: {{issue.properties.prooflock.summary}}
```

---

## 11. Export and attach a Verified Proof Certificate

When the gate shows **Publish gate cleared**, you can export a certificate as proof of approval.

1. Click **Export certificate** in the top bar.
   The button is disabled while the gate is blocked; hover over it to see why.
2. A preview opens.
   It shows the **Work item**, the number of **Verified Freeze-Magnets**, the **SHA-256** hash, the **named Jira user**, and the exact **Timestamp** stamped into the image.
   Nothing is uploaded yet.
3. Choose:
   - **Attach to Jira issue** to add the PNG to the work item's attachments.
   - **Download PNG** to save `PROOFLOCK_CERTIFICATE_<issueKey>.png` on your computer.

The certificate is the active proof with every verified Lock Box outlined in green (labelled "LOCKED OK" with its drift), plus a footer stamp: **PROOFLOCK VERIFIED CERTIFICATE**, the work item key, the asset name, the number of Lock Boxes verified, the SHA-256 hash, the approving Jira user, and the UTC timestamp.

![Verified Proof Certificate](guide/assets/06-verified-certificate.png)

---

## 12. Jira Admin guide

### Install

```bash
forge deploy --non-interactive -e production
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment production
forge install --non-interactive --site <your-site>.atlassian.net --product confluence --environment production
```

Install on both **Jira and Confluence** to enable automatic Confluence Brand Guidelines reading and seeding (PROOFLOCK falls back to built-in universal rules when Confluence is not connected).

PROOFLOCK requests these exact 7 scopes in `manifest.yml`:

| Scope | Why |
|---|---|
| `read:jira-work`, `write:jira-work` | Read proofs and attachments, write the `prooflock` issue property, create linked tasks, run transitions |
| `read:jira-user` | Show author names on pins, replies, and Verified Proof Certificates |
| `storage:app` | Store Lock Boxes, pins, audit trail, ingest tokens, and encrypted webhook secrets |
| `read:page:confluence`, `write:page:confluence`, `read:space:confluence` | Read brand guidelines and seed the brand guide page |

When a new version of the app adds scopes or outbound hosts, run the install command again with `--upgrade` and approve the change.

Core proofing, pixel-diff math, PDF rendering, and Jira workflow gating run inside Jira Cloud and the user's browser with zero external backend servers.
Optional chat alert webhooks egress only to allowlisted hosts: `hooks.slack.com`, `*.webhook.office.com`, `*.logic.azure.com`, and `chat.googleapis.com`.
The inbound Forge webtrigger accepts proofs from Figma, Adobe Photoshop UXP, and automation tools without adding outbound hosts.

### Attach the PROOFLOCK Publish Gate validator (company-managed projects)

1. Go to **Settings (gear) -> Work items -> Workflows**.
2. Find the workflow your creative project uses and click **Edit**.
3. Select the transition that publishes or approves work (for example **Publish**, **Approve**, or the transition into **Done**).
4. Open **Rules** (or **Validators** in the old editor) and click **Add rule** / **Add validator**.
5. Choose **PROOFLOCK Publish Gate** and save.
6. Click **Update workflow** (or **Publish draft**).
7. Repeat for every transition that should be gated.

The validator expression is:

```text
issue.properties['prooflock'] == null || issue.properties['prooflock'].allowed == true
```

Work items that have never used PROOFLOCK have no property, so they are not blocked.

### Team-managed projects

Team-managed workflows do not support Forge validators.
The in-app **Move** menu still refuses gated transitions, and you can use a Jira Automation rule to move items back if the gate is blocked.
For hard enforcement, use a company-managed project.

### Audit trail

Every important event is logged in the **Audit trail** section of the Light-Table (most recent first, last 30 entries): seeding, new versions, Lock Box changes, pin replies, Rovo audits, certificates, and transitions.
When a new attachment is added to a work item, PROOFLOCK locks the gate until the Lock Boxes are verified against it.

---

## 13. Troubleshooting

| Problem | Cause and fix |
|---|---|
| I cannot see the Light-Table inside the work item | Jira hides app panels until opened. Click **Apps** next to the title and choose **PROOFLOCK Light-Table**, or use the **PROOFLOCK Gate** sidebar card. |
| The transition to Done is not blocked | The **PROOFLOCK Publish Gate** validator is not on that transition. See section 12. |
| The transition is blocked but I fixed everything | Check the **Publish gate** card. Open blocker pins also block; resolve them. After a new upload, wait for the Lock Boxes to verify (the gate shows "pending verification" until then). |
| A Lock Box shows small drift on an unchanged area | Export versions at the same size and quality. Small compression noise is absorbed by the 1.5% tolerance; move or resize the box to cover only the locked content. |
| **Rovo audit** says nothing was audited | The proof has no text layer. Use the Figma Plugin, the Adobe Photoshop UXP Plugin, or a PDF export, which include text positions. |
| The audit uses "Built-in NovaCard Brand & Compliance Rules" | No matching Confluence page was found or Confluence is not available. Open **Connect tools -> Brand guide** and seed the page. |
| A design plugin, automation, or curl returns 401 | The token is wrong or was rotated. Copy a fresh token from **Connect tools -> Design plugins**. |
| A design plugin, automation, or curl returns a size error | The file is above 3 MB. Export at a lower resolution. |
| A PDF does not render | Make sure the file ends in `.pdf` and is not password-protected. Reload the Light-Table. |
| **Export certificate** is disabled | The gate is blocked. Hover over the button to see the reason. |
| The screen shows "Something went wrong" with a **Reload** button | A display error occurred. Your proofs, pins, and Lock Boxes are safe in Jira. Click **Reload**. |
| Slack, Teams, or Google Chat alerts do not arrive | For live webhooks, make sure the URL host is allowed and **Send alerts** is on, then send a test alert. For Automation, check the rule's audit log. |
| A raw binary POST returns 400 | Set `Content-Type` to `image/png` or `application/pdf` to match the file, and send `X-ProofLock-Issue` and `X-ProofLock-Filename`. |

For logs, an admin can run:

```bash
forge logs -e production --since 15m
```
