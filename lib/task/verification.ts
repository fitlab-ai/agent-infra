import path from 'node:path';
// Verification runs in-process; configuration, review parsing and platform
// checks are provided by typed domain modules without a stdout protocol.
import { verifyInProcess } from './verification-engine.ts';

import { parseArtifactName } from './artifact-name.ts';
import type { ArtifactFamily } from './artifact-lifecycle.ts';
import { resolveTaskRef } from './resolve-ref.ts';
import type { TaskWorkspaceState } from './resolve-ref.ts';
import type { VerificationCheckResult } from './verification-types.ts';

type VerificationCheckView = Partial<VerificationCheckResult>;
type VerificationPayload = VerificationCheckView & { gate?: string; checks?: VerificationCheckView[]; skill?: string; summary?: string };

type VerificationEvent =
  | 'analyze.awaiting-input' | 'analyze.completed'
  | 'review-analysis.completed' | 'plan.completed' | 'review-plan.completed'
  | 'code.completed' | 'review-code.completed' | 'manual-validation.completed' | 'validation-run.completed'
  | 'block-task.completed' | 'cancel-task.completed' | 'commit.completed'
  | 'complete-task.preflight' | 'complete-task.hard-preflight' | 'complete-task.pre-migration' | 'complete-task.completed'
  | 'create-pr.completed' | 'create-task.completed'
  | 'import-codescan.completed' | 'import-dependabot.completed'
  | 'import-issue.completed' | 'watch-pr.completed'
  | 'review-pr.completed';
type VerificationSpec = {
  skill: string;
  expectedState: 'active' | 'blocked' | 'completed';
  mode: 'gate' | 'checks';
  checks?: readonly string[];
  artifactFamily?: ArtifactFamily;
};
type VerificationInvocation = {
  status: 'pass' | 'fail' | 'blocked';
  exitCode: 0 | 1 | 2;
  payload: VerificationPayload;
};
type TaskVerificationResult = {
  status: 'pass' | 'fail' | 'blocked' | 'failed';
  changed: false;
  event: string;
  requestRef: string;
  taskId: string | null;
  taskDir: string | null;
  taskState: TaskWorkspaceState | null;
  skill: string | null;
  mode: 'gate' | 'checks' | null;
  artifact: string | null;
  invocations: readonly VerificationInvocation[];
  error: { code: string; message: string } | null;
};
type VerificationOptions = {
  repoRoot?: string;
  engine?: (input: Parameters<typeof verifyInProcess>[0]) => VerificationPayload | Promise<VerificationPayload>;
};

const gate = (skill: string, expectedState: VerificationSpec['expectedState'], artifactFamily?: ArtifactFamily): VerificationSpec => ({
  skill, expectedState, mode: 'gate', ...(artifactFamily ? { artifactFamily } : {})
});
const VERIFICATION_CATALOG: Readonly<Record<VerificationEvent, VerificationSpec>> = {
  'analyze.awaiting-input': { skill: 'analyze-task', expectedState: 'active', mode: 'checks', checks: ['task-meta'] },
  'analyze.completed': gate('analyze-task', 'active', 'analysis'),
  'review-analysis.completed': gate('review-analysis', 'active', 'review-analysis'),
  'plan.completed': gate('plan-task', 'active', 'plan'),
  'review-plan.completed': gate('review-plan', 'active', 'review-plan'),
  'code.completed': gate('code-task', 'active', 'code'),
  'review-code.completed': gate('review-code', 'active', 'review-code'),
  'manual-validation.completed': gate('complete-manual-validation', 'active', 'manual-validation'),
  'validation-run.completed': gate('run-manual-validation', 'active', 'validation-run'),
  'block-task.completed': gate('block-task', 'blocked'),
  'cancel-task.completed': gate('cancel-task', 'completed'),
  'commit.completed': gate('commit', 'active'),
  'complete-task.preflight': { skill: 'complete-task', expectedState: 'active', mode: 'checks', checks: ['required-pr-delivery'] },
  'complete-task.hard-preflight': { skill: 'complete-task', expectedState: 'active', mode: 'checks', checks: ['required-pr-delivery'] },
  'complete-task.pre-migration': { skill: 'complete-task', expectedState: 'active', mode: 'checks', checks: ['completion-checklist', 'artifact', 'post-review-commit'] },
  'complete-task.completed': gate('complete-task', 'completed'),
  'create-pr.completed': gate('create-pr', 'active'),
  'create-task.completed': gate('create-task', 'active'),
  'import-codescan.completed': gate('import-codescan', 'active'),
  'import-dependabot.completed': gate('import-dependabot', 'active'),
  'import-issue.completed': gate('import-issue', 'active'),
  'watch-pr.completed': gate('watch-pr', 'active'),
  'review-pr.completed': gate('review-pr', 'active', 'pr-review')
};

function failure(request: { taskRef: string; event: string; artifact?: string }, code: string, message: string, extra: Partial<TaskVerificationResult> = {}): TaskVerificationResult {
  return {
    status: 'failed', changed: false, event: request.event, requestRef: request.taskRef,
    taskId: null, taskDir: null, taskState: null, skill: null, mode: null,
    artifact: request.artifact ?? null, invocations: [], error: { code, message }, ...extra
  };
}

function validateVerificationArtifact(request: { taskRef: string; event: string; artifact?: string }, spec: VerificationSpec, identity: Partial<TaskVerificationResult>): TaskVerificationResult | null {
  if (spec.artifactFamily) {
    if (!request.artifact) return failure(request, 'VERIFY_ARTIFACT_REQUIRED', `event '${request.event}' requires an artifact`, identity);
    const parsed = parseArtifactName(request.artifact);
    if (path.basename(request.artifact) !== request.artifact || !parsed || parsed.family !== spec.artifactFamily) {
      return failure(request, 'VERIFY_ARTIFACT_INVALID', `artifact '${request.artifact}' is not a canonical ${spec.artifactFamily} artifact`, identity);
    }
  } else if (request.artifact) {
    return failure(request, 'VERIFY_ARTIFACT_UNEXPECTED', `event '${request.event}' does not accept an artifact`, identity);
  }

  return null;
}

function verificationStateMatches(event: string, state: TaskWorkspaceState, expected: VerificationSpec['expectedState']): boolean {
  return state === expected || (event === 'manual-validation.completed' && state === 'completed');
}

async function verifyTaskEvent(request: { taskRef: string; event: string; artifact?: string }, options: VerificationOptions = {}): Promise<TaskVerificationResult> {
  const spec = VERIFICATION_CATALOG[request.event as VerificationEvent];
  if (!spec) return failure(request, 'VERIFY_EVENT_UNKNOWN', `unknown verification event '${request.event}'`);
  const resolved = resolveTaskRef(request.taskRef, { repoRoot: options.repoRoot });
  if (!resolved.ok) return failure(request, resolved.code, resolved.message, { taskId: resolved.taskId, skill: spec.skill, mode: spec.mode });
  const identity = { taskId: resolved.taskId, taskDir: resolved.taskDir, taskState: resolved.state, skill: spec.skill, mode: spec.mode } as const;
  if (!verificationStateMatches(request.event, resolved.state, spec.expectedState)) {
    return failure(request, 'VERIFY_TASK_STATE_MISMATCH', `event '${request.event}' requires workspace '${spec.expectedState}', received '${resolved.state}'`, identity);
  }
  const artifactError = validateVerificationArtifact(request, spec, identity);
  if (artifactError) return artifactError;

  const invocations: VerificationInvocation[] = [];
  const engine = options.engine ?? verifyInProcess;
  if (spec.mode === 'gate') {
    const payload = await engine({ mode: 'gate', skillName: spec.skill, taskDir: resolved.taskDir, artifactFile: request.artifact, checks: [], repositoryRoot: resolved.repoRoot });
    const status = payload.gate as 'pass' | 'fail' | 'blocked';
    invocations.push({ status, exitCode: ({ pass: 0, fail: 1, blocked: 2 } as const)[status], payload });
  } else {
    for (const check of spec.checks ?? []) {
      const payload = await engine({ mode: 'checks', skillName: spec.skill, taskDir: resolved.taskDir, artifactFile: request.artifact, checks: [check], repositoryRoot: resolved.repoRoot });
      const status = (payload.effectiveStatus ?? payload.status) as 'pass' | 'fail' | 'blocked';
      invocations.push({ status, exitCode: ({ pass: 0, fail: 1, blocked: 2 } as const)[status], payload });
      if (status !== 'pass') break;
    }
  }
  const status = invocations.some((item) => item.status === 'blocked') ? 'blocked'
    : invocations.some((item) => item.status === 'fail') ? 'fail' : 'pass';
  return {
    status, changed: false, event: request.event, requestRef: request.taskRef,
    ...identity, artifact: request.artifact ?? null, invocations, error: null
  };
}

function statusLabel(status: unknown): string {
  return status === 'fail' ? 'FAIL' : status === 'blocked' ? 'BLOCKED' : 'pass';
}

function isHumanExemptionNotice(id: unknown, message: unknown): boolean {
  return id === 'post-review-commit'
    && typeof message === 'string'
    && /\bhuman-decided (?:post-review )?exemption\b/i.test(message)
    && /\bPRC-\d+\s*:/.test(message);
}

function appendVerificationWarnings(lines: string[], check: VerificationCheckView, id: string | undefined): void {
  if (Array.isArray(check.warnings)) {
    for (const warning of check.warnings) if (typeof warning === 'string') lines.push(`Warning: ${String(id)} - ${warning}`);
  }
}

function appendVerificationCheck(lines: string[], check: VerificationCheckView): void {
  const rawStatus = check.status;
  const effectiveStatus = check.effectiveStatus ?? rawStatus;
  const isSoftWarning = (rawStatus === 'fail' || rawStatus === 'blocked') && effectiveStatus === 'pass';
  const reason = check.reason ?? 'CHECK_FAILED';
  const message = check.message ?? reason;
  const action = check.action ?? 'Review validation output';
  const id = check.checkId ?? check.type;
  const isHumanNotice = isHumanExemptionNotice(id, message);

  appendVerificationWarnings(lines, check, id);
  if (effectiveStatus === 'pass' && !isSoftWarning && !isHumanNotice) return;
  lines.push(isSoftWarning
    ? `Warning: ${String(id)} (${rawStatus === 'blocked' ? `raw BLOCKED; ` : ''}${reason}) - ${message}; ${action}`
    : isHumanNotice
      ? `Notice: ${String(id)} - ${message}; ${action}`
      : `  [${statusLabel(effectiveStatus)}] ${String(id)} (${reason}) - ${message}; ${action}`);
}

function renderTaskVerification(result: TaskVerificationResult): string {
  if (result.status === 'failed') return `Verification failed: ${result.error?.code ?? 'VERIFY_FAILED'} - ${result.error?.message ?? 'unknown error'}\n`;
  const target = `${result.event}${result.artifact ? ` (${result.artifact})` : ''}`;
  const lines = [`Verification: ${result.status} | Target: ${target} | Skill: ${result.skill}`];
  const checks = result.invocations.flatMap(({ payload }) => {
    if ((Array.isArray as (value: unknown) => boolean)(payload.checks)) return payload.checks!;
    return [payload];
  });
  const counts = {
    pass: checks.filter((check) => (check.effectiveStatus ?? check.status) === 'pass').length,
    fail: checks.filter((check) => (check.effectiveStatus ?? check.status) === 'fail').length,
    blocked: checks.filter((check) => (check.effectiveStatus ?? check.status) === 'blocked').length
  };
  const summary = `${counts.pass} passed, ${counts.fail} failed${counts.blocked > 0 ? `, ${counts.blocked} blocked` : ''}`;
  lines.push('', `Result: ${summary}`);

  for (const check of checks) appendVerificationCheck(lines, check);
  return `${lines.join('\n')}\n`;
}

export { VERIFICATION_CATALOG, renderTaskVerification, verifyTaskEvent };
export type { TaskVerificationResult, VerificationEvent, VerificationInvocation, VerificationOptions, VerificationSpec, VerificationCheckView };
