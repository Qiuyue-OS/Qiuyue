## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues. Read `docs/agents/issue-tracker.md` before tracker operations.

### Triage labels

Use the five canonical triage labels. Read `docs/agents/triage-labels.md` before applying or changing triage labels.

### Domain docs

Single-context layout: root `GLOSSARY.md` and `docs/adr/`. Read `docs/agents/domain.md` before exploring the codebase.

## Documentation language

Write all documentation under `docs/research/` in English.

## README maintenance

Keep `README.md` and `README.zh.md` as concise project entry points: overview, quick start, and documentation links. Edit them only when explicitly requested or when project positioning, prerequisites, startup steps, or documentation navigation need updating. Routine fixes and small feature changes alone do not warrant README edits. Put detailed configuration and operational instructions in the relevant `docs/` guide, and change history in commits and PRs. Keep both language versions aligned when an update is necessary.

## Completing changes

After completing a feature or bug fix and passing the relevant checks, create a focused local Git commit without waiting for a separate user request. Stage only changes belonging to the task, and report the commit ID and validation results in the final response.

## Code Review Rules

For Issue triage and PR review, read `CONTRIBUTING.md` and the relevant ADRs. Report actionable problems with evidence, their impact, and the affected file and line when applicable.

Review findings must identify problems introduced by the change. Distinguish verified behavior from inference and state validation limits. Use the PR's language for feedback.

- Runtime control stays in the administrative interface. Ordinary chat messages, including the operator's, remain social requests; preserve pause semantics and operator control of the core persona (ADR-0003).
- Preserve unknown action outcomes. A timeout, cancellation, or restart does not prove failure; verify the outcome before repeating an external action (ADR-0008).
- Fading affects spontaneous recall and detail. Keep deliberate lookup, continuing state and outstanding commitments available. Automatic presentation alone never reinforces a memory ([ADR-0041](docs/adr/0041-fade-and-reinforce-memories.md)).
- Preserve history and evidence when weakening, retiring, revising or restoring a memory. Keep retired and superseded entries out of current understanding. Do not introduce permanent forgetting or cascading deletion across Apps. Rediscovery from retained evidence is allowed ([ADR-0042](docs/adr/0042-revise-and-retire-memories-without-erasing-history.md)).
- Keep storage retention and App-owned deletion independent of memory changes. During migration, honor prior deletions and finish pending cleanup before releasing its snapshot safeguards (ADR-0042).
