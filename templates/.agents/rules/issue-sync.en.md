# Issue Sync

> `--agent` values are defined in `.agents/rules/task-management.md` under “Collaborator Token Specification”.

## Marker Registry

| Key | Marker |
|---|---|
| `task` | `<!-- sync-issue:{task-id}:task -->` |
| `artifact` | `<!-- sync-issue:{task-id}:{artifact-stem} -->` |
| `artifactChunk` | `<!-- sync-issue:{task-id}:{artifact-stem}:{part}/{total} -->` |
| `summary` | `<!-- sync-issue:{task-id}:summary -->` |
| `cancel` | `<!-- sync-issue:{task-id}:cancel -->` |
| `recoveryAction` | `<!-- sync-issue:{task-id}:recovery-action:{action-id} -->` |
| `recoveryPrepare` | `<!-- sync-issue:{task-id}:recovery-prepare:{commit-id} -->` |
| `recoveryCommit` | `<!-- sync-issue:{task-id}:recovery-commit:{commit-id} -->` |

`pr-review` content is synced only as an Issue artifact comment (via the `artifact` / `artifactChunk` markers) and is never a `restore-task` recovery source; restore still accepts only an Issue token and reads only registered Issue markers, with no PR source.

Comments use `platform-comment`; Issue resources use `platform-issue`:

```bash
agent-infra-internal platform-comment list --issue <issue-token> [--cwd <path>]
agent-infra-internal platform-comment recover --issue <issue-token> --task-id <TASK-id> \
  --output <<task-workspace>/.restore-staging-*/task.md> [--cwd <path>]
agent-infra-internal platform-issue inspect {task-id}
agent-infra-internal platform-issue create {task-id} --agent {standard-agent-token}
agent-infra-internal platform-issue bind {task-id} --issue {issue-token} --agent {standard-agent-token}
agent-infra-internal platform-issue sync {task-id} --agent {standard-agent-token} {desired-state-flags}
```

The core owns status/in labels, assignees, milestones, Issue Type, pinned fields, requirements, state, capabilities, dry-run, retries, errors, and idempotency. Omitted flags preserve values; `none` explicitly clears them. Status labels converge to at most one, and ambiguous requirement identity fails closed.

The task comment synchronizes only a deterministic current-task projection. Process sections such as the Activity Log, Artifact Lifecycle Receipts, and invalidation records are carried by the recovery transaction. Byte preflight and platform verification consume the same final rendered UTF-8 body.

Task snapshots use the exact registered marker and are selected using the bound Issue, task identity, public author, creation order, and delivery facts. A new author posts a new snapshot without changing prior comments. Restore validates activity metadata from matching task, artifact, and summary comments. Activity by another author must satisfy the provider's repository association rules. Current association does not prove historical permissions. Missing or conflicting evidence must not be inferred.

PR event `in:` synchronization uses `agent-infra-internal platform-pr sync-in-labels --pr <token> [--cwd <path>]`. The shared entry turns the token into a resource identity using the provider declaration, then passes that identity to the provider; the provider interprets the token for its platform. PR files are the event evidence; a unique closing Issue is written and re-read before the PR. Zero or multiple closing Issues update only the PR and return `degraded`; unknown side effects or failed convergence return `blocked` with `IN_LABEL_SYNC_PARTIAL`.

`planned|applied|no-op|degraded` exit 0; `failed` exits 1; `blocked` exits 2.

Lifecycle verification treats Issue Type, milestones, labels, requirement anchors, and noncritical comments as platform audits. Each audit retains its check id, raw status, reason, and action; missing structure, unavailable optional capability, or a value mismatch does not block a gate. Identity ambiguity, protocol conflicts, actual write failures, and unknown post-write state remain hard failures.

Map material degraded/failed/blocked results to workflow warnings through the structured intent; callers must not edit warning rows directly:

```bash
agent-infra-internal task-warning {task-id} add \
  --step issue-sync --severity {severity} --code {code} \
  --target {target} --message {message} --action {action}
```

## Backfill

During completion, artifact comments are replayed with `--kind artifact --artifact <file> --backfill`. If the remote Issue has no matching marker, the core creates a comment with a historical-backfill notice. If a valid base or chunk marker set already exists, the core returns `no-op` and preserves the existing bodies and chunks. Marker conflicts still fail without writes.
