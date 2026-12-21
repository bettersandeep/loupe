# Loupe Support

## Contact

Email: support@bettersandeep.com
Bugs and feature requests: https://github.com/bettersandeep/prooflock/issues
Security issues: email only, not public issues.

## Response times

| Type | First reply |
| :--- | :--- |
| Critical (the app does not load, or the Publish Gate blocks every transition) | 1 business day or less |
| Other questions and bugs | 2 business days or less |

Support hours: Monday to Friday, 09:00 to 18:00 IST (UTC+5:30).

## Supported products

Jira Cloud (company-managed and team-managed projects).
Confluence Cloud.
Browsers: current versions of Chrome, Firefox, Safari, and Edge.

## Report a bug

1. Open https://github.com/bettersandeep/prooflock/issues and click New issue.
2. Name the Jira or Confluence page where the problem occurs.
3. List the steps to reproduce it.
4. Say what you expected and what you saw.
5. Attach a screenshot.
6. Do not attach ingest tokens or confidential creatives.

## Troubleshooting

### Add the Publish Gate to a workflow

1. In Jira, open Project settings -> Workflows and edit the workflow.
2. Select the transition that publishes or approves the work (for example, to Done or Approved).
3. Add the Loupe Publish Gate validator and publish the workflow.

The validator blocks the transition while a Lock Box fails, a blocker pin is open, or the audit chain is broken.

### The brand audit finds no rules

The brand audit reads rules from a Confluence Brand Guidelines page.
The NovaCard demo creates this page for you.
For your own rules, open Connect tools in the Light-Table to see the page format.
If no page is found, the audit uses neutral built-in rules.

### Figma and Photoshop plugins

Figma: see [figma-plugin/README.md](figma-plugin/README.md).
Photoshop UXP: see [adobe-uxp-plugin/README.md](adobe-uxp-plugin/README.md).
Both plugins need the web trigger URL, the issue key, and the ingest token from Connect tools.

### Rotate an ingest token

1. Open the Light-Table on the issue.
2. Click Connect tools and rotate the token.
3. Put the new token in each plugin, automation, and script.

### Slack, Microsoft Teams, and Google Chat alerts

Loupe makes no outbound calls.
Use the Jira Automation recipe in Connect tools to send alerts from Jira.
