## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues. Read `docs/agents/issue-tracker.md` before tracker operations.

### Triage labels

Use the five canonical triage labels. Read `docs/agents/triage-labels.md` before applying or changing triage labels.

### Domain docs

Single-context layout: root `GLOSSARY.md` and `docs/adr/`. Read `docs/agents/domain.md` before exploring the codebase.

## Reuse before custom code

Prefer the public APIs of existing SDKs and libraries. Check what the installed version already handles before adding a local implementation. Keep a separate code path only for a concrete requirement or a demonstrated benefit that justifies its maintenance cost. Isolate the difference in the smallest practical adapter. When upstream covers it, remove the redundant code after verifying the affected behavior and safety guarantees.

## Testing

Treat tests as maintained code. Keep the smallest set that protects meaningful behavior.

- Before adding a test, identify the concrete failure it would catch and check existing coverage. Prefer extending an existing test when it exercises the same behavior.
- Test observable behavior, public contracts and architectural invariants. Avoid assertions about implementation details, source text, deleted files, incidental wording, or values assigned directly by the test itself.
- Bug fixes warrant regression coverage when the failure can recur. Reproduce the failure before fixing it where practical. Documentation changes, mechanical refactors and code removal do not require new tests by default.
- Keep platform-specific behavior in the owning App's tests. Use synthetic Apps for Kernel tests and real App packages only when their integration is the behavior under test.
- Name tests after lasting behavior. Keep issue numbers, review findings, priority labels and implementation phases in Git history. Retain relevant ADR references.
- Consolidate equivalent cases. Use parameterized tests when each variation protects a distinct behavior. Avoid speculative combinations without a concrete failure mode.
- When behavior is removed or simplified, remove obsolete tests, fixtures and assertions in the same change.
- Use temporary scripts or manual verification for one-off investigations. Promote them to permanent tests only when they protect a recurring failure or durable contract.

## Documentation language

Write all documentation under `docs/research/` in English.

## README maintenance

Keep `README.md` and `README.zh.md` as concise project entry points: overview, quick start, and documentation links. Edit them only when explicitly requested or when project positioning, prerequisites, startup steps, or documentation navigation need updating. Routine fixes and small feature changes alone do not warrant README edits. Put detailed configuration and operational instructions in the relevant `docs/` guide, and change history in commits and PRs. Keep both language versions aligned when an update is necessary.

## Completing changes

After completing a feature or bug fix and passing the relevant checks, create a focused local Git commit without waiting for a separate user request. Stage only changes belonging to the task, and report the commit ID and validation results in the final response.

## Code Review Rules

For Issue triage and PR review, read `CONTRIBUTING.md` and the relevant ADRs. Report actionable problems with evidence, their impact, and the affected file and line when applicable.

Review findings must identify problems introduced by the change. Distinguish verified behavior from inference and state validation limits. Use the PR's language for feedback.

Review test changes for necessity, duplication, ownership and maintenance cost. Flag tests that would fail after a legitimate refactor without any observable behavior change.
