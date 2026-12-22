# Loupe Support

## Contact

Email: support@bettersandeep.com
Bugs and feature requests: https://github.com/bettersandeep/loupe/issues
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

1. Open https://github.com/bettersandeep/loupe/issues and click New issue.
2. Name the Jira or Confluence page where the problem occurs.
3. List the steps to reproduce it.
4. Say what you expected and what you saw.
5. Attach a screenshot.
6. Do not attach confidential creatives or customer data.

## Troubleshooting

### Add the Publish Gate to a workflow

1. In Jira, open Project settings -> Workflows and edit the workflow.
2. Select the transition that publishes or approves the work (for example, to Done or Approved).
3. Add the Loupe Publish Gate validator and publish the workflow.

The validator blocks the transition while a Lock Box fails, a blocker pin is open, or the audit chain is broken.

### The brand audit finds no rules

The brand audit reads rules from a Confluence Brand Guidelines page.
The NovaCard demo creates this page for you.
If no Confluence Brand Guidelines page is found, the audit uses built-in compliance rules.

### Zero external egress

Loupe runs 100% inside Atlassian Cloud (`Runs on Atlassian` eligible) and makes no outbound network calls.
