# Loupe Privacy Policy

Last updated: 2026-12-22

This policy covers the Loupe app for Jira Cloud and Confluence Cloud.
Loupe runs on Atlassian Forge.
Loupe was previously named PROOFLOCK. Internal storage keys still use that name.

## Summary

Loupe runs only on Atlassian infrastructure.
The app makes no outbound network calls to third-party servers.
`manifest.yml` has no `permissions.external` section.
Loupe has no sub-processors other than Atlassian.
We do not sell, share, or rent customer data.
We do not use customer data to train AI models.

## Where the app runs

Backend functions run on Atlassian Forge (Node.js 24, arm64).
The user interface is Forge Custom UI. It runs in the user's browser inside Jira or Confluence.
Pixel diff, PDF rendering, OCR, and certificate image generation run in the browser.
Alerts to Slack, Microsoft Teams, or Google Chat are optional.
You set them up in your own Jira Automation rules.
Loupe does not send these alerts.

## Data we store

Loupe stores data only in Forge Key-Value Storage (`@forge/kvs`) and in Jira and Confluence.

| Storage key or location | Contents |
| :--- | :--- |
| `proof:<issueKey>` | Lock Box (Freeze-Magnet) coordinates, pixel drift results, review pins and comments, the SHA-256 hash-chained audit log, the uploader account ID, and approval data. |
| `copy:<issueKey>:<attachmentId>` | Text and text positions from a proof file (PDF text layer, OCR result, Figma or Photoshop text layers). |
| `project_index:<projectKey>` | A list of proofs in a project for the project queue and the Confluence macro. |
| `sod_policy:<projectKey>` | The Separation of Duties setting for a project. |
| `ingest_token:<issueKey>` | The ingest token for one issue, stored with `kvs.setSecret()`. |
| `ingest_config:<issueKey>` | The account ID of the user who created the ingest token, and the time. Ingested proofs are attributed to this account for Separation of Duties. |
| `upload_chunk:<issueKey>:<uploadId>:<chunkIndex>` | Temporary base64 parts of a proof file or certificate image that is too large for one request. The app deletes all parts of an upload when it joins them, and also when the upload fails. Parts of an upload that the browser abandons before the last request stay until the app is uninstalled. |
| Jira issue property `prooflock` | The current Publish Gate result, used by the workflow validator. |
| Jira attachments | Proof files and exported approval certificates. |
| Confluence pages | The optional Brand Guidelines page that the demo can create. |

## Personal data

Loupe stores Atlassian account IDs and display names in review pins and audit entries.
It also stores the account ID of the uploader, the approver, and the ingest token creator.
It uses account IDs to enforce Separation of Duties.
Loupe does not store email addresses, passwords, phone numbers, or payment data.

## Permissions

Loupe asks for 7 scopes.

| Scope | Reason |
| :--- | :--- |
| `read:jira-work` | Read issues, attachments, and proof files. |
| `write:jira-work` | Create demo issues, add certificate attachments, and set the `prooflock` issue property. |
| `read:jira-user` | Read the account ID of the approver for Separation of Duties. |
| `storage:app` | Store proof records in Forge Key-Value Storage. |
| `read:page:confluence` | Read the Brand Guidelines page for the brand audit. |
| `write:page:confluence` | Create the demo Brand Guidelines page. |
| `read:space:confluence` | Find a Confluence space for the Brand Guidelines page. |

Interactive resolvers run as the user and check Jira permissions.

## Inbound uploads

The Figma plugin, the Photoshop UXP plugin, and scripts can send proofs to one Forge web trigger (`prooflock-ingest-hook`).
Each request must include a random 192-bit token for one issue.
The token goes in the `Authorization: Bearer` header, in the `X-ProofLock-Token` header, or in the JSON body.
Before the token check, the app reads only the token and the issue key.
It compares SHA-256 digests of the two tokens in constant time.
The app decodes and validates the file only after the token is correct.
A request with a wrong token gets HTTP 401 and changes no data.
Tokens do not expire.
A new token replaces the old one at once.
Only a user with the Jira "Create attachments" permission can get or replace a token.
The web trigger accepts files of 3 MB or less and checks the file type from its first bytes.

## Security

Atlassian Cloud encrypts data in transit with TLS.
Forge storage encrypts data at rest and keeps each tenant separate.
Each audit entry includes the SHA-256 hash of the entry before it, so an edit to history is detected.

## Data residency

Loupe data stays in Forge storage and in your Jira and Confluence site.
It follows the Atlassian data residency of your site.

## Retention and deletion

Loupe keeps data while the app is installed on your site.
When you uninstall the app, Atlassian removes its Forge storage data under the Forge data retention rules.
Attachments, issue properties, and Confluence pages stay in your site until you delete them.
To ask us to delete data, or to use your rights under GDPR or CCPA, write to the address below.
We reply in 30 days or less.

## Breach notification

If we learn of a security breach that affects your data, we tell you in 72 hours or less.

## Changes

We put changes to this policy in this file and update the date at the top.

## Contact

Email: privacy@bettersandeep.com
Issues: https://github.com/bettersandeep/prooflock/issues
