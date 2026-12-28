---
name: plan-task
description: >
  Design a technical plan for a task.
  Use when a requirement is understood and you need a technical design before coding.
  Only invoke this skill automatically when the conversation includes a resolvable task reference.
---

# Design Technical Plan
> `--agent` values are defined in `.agents/rules/task-management.md` under “Collaborator Token Specification”.

Lifecycle events require explicit trigger data: ordinary skill invocation uses `model`; use `human` only when the user explicitly requests it. `{request-id}` is a stable single-line identifier for this task and artifact round, and `{reason-code}` use `user-request`, `new-requirement`, or `upstream-fact-doubt`. Reuse the same values for started and completed.

## Boundary / Critical Rules

### Path and rework

This stage consumes only the canonical path fact parsed by core from the latest valid analysis artifact; a stage omitted by that path must not create an artifact. When another Changes Requested verdict follows one completed revision-review cycle in the same stage, classify the rework before the next executor artifact and bind it to the finding, source SHA, and stable task-fact digest. A round or filename change is not new evidence.

### Persisted Report Evidence

Before generating the plan report, read `.agents/rules/evidence-reporting.md`. Record the command, target scope, status or structured result, actual result, and uncovered parts for state checks and verification; include decisive raw excerpts only for failures, blocking conditions, or disputes.

- When evaluating candidate qualification or `HD-N`, read `.agents/rules/decision-qualification.md`, audit normalized task constraints/candidates, and record the three qualification-audit decision tables and snapshot in the plan artifact; unknown or unconfirmed constraints must not automatically exclude a candidate
- This skill only outputs a technical plan document (`plan.md` or `plan-r{N}.md`) and does not modify any business code
- The full path proceeds to plan review; the standard path may proceed directly to implementation
- Before generating task or lifecycle Markdown that will be synchronized to an Issue, read `.agents/rules/sync-content-generation.md` and apply its producer-side constraints; the sync path does not parse or rewrite the body
- When the plan touches compatibility, migration, old formats, or old entry points, read `.agents/rules/compatibility-policy.md` first. Do not design adapters, shims, dual writes, or parallel state machines without passing its admission gate
- After executing this skill, you **must** immediately update task status in task.md

Version stamp rule: when creating or updating `task.md` frontmatter, read `.agents/rules/version-stamp.md` first and write or refresh `agent_infra_version`.

## Step 0: State Check (pre-execution hard gate)

After loading workflow / skill / rules instructions, and before any task-state judgment or user-visible conclusion, run the state check first. Reading instruction files does not count as an external-state action or conclusion.

Run these commands and record the task/artifact scope, key result, and uncovered parts in this round's `## State Check` section; do not paste complete directory listings or task tails on normal success. Retain decisive raw lines only for failures, blocking conditions, identity mismatches, or disputes:

```bash
agent-infra-internal task-snapshot {task-id} --format text
```

Before the state check is complete, do not make external-state assertions such as "the code is unchanged", "tests passed", or "there are no other references", including in reasoning. This gate is only a structural floor; evidence pairing and authenticity still require the report template and review discipline.

## Task Context Resolution

> The entry point may omit the task ref; explicit task scope accepts only `--task <ref>` or `-t <ref>`, and positional task refs are not interpreted. Preserve every other business operand, then call `agent-infra-internal task-context resolve {task-scope}` where `{task-scope}` is empty or one task flag. Read only `taskId` from the structured result and bind `{task-id}` to the full `TASK-YYYYMMDD-HHMMSS` for downstream commands. Pass through resolution failures without scanning tasks locally.

> Resolve the task reference, then confirm that the task is in a state or directory supported by this skill and that `task.md` exists; if it cannot be located, handle it as a missing task and stop.

## Step Start: Write the started Marker

After resolving the artifact context and before this round's first artifact action, run `agent-infra-internal task-event {task-id} plan.started --agent {standard-agent-token} --initiator {trigger-initiator} --request-id {request-id} --reason-code {reason-code}` and verify the returned `artifactContext`.

## Steps

### 1. Verify Prerequisites

Check required files:
- `<task-workspace>/active/{task-id}/task.md` - Task file
- At least one analysis artifact: `analysis.md` or `analysis-r{N}.md`

Note: `{task-id}` format is `TASK-{yyyyMMdd-HHmmss}`, for example `TASK-20260306-143022`

If any required file is missing, prompt the user to complete the prerequisite step first.

### 2. Resolve the Artifact Context

Run `agent-infra-internal task-artifact {task-id} inspect --family plan`. Continue only for `ready`. When `selection.disposition` is `reuse`, reuse `selection.artifact`, do not run started/init or write a new artifact, and continue directly to completion verification and next-step guidance. Otherwise take the latest `{analysis-artifact}` from `inputs` and `{plan-round}` / `{plan-artifact}` from `next.round` / `next.name`. Do not scan rounds or construct names in the skill. Then run the started event and verify the returned identity.

### 3. Read Requirements Analysis

Scan the task directory for analysis artifact files (`analysis.md`, `analysis-r{N}.md`):
- If any `analysis-r{N}.md` exists, read the highest N file
- otherwise read `analysis.md`
Use it to understand:
- the requirements and background
- related files and code structure
- impact scope and dependencies
- identified technical risks
- effort and complexity assessment

**Round ≥ 2: respond to the prior review (only when a review artifact exists)**: if the task directory contains `review-plan.md` / `review-plan-r{N}.md`, read the highest-round review report; add a `## Response to Prior Review` section and verify every finding before choosing `accepted` / `adjusted` / `refuted` / `cannot-judge`. Submit each response through `agent-infra-internal task-ledger {task-id} finding-respond --id {ledger-id} --round {plan-round} --status {state} --evidence {evidence}`. Record open disagreements under `## Open Questions`. Round 1 skips this section.

### 4. Understand the Problem

- Read the relevant source files identified in the analysis
- Understand the current architecture and patterns
- Identify explicit constraints, including evidenced and approved compatibility or performance requirements; do not infer a compatibility promise
- Consider edge cases and failure scenarios

### 5. Design the Technical Plan

Identify the decision changed by the requirement, the module responsible for it, and the callers it should affect. For interchangeable behavior or a shared workflow, use `.agents/rules/strategy-pattern.md` to select the implementation approach.

Follow the `technical-design` step in `.agents/workflows/feature-development.yaml`:

**Required tasks**:
- [ ] Define the technical approach and rationale
- [ ] Consider alternatives and explain the tradeoffs. When changing existing business behavior, compare the applicability and cost of direct reuse, extension, and necessary refactoring around the responsible module, briefly explaining inapplicable options in proportion to the scope. For new mechanisms or responsibilities, identify the confirmed scenario, gap in existing capability, and necessity; tasks such as pure lint with no business behavior change need no additional item-by-item comparison
- [ ] List implementation steps in detailed order
- [ ] List all files that need to be created or modified
- [ ] Define the verification strategy (tests, manual checks)
- [ ] Assess impact and risks

When this round introduces a new key design decision, first run `agent-infra-internal task-ledger {task-id} decision-next-id`, write the returned `HD-N` as a self-contained block under `## 人工裁决待办` (Pending Human Decisions) according to `.agents/rules/human-decision-context.md`, then run `decision-upsert --id {HD-N} --stage plan --artifact {plan-artifact}`. Ordinary open questions still go under `## Open Questions`.

**Design principles**:
1. **Architectural soundness**: choose the structurally correct approach; diff size is not the primary criterion. Do not pile changes onto an unsound structure just to keep the diff small
2. **Design for variation**. Prefer strategies for interchangeable behavior and a template method when implementations share a required sequence with varying steps.
3. **Simplicity**: given a sound architecture, prefer the simplest approach; do not add strategy interfaces mechanically when behavior is stable and has no meaningful alternatives
4. **Consistency**: follow existing code patterns and conventions
5. **Testability**: design for straightforward testing
6. **Reversibility**: prefer changes that are easy to roll back

### 6. Output Plan Document

Before writing this round's `{plan-artifact}`, create the controlled report skeleton:

```bash
agent-infra-internal task-artifact {task-id} init --family plan --artifact {plan-artifact} --locale en
```

The skeleton contains identity metadata, stable section markers, and required headings only; real plan content is required before the completion gate can pass. On a structural error, correct the formal artifact directly and rerun `task-artifact {task-id} finalize-local --family plan --artifact {plan-artifact}`; current structure, qualification, and summary facts are the only gate.

Create `<task-workspace>/active/{task-id}/{plan-artifact}`.

### 7. Update Task Status

Update `<task-workspace>/active/{task-id}/task.md`:
- Record the plan artifact for this round: `{plan-artifact}` (Round `{plan-round}`)
- If the task template contains a `## Design` section, update it to link to `{plan-artifact}`
- Mark technical-design as complete in workflow progress and include the actual round when the task template supports it
- Before appending the workflow Activity Log entry, re-estimate `effort` based on the technical plan (number of implementation steps, files touched, test matrix scope, integration surface). If the re-estimated value differs from the current value in `task.md`:
  - Overwrite the `effort` field in frontmatter with the new value
  - Append a `## Effort Re-estimate` section to this round's plan artifact `{plan-artifact}`, recording: `effort {old} → {new} (rationale: {short basis grounded in this plan})`
  If the re-estimated value matches the current value, skip it: do not write the `## Effort Re-estimate` section. The Flow A sync that follows reads the possibly updated frontmatter and propagates the new value to the Issue automatically.
After writing the local artifact, run the pre-completion gate:

```bash
agent-infra-internal task-artifact {task-id} finalize-local --family plan --artifact {plan-artifact}
```

- On `status=passed`, save that result's `artifactSha256` and `semanticDigest`; the finalizer has recorded the matching one-shot local provenance intent.
- On `status=failed`, correct the formal artifact directly and rerun the finalizer completely; if the current diagnostic remains unresolved, continue to the next attempt.
- On an external formal-artifact change, an unsafe repair, repeated diagnostics or fingerprints, no progress, or the shared edit limit, stop without publishing a completed event.

Use the digests from that same `status=passed` result in `agent-infra-internal task-event {task-id} plan.completed --agent {standard-agent-token} --initiator {trigger-initiator} --request-id {request-id} --reason-code {reason-code} --artifact {plan-artifact} --artifact-sha256 {artifact-sha256} --semantic-digest {semantic-digest}` so the core records the link, stage, agent, metadata, and Activity Log atomically.
  - {YYYY-MM-DD HH:mm:ss±HH:MM} — **Plan Task (Round {N})** by {agent} — Plan completed, awaiting human review → {artifact-filename}
  ```

If task.md contains a valid `platform_issue_identity`, perform these sync actions (skip and continue on any failure):
- Run `agent-infra-internal platform-issue sync {task-id} --agent {standard-agent-token} --status pending-design-work --fields`
- Run `agent-infra-internal platform-comment sync {task-id} --kind task --agent {standard-agent-token}`
- Run `agent-infra-internal platform-comment sync {task-id} --kind artifact --artifact {plan-artifact} --agent {standard-agent-token}`

### 8. Verification Gate

Run the verification gate to confirm the task artifact and sync state are valid:

```bash
agent-infra-internal task-verify {task-id} plan.completed --artifact {plan-artifact} --format text
```

Present the verification summary per `.agents/rules/validation-output.md`, retaining necessary failure, blocked, and soft-warning diagnostics.

Handle the result as follows:
- exit code 0 (all checks passed) -> continue to the "Inform User" step
- exit code 1 (validation failed) -> fix the reported issues and run the gate again
- exit code 2 (blocked) -> retain the blocked state and inspect this run's summary; continue only local work independent of the blocked gate, and do not claim stage completion or infer a network cause from the exit code alone. Ask for user action only when user-specific facts or authorization are missing, or recovery cannot be made safe.

Keep the gate output in your reply as fresh evidence. Do not claim completion without output from this run.

### 9. Inform User

> Execute this step only after the verification gate passes.

> Before rendering next steps, read `.agents/rules/next-step-output.md`, invoke the shared helper only for the selected scenario, and insert its stdout at `{next-step-commands}`.

Output format:
Select one command from the canonical path to populate `{next-step-commands}`:
- Standard: `agent-infra-internal agent-client next-steps --skill code-task --task-ref {task-ref}`
- Full: `agent-infra-internal agent-client next-steps --skill review-plan --task-ref {task-ref}`

```
Technical plan complete for task {task-id}.

Plan summary:
- Round: Round {plan-round}
- Approach: {brief description}
- Files to modify: {count}
- Files to create: {count}
- Estimated complexity: {assessment}

Output file:
- Technical plan: <task-workspace>/active/{task-id}/{plan-artifact}

Next step - continue on the selected path:
{next-step-commands}
```

## Completion Checklist

- [ ] Read and understood the requirements analysis
- [ ] Considered alternative options
- [ ] Created the plan document `<task-workspace>/active/{task-id}/{plan-artifact}`
- [ ] Updated `current_step` to technical-design in task.md
- [ ] Updated `updated_at` to the current time in task.md
- [ ] Recorded `{plan-artifact}` as a completed artifact in task.md
- [ ] Marked technical-design as complete in workflow progress
- [ ] Appended an Activity Log entry to task.md
- [ ] Selected code implementation or plan review from the canonical path
- [ ] Rendered the selected next-step commands through the shared helper

## STOP

After completing the checklist, **stop immediately**.
The full path proceeds to plan review here; the standard path proceeds directly to code implementation.

## Notes

1. **Prerequisite**: at least one round of requirements analysis must already be complete (`analysis.md` or `analysis-r{N}.md` exists)
2. **Next stage**: standard proceeds to code implementation; full proceeds to plan review
3. **Plan quality**: the plan should be detailed enough that another AI agent can implement it without extra context
4. **Versioning rule**: the first plan uses `plan.md`; later revisions use `plan-r{N}.md`

## Error Handling

- Task not found: output "Task {task-id} not found, please check the task ID"
- Analysis missing: output "Analysis not found, please run the analyze-task skill first"
