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
Loupe makes zero outbound network calls and declares no `permissions.external` hosts or external web triggers.

## Data we store

Loupe stores data only in Forge Key-Value Storage (`@forge/kvs`) and in Jira and Confluence.

| Storage key or location | Contents |
| :--- | :--- |
| `proof:<issueKey>` | Lock Box coordinates, pixel drift results, review pins and comments, the SHA-256 hash-chained audit log, the uploader account ID, and approval data. |
| `copy:<issueKey>:<attachmentId>` | Text and text positions from a proof file (PDF text layer or in-browser WASM OCR result). |
| `project_index:<projectKey>` | A list of proofs in a project for the project queue and the Confluence macro. |
| `lockbox_templates:<projectKey>` | Reusable project Lock Box templates and creator display name. |
| `sod_policy:<projectKey>` | The Separation of Duties setting for a project. |
| `certificate_signing_key` | Tenant Ed25519 signing key pair stored with `kvs.setSecret()` for offline-verifiable approval certificates. |
| `upload_chunk:<issueKey>:<uploadId>:<chunkIndex>` | Temporary base64 parts of a proof file or certificate image that is too large for one request. The app deletes all parts of an upload when it joins them, and also when the upload fails. Parts of an upload that the browser abandons before the last request stay until the app is uninstalled. |
| Jira issue property `prooflock` | Cached gate status label read by `jira:issueContext` (`getIssueContextProperties`) to render the collapsed sidebar badge. The workflow validator reads Forge KVS directly and never trusts this property. |
| Jira attachments | Proof files and exported approval certificates. |
| Confluence pages | The optional Brand Guidelines page that the demo can create. |

## Personal data

Loupe stores Atlassian account IDs and display names in review pins and audit entries.
It also stores the account ID of the uploader and approver.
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

## Zero external egress

Loupe runs 100% inside Atlassian Cloud (`Runs on Atlassian` eligible).
It has no external servers, no outbound fetch permissions, and no inbound web triggers.
All proof uploads flow through authenticated Jira attachments inside your Atlassian tenant.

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
Issues: https://github.com/bettersandeep/loupe/issues
