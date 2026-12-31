import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { syncPlatformComment } from '../platform/coordinated-writes.ts';
import { canonicalizeSummaryBody } from '../platform/comment-safety.ts';
import { backfillCompletionComments, inspectCompletionBackfillEligibility } from '../platform/completion-backfill.ts';
import type { PlatformResult } from '../platform/types.ts';
import { taskIssueIdentity } from '../platform/task-identities.ts';
import { inspectPlatformIssue } from '../platform/issues.ts';
import { syncPlatformIssue } from '../platform/coordinated-writes.ts';
import type { IssueResult, SyncOptions as IssueSyncOptions } from '../platform/issues.ts';
import { resourceIdentityEquals } from '../platform/resource-identity.ts';
import { activityWarnings } from './activity-log.ts';
import { parseTaskFrontmatter } from './frontmatter.ts';
import { recoverPlatformOperations } from './platform-operation-recovery.ts';
import {
  applyTaskLifecycle,
  inspectTaskLifecycleProgress,
  type TaskLifecycleOptions,
  type TaskLifecycleResult,
  type TaskCompletionProjection,
  previewTaskCompletion
} from './lifecycle.ts';
import { enumerateAllTaskDirs, resolveTaskRef } from './resolve-ref.ts';
import { inspectShortIdRegistry } from './short-id.ts';
import { verifyTaskEvent } from './verification.ts';
import type { TaskVerificationResult, VerificationCheckView } from './verification.ts';
import { createCompletionVerificationEngine } from './verification-engine.ts';
import { projectFinalizationWarning } from './workflow-warning-intents.ts';
import {
  mergeOperationWarnings,
  type OperationWarning,
  type OperationWarningSeverity
} from './operation-outcome.ts';
import { readSandboxControlManifest } from '../sandbox/control/lifecycle.ts';
import { validateSandboxControlIdentity } from '../sandbox/control/identity-sentinel.ts';
import { parseDeliverySummaryContent, renderDeliverySummaryContent } from '../platform/issue-summary-content.ts';

const RECEIPT_VERSION = 4 as const;
const FINALIZATION_STEPS = ['lifecycle', 'task-comment', 'verification', 'summary'] as const;
type FinalizationStep = typeof FINALIZATION_STEPS[number];
type FinalizationStepState = 'pending' | 'done' | 'skipped';
type FinalizationError = { code: string; message: string; retryable: boolean };
type WarningProjectionState = 'pending' | 'done';
type FinalizationWarning = OperationWarning & Readonly<{
  status: 'open' | 'resolved';
  resolvedAt: string | null;
}>;
type FinalizationCapability = Readonly<{
  receiptId: string;
  baseRevision: number;
  scope: Exclude<FinalizationStep, 'lifecycle'> | 'warning-projection';
  nonce: string;
  issuedAt: string;
}>;
type FinalizationMutation =
  | Readonly<{ scope: 'task-comment'; operation: 'succeeded'; state: 'done' | 'skipped' }>
  | Readonly<{ scope: 'task-comment'; operation: 'failed'; error: FinalizationError }>
  | Readonly<{ scope: 'verification'; operation: 'succeeded' }>
  | Readonly<{ scope: 'verification'; operation: 'failed'; error: FinalizationError }>
  | Readonly<{ scope: 'warning-projection'; operation: 'succeeded' }>
  | Readonly<{ scope: 'warning-projection'; operation: 'failed'; error: FinalizationError }>;

type TaskFinalizationRequest = Readonly<{
  taskRef: string;
  intent: 'complete';
  agent: string;
}>;

type TaskFinalizationOptions = Readonly<{
  repoRoot: string;
  controlBinding?: Readonly<{ generation: string; requestId: string }>;
  controlRoot?: string;
  controlProject?: string;
  manifestPath?: string;
  metadataProvider?: TaskLifecycleOptions['metadataProvider'];
  lifecycle?: typeof applyTaskLifecycle;
  backfill?: typeof backfillCompletionComments;
  commentSync?: typeof syncPlatformComment;
  issueSync?: typeof syncPlatformIssue;
  issueInspect?: typeof inspectPlatformIssue;
  verify?: typeof verifyTaskEvent;
  preflight?: typeof verifyTaskEvent;
  beforeLifecycle?: (taskId: string) => void | Promise<void>;
}>;

type TaskFinalizationReceipt = Readonly<{
  version: typeof RECEIPT_VERSION;
  taskId: string;
  intent: 'complete';
  receiptId: string;
  revision: number;
  lifecycle: FinalizationStepState;
  taskComment: FinalizationStepState;
  verification: FinalizationStepState;
  summary: FinalizationStepState;
  warningProjection: WarningProjectionState;
  warnings: readonly FinalizationWarning[];
  controlBinding?: Readonly<{ generation: string; requestId: string }>;
  updatedAt: string;
  lastError: FinalizationError | null;
}>;

type TaskFinalizationStep = Readonly<{
  status: string;
  changed: boolean;
  error: FinalizationError | null;
  completedSteps?: readonly string[];
  pendingSteps?: readonly string[];
  warnings?: readonly OperationWarning[];
}>;

type TaskCommentSyncOutcome = Readonly<{
  receipt: TaskFinalizationReceipt;
  step: TaskFinalizationStep;
  changed: boolean;
  error: FinalizationError | null;
}>;

type TaskFinalizationResult = Readonly<{
  status: 'prepared' | 'completed' | 'failed' | 'blocked';
  changed: boolean;
  taskId: string | null;
  backfill: TaskFinalizationStep | null;
  lifecycle: TaskFinalizationStep | null;
  taskComment: TaskFinalizationStep | null;
  verification: TaskFinalizationStep | null;
  summary: TaskFinalizationStep | null;
  completedSteps: readonly FinalizationStep[];
  pendingSteps: readonly FinalizationStep[];
  result: 'prepared' | 'completed' | 'completed_with_warnings' | 'failed' | 'blocked';
  warnings: readonly OperationWarning[];
  error: FinalizationError | null;
}>;

export function resolveTaskFinalizationDirectory(repoRoot: string, taskId: string): string | null {
  const tasks = enumerateAllTaskDirs(repoRoot).filter((task) => task.taskId === taskId);
  if (tasks.length === 0) return null;
  if (tasks.length !== 1) throw new Error(`FINALIZATION_TASK_IDENTITY_AMBIGUOUS: ${taskId}`);

  const task = tasks[0]!;
  let canonicalDir: string;
  try {
    canonicalDir = fs.realpathSync.native(task.taskDir);
  } catch (error) {
    throw new Error(`FINALIZATION_TASK_IDENTITY_UNAVAILABLE: ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let frontmatter: ReturnType<typeof parseTaskFrontmatter>;
  try {
    frontmatter = parseTaskFrontmatter(fs.readFileSync(path.join(canonicalDir, 'task.md'), 'utf8'));
  } catch (error) {
    throw new Error(`FINALIZATION_TASK_IDENTITY_INVALID: ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (task.taskId !== taskId || frontmatter.id !== taskId) {
    throw new Error(`FINALIZATION_TASK_IDENTITY_INVALID: task directory and task.md must identify ${taskId}`);
  }
  return canonicalDir;
}

function receiptPath(repoRoot: string, taskId: string): string | null {
  const taskDir = resolveTaskFinalizationDirectory(repoRoot, taskId);
  return taskDir ? path.join(taskDir, '.task-finalization.json') : null;
}

function now(): string {
  return new Date().toISOString();
}

function errorOf(error: unknown, fallbackCode: string, retryable = false): FinalizationError {
  const value = error as { code?: unknown; message?: unknown; retryable?: unknown } | null;
  const code = typeof value?.code === 'string' && value.code ? value.code : fallbackCode;
  const message = typeof value?.message === 'string' && value.message ? value.message : String(error);
  return { code, message, retryable: value?.retryable === true || retryable };
}

function failed(
  taskId: string | null,
  error: FinalizationError,
  overrides: Partial<TaskFinalizationResult> = {}
): TaskFinalizationResult {
  return {
    status: error.retryable ? 'blocked' : 'failed',
    changed: false,
    taskId,
    backfill: null,
    lifecycle: null,
    taskComment: null,
    verification: null,
    summary: null,
    completedSteps: [],
    pendingSteps: [...FINALIZATION_STEPS],
    result: error.retryable ? 'blocked' : 'failed',
    warnings: [],
    error,
    ...overrides
  };
}

function emptyReceipt(taskId: string, controlBinding?: Readonly<{ generation: string; requestId: string }>): TaskFinalizationReceipt {
  return {
    version: RECEIPT_VERSION,
    taskId,
    intent: 'complete',
    receiptId: randomUUID(),
    revision: 0,
    lifecycle: 'pending',
    taskComment: 'pending',
    verification: 'pending',
    summary: 'pending',
    warningProjection: 'done',
    warnings: [],
    ...(controlBinding ? { controlBinding } : {}),
    updatedAt: now(),
    lastError: null
  };
}

function hasExactWarningKeys(warning: Record<string, unknown>): boolean {
  return Object.keys(warning).sort().join('\0') === [
    'code', 'message', 'retryable', 'step', 'target', 'severity', 'status', 'resolvedAt'
  ].sort().join('\0');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validWarning(value: unknown): value is FinalizationWarning {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const warning = value as Record<string, unknown>;
  if (!hasExactWarningKeys(warning)) return false;
  return isNonEmptyString(warning.code)
    && isNonEmptyString(warning.message)
    && typeof warning.retryable === 'boolean'
    && isNonEmptyString(warning.step)
    && isNonEmptyString(warning.target)
    && (warning.severity === 'IMPORTANT' || warning.severity === 'ACTION_REQUIRED')
    && (warning.status === 'open' || warning.status === 'resolved')
    && (warning.resolvedAt === null || typeof warning.resolvedAt === 'string');
}

function validReceiptError(value: unknown): boolean {
  return value === null || (typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join('\0') === ['code', 'message', 'retryable'].join('\0')
    && typeof (value as Record<string, unknown>).code === 'string'
    && typeof (value as Record<string, unknown>).message === 'string'
    && typeof (value as Record<string, unknown>).retryable === 'boolean');
}

function validReceiptControlBinding(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  return Object.keys(binding).sort().join('\0') === ['generation', 'requestId'].join('\0')
    && typeof binding.generation === 'string' && binding.generation.length > 0
    && typeof binding.requestId === 'string' && /^[a-f0-9-]{16,64}$/u.test(binding.requestId);
}

function validReceiptStates(receipt: Record<string, unknown>): boolean {
  const states = ['pending', 'done', 'skipped'];
  return states.includes(receipt.lifecycle as string) && states.includes(receipt.taskComment as string)
    && states.includes(receipt.verification as string) && states.includes(receipt.summary as string)
    && ['pending', 'done'].includes(receipt.warningProjection as string)
    && Array.isArray(receipt.warnings) && !receipt.warnings.some((warning) => !validWarning(warning));
}

function validReceiptIdentity(receipt: Record<string, unknown>, taskId: string): boolean {
  return receipt.version === RECEIPT_VERSION && receipt.taskId === taskId && receipt.intent === 'complete'
    && typeof receipt.receiptId === 'string' && receipt.receiptId.length > 0
    && Number.isSafeInteger(receipt.revision) && Number(receipt.revision) >= 0;
}

export function validateTaskFinalizationReceipt(value: unknown, taskId: string): TaskFinalizationReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('receipt must be an object');
  const receipt = value as Record<string, unknown>;
  const requiredKeys = [
    'version', 'taskId', 'intent', 'receiptId', 'revision', 'lifecycle', 'taskComment',
    'verification', 'summary', 'warningProjection', 'warnings', 'updatedAt', 'lastError'
  ];
  if (receipt.controlBinding !== undefined) requiredKeys.push('controlBinding');
  if (Object.keys(receipt).sort().join('\0') !== requiredKeys.sort().join('\0')
    || !validReceiptIdentity(receipt, taskId)
    || !validReceiptStates(receipt)
    || typeof receipt.updatedAt !== 'string' || receipt.updatedAt.length === 0
    || !validReceiptError(receipt.lastError) || !validReceiptControlBinding(receipt.controlBinding)
  ) throw new Error('receipt schema is invalid');
  return receipt as TaskFinalizationReceipt;
}

function readReceipt(repoRoot: string, taskId: string): TaskFinalizationReceipt | null {
  const file = receiptPath(repoRoot, taskId);
  if (!file || !fs.existsSync(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  return validateTaskFinalizationReceipt(value, taskId);
}

function readTaskFinalizationReceipt(repoRoot: string, taskId: string): TaskFinalizationReceipt | null {
  return readReceipt(path.resolve(repoRoot), taskId);
}

function writeReceipt(repoRoot: string, receipt: TaskFinalizationReceipt): void {
  const target = receiptPath(repoRoot, receipt.taskId);
  if (!target) throw new Error(`TASK_FINALIZATION_TASK_NOT_FOUND: ${receipt.taskId}`);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* preserve the primary error */ }
    throw error;
  }
}

export function bindTaskFinalizationReceipt(
  repoRoot: string, taskId: string, controlBinding: Readonly<{ generation: string; requestId: string }>
): TaskFinalizationReceipt {
  const receipt = readReceipt(path.resolve(repoRoot), taskId);
  if (!receipt) throw new Error('TASK_FINALIZATION_PREPARATION_REQUIRED');
  return updateReceipt(path.resolve(repoRoot), receipt, { controlBinding, lastError: null });
}

function updateReceipt(
  repoRoot: string,
  receipt: TaskFinalizationReceipt,
  patch: Partial<Pick<TaskFinalizationReceipt, 'lifecycle' | 'taskComment' | 'verification' | 'summary' | 'warningProjection' | 'warnings' | 'controlBinding' | 'lastError'>>
): TaskFinalizationReceipt {
  const current = readReceipt(repoRoot, receipt.taskId);
  if (!current || current.receiptId !== receipt.receiptId) throw capabilityError(
    'FINALIZATION_SCOPE_INVALID',
    'finalization receipt does not belong to the current task'
  );
  const next = { ...current, ...patch, revision: current.revision + 1, updatedAt: now() };
  writeReceipt(repoRoot, next);
  return next;
}

function completedSteps(receipt: TaskFinalizationReceipt): FinalizationStep[] {
  return FINALIZATION_STEPS.filter((step) => stepState(receipt, step) !== 'pending');
}

function pendingSteps(receipt: TaskFinalizationReceipt): FinalizationStep[] {
  return FINALIZATION_STEPS.filter((step) => stepState(receipt, step) === 'pending');
}

function stepState(receipt: TaskFinalizationReceipt, step: FinalizationStep): FinalizationStepState {
  if (step === 'task-comment') return receipt.taskComment;
  return receipt[step];
}

function lifecycleStep(result: TaskLifecycleResult): TaskFinalizationStep {
  return {
    status: result.status,
    changed: result.changed,
    error: result.error ? errorOf(result.error, 'LIFECYCLE_FAILED') : null,
    completedSteps: result.completedSteps ?? [],
    pendingSteps: result.pendingSteps ?? [],
    warnings: (result.warnings ?? []).map((warning) => ({ ...warning, step: 'lifecycle', target: 'activity-log', severity: 'IMPORTANT' as const, retryable: true }))
  };
}

function commentStep(result: PlatformResult): TaskFinalizationStep {
  return {
    status: result.status,
    changed: result.changed,
    error: result.error ? errorOf(result.error, 'COMMENT_SYNC_FAILED') : null
  };
}

function verificationStep(result: TaskVerificationResult): TaskFinalizationStep {
  return {
    status: result.status,
    changed: false,
    error: result.status === 'pass' ? null : verificationFailure(result),
    warnings: result.invocations.flatMap(({ payload }) => {
      const checks: VerificationCheckView[] = (Array.isArray as (value: unknown) => boolean)(payload.checks) ? payload.checks! : [payload];
      return checks.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const check = item;
        if (!Array.isArray(check.warnings)) return [];
        return (check.warnings as unknown[]).filter((message: unknown): message is string => typeof message === 'string').map((message: string) => ({
          code: 'VERIFICATION_DIAGNOSTIC', message, retryable: true, step: 'verification',
          target: typeof check.checkId === 'string' ? check.checkId : String(check.type ?? 'check'), severity: 'IMPORTANT' as const
        }));
      });
    })
  };
}

function verificationFailure(result: TaskVerificationResult): FinalizationError {
  if (result.error) return errorOf(result.error, 'VERIFY_FAILED', result.status === 'blocked');
  const invocation = [...result.invocations].reverse().find((item) => item.status !== 'pass');
  const payload = invocation?.payload;
  const details = [payload?.message, payload?.summary, payload?.action]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  const code = result.status === 'blocked' || invocation?.status === 'blocked'
    ? 'CHECK_BLOCKED'
    : result.status === 'fail' ? 'CHECK_FAILED' : 'VERIFY_FAILED';
  return {
    code,
    message: details.length > 0 ? details.join(' - ') : `verification ${result.status}`,
    retryable: code === 'CHECK_BLOCKED'
  };
}

function warningFromError(
  step: string,
  error: FinalizationError,
  severity: OperationWarningSeverity = 'ACTION_REQUIRED'
): OperationWarning {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    step,
    target: step,
    severity
  };
}

function openWarnings(receipt: TaskFinalizationReceipt): readonly OperationWarning[] {
  return mergeOperationWarnings(
    receipt.warnings.filter((warning) => warning.status === 'open').map(({ status: _status, resolvedAt: _resolvedAt, ...warning }) => warning)
  );
}

function warningRecord(warning: OperationWarning, status: FinalizationWarning['status']): FinalizationWarning {
  return { ...warning, status, resolvedAt: status === 'resolved' ? now() : null };
}

function replaceWarning(
  receipt: TaskFinalizationReceipt,
  warning: OperationWarning,
  status: FinalizationWarning['status']
): readonly FinalizationWarning[] {
  const next = warningRecord(warning, status);
  const key = `${warning.step}\0${warning.code}\0${warning.target}`;
  return [
    ...receipt.warnings.filter((item) => `${item.step}\0${item.code}\0${item.target}` !== key),
    next
  ];
}

function resolveStepWarnings(receipt: TaskFinalizationReceipt, step: FinalizationStep): readonly FinalizationWarning[] {
  return receipt.warnings.map((warning) => warning.step === step && warning.status === 'open'
    ? { ...warning, status: 'resolved', resolvedAt: now() }
    : warning);
}

function verificationWarnings(result: TaskVerificationResult): readonly OperationWarning[] {
  const warnings: OperationWarning[] = [];
  for (const invocation of result.invocations) {
    const checks = Array.isArray(invocation.payload.checks) ? invocation.payload.checks : [invocation.payload];
    for (const value of checks) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const check = value as Record<string, unknown>;
      const status = check.effectiveStatus ?? check.status;
      const target = typeof check.checkId === 'string' && check.checkId ? check.checkId : typeof check.type === 'string' ? check.type : null;
      if (!target || status === 'pass') continue;
      const blocked = status === 'blocked';
      const message = [check.reason, check.message, check.action]
        .filter((item): item is string => typeof item === 'string' && item.length > 0)
        .join(' - ');
      warnings.push({
        step: 'verification', target, code: blocked ? 'CHECK_BLOCKED' : 'CHECK_FAILED',
        retryable: blocked, severity: 'ACTION_REQUIRED',
        message: message || `verification ${String(status)}`
      });
    }
  }
  return mergeOperationWarnings(warnings);
}

function collectVerificationObservations(result: TaskVerificationResult): Map<string, 'pass' | OperationWarning> {
  const observed = new Map<string, 'pass' | OperationWarning>();
  for (const invocation of result.invocations) {
    const checks = Array.isArray(invocation.payload.checks) ? invocation.payload.checks : [invocation.payload];
    for (const value of checks) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const check = value as Record<string, unknown>;
      const target = typeof check.checkId === 'string' && check.checkId ? check.checkId : typeof check.type === 'string' ? check.type : null;
      if (!target) continue;
      const status = check.effectiveStatus ?? check.status;
      if (status === 'pass') observed.set(target, 'pass');
    }
  }
  for (const warning of verificationWarnings(result)) observed.set(warning.target, warning);
  return observed;
}

function applyObservedVerificationWarnings(
  receipt: TaskFinalizationReceipt,
  observed: ReadonlyMap<string, 'pass' | OperationWarning>
): readonly FinalizationWarning[] {
  let warnings = [...receipt.warnings];
  for (const [target, current] of observed) {
    if (current === 'pass') {
      warnings = warnings.map((warning) => warning.step === 'verification' && warning.target === target && warning.status === 'open'
        ? { ...warning, status: 'resolved', resolvedAt: now() }
        : warning);
      continue;
    }
    warnings = warnings.map((warning) => warning.step === 'verification' && warning.target === target
      && warning.status === 'open' && warning.code !== current.code
      ? { ...warning, status: 'resolved', resolvedAt: now() }
      : warning);
    const key = warningKey(current);
    warnings = [...warnings.filter((warning) => warningKey(warning) !== key), warningRecord(current, 'open')];
  }
  return warnings;
}

function applyVerificationWarnings(
  receipt: TaskFinalizationReceipt,
  result: TaskVerificationResult
): readonly FinalizationWarning[] {
  if (result.status === 'pass') return resolveStepWarnings(receipt, 'verification');
  const observed = collectVerificationObservations(result);
  if (observed.size === 0) {
    return replaceWarning(receipt, warningFromError('verification', verificationFailure(result)), 'open');
  }
  return applyObservedVerificationWarnings(receipt, observed);
}

function shouldRunBackfill(receipt: TaskFinalizationReceipt): boolean {
  return receipt.lifecycle !== 'done'
    || receipt.taskComment === 'pending'
    || receipt.verification === 'pending'
    || receipt.warnings.some((warning) => warning.step === 'backfill' && warning.status === 'open');
}

function issueCapability(receipt: TaskFinalizationReceipt, scope: Exclude<FinalizationStep, 'lifecycle'> | 'warning-projection'): FinalizationCapability {
  return {
    receiptId: receipt.receiptId,
    baseRevision: receipt.revision,
    scope,
    nonce: randomUUID(),
    issuedAt: now()
  };
}

function capabilityError(code: 'FINALIZATION_CAPABILITY_STALE' | 'FINALIZATION_SCOPE_INVALID', message: string): Error {
  const error = new Error(message);
  error.name = 'TaskFinalizationCapabilityError';
  Object.assign(error, { code });
  return error;
}

function hasFinalizationTaskDocument(repoRoot: string, taskId: string): boolean {
  const resolved = resolveTaskRef(taskId, { repoRoot });
  if (!resolved.ok || (resolved.state !== 'active' && resolved.state !== 'completed')) return false;
  try {
    const journal = JSON.parse(fs.readFileSync(path.join(resolved.taskDir, '.task-lifecycle.json'), 'utf8')) as Record<string, unknown>;
    return journal.taskId === taskId && journal.intent === 'complete';
  } catch { return resolved.state === 'completed'; }
}

function mutationKeys(value: FinalizationMutation): string[] {
  return Object.keys(value).sort();
}

function validateMutationScope(current: TaskFinalizationReceipt, mutation: FinalizationMutation): void {
  if (mutation.scope === 'task-comment') {
    if (current.taskComment !== 'pending') throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability scope task-comment is not pending');
    const expected = mutation.operation === 'succeeded' ? ['operation', 'scope', 'state'] : ['error', 'operation', 'scope'];
    if (mutationKeys(mutation).join('\0') !== expected.join('\0')) throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability mutation shape is invalid');
    if (mutation.operation === 'succeeded' && mutation.state !== 'done' && mutation.state !== 'skipped') {
      throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability transition is invalid');
    }
  } else if (mutation.scope === 'verification') {
    if (current.verification !== 'pending') throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability scope verification is not pending');
    const expected = mutation.operation === 'succeeded' ? ['operation', 'scope'] : ['error', 'operation', 'scope'];
    if (mutationKeys(mutation).join('\0') !== expected.join('\0')) throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability mutation shape is invalid');
  } else {
    if (current.warningProjection !== 'pending') throw capabilityError('FINALIZATION_SCOPE_INVALID', 'warning projection capability is not pending');
    const expected = mutation.operation === 'succeeded' ? ['operation', 'scope'] : ['error', 'operation', 'scope'];
    if (mutationKeys(mutation).join('\0') !== expected.join('\0')) throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability mutation shape is invalid');
  }
}

function validateCapabilityMutation(
  current: TaskFinalizationReceipt,
  capability: FinalizationCapability,
  mutation: FinalizationMutation
): void {
  if (capability.receiptId !== current.receiptId) throw capabilityError(
    'FINALIZATION_SCOPE_INVALID',
    'finalization mutation belongs to a different task receipt'
  );
  if (capability.scope !== mutation.scope) {
    throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability mutation scope does not match its capability');
  }
  if (mutation.operation !== 'succeeded' && mutation.operation !== 'failed') {
    throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability operation is invalid');
  }
  validateMutationScope(current, mutation);
  if (mutation.operation === 'failed' && (!mutation.error.code || !mutation.error.message || typeof mutation.error.retryable !== 'boolean')) {
    throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability failure detail is invalid');
  }
}

function mutationPatch(current: TaskFinalizationReceipt, mutation: FinalizationMutation): Partial<Pick<TaskFinalizationReceipt, 'taskComment' | 'verification' | 'warningProjection' | 'warnings' | 'lastError'>> {
  if (mutation.scope === 'task-comment') {
    if (mutation.operation === 'succeeded') {
      const warnings = resolveStepWarnings(current, 'task-comment');
      const retryWithResolvedWarning = mutation.state === 'done'
        && current.warnings.some((warning) => warning.step === 'task-comment' && warning.status === 'open');
      return {
        taskComment: retryWithResolvedWarning ? 'pending' : mutation.state,
        warningProjection: warnings.length > 0 || retryWithResolvedWarning ? 'pending' : 'done',
        warnings,
        lastError: null
      };
    }
    const warnings = replaceWarning(current, warningFromError('task-comment', mutation.error), 'open');
    return { taskComment: 'pending', warningProjection: 'pending', warnings, lastError: mutation.error };
  }
  if (mutation.scope === 'verification') {
    if (mutation.operation === 'succeeded') {
      const resolvedTaskWarning = current.warnings.some((warning) => warning.step === 'verification' && warning.status === 'open');
      const warnings = resolveStepWarnings(current, 'verification');
      return {
        verification: 'done',
        taskComment: resolvedTaskWarning ? 'pending' : current.taskComment,
        warningProjection: warnings.length > 0 ? 'pending' : 'done',
        warnings,
        lastError: null
      };
    }
    const warnings = replaceWarning(current, warningFromError('verification', mutation.error), 'open');
    return { verification: 'pending', taskComment: 'pending', warningProjection: 'pending', warnings, lastError: mutation.error };
  }
  return mutation.operation === 'succeeded'
    ? { warningProjection: 'done', lastError: null }
    : { warningProjection: 'pending', lastError: mutation.error };
}

function mutateFinalizationReceipt(
  repoRoot: string,
  receipt: TaskFinalizationReceipt,
  capability: FinalizationCapability,
  mutation: FinalizationMutation
): TaskFinalizationReceipt {
  if (!hasFinalizationTaskDocument(repoRoot, receipt.taskId)) {
    throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability requires an active task or a completed task');
  }
  const current = readReceipt(repoRoot, receipt.taskId);
  if (!current || current.receiptId !== receipt.receiptId || current.revision !== receipt.revision) {
    throw capabilityError('FINALIZATION_CAPABILITY_STALE', 'finalization receipt revision is stale');
  }
  validateCapabilityMutation(current, capability, mutation);
  return updateReceipt(repoRoot, current, mutationPatch(current, mutation));
}

function applyFinalizationReceiptMutation(
  repoRoot: string,
  receipt: TaskFinalizationReceipt,
  capability: FinalizationCapability,
  mutation: FinalizationMutation
): TaskFinalizationReceipt {
  if (!hasFinalizationTaskDocument(repoRoot, receipt.taskId)) {
    throw capabilityError('FINALIZATION_SCOPE_INVALID', 'finalization capability requires an active task or a completed task');
  }
  return mutateFinalizationReceipt(repoRoot, receipt, capability, mutation);
}

function warningKey(warning: Pick<FinalizationWarning, 'step' | 'code' | 'target'>): string {
  return `${warning.step}\0${warning.code}\0${warning.target}`;
}

function reconcileWarningProjection(repoRoot: string, taskId: string, receipt: TaskFinalizationReceipt): TaskFinalizationReceipt {
  if (receipt.warningProjection === 'done') return receipt;
  const warnings = [...new Map(receipt.warnings.map((warning) => [warningKey(warning), warning])).values()];
  for (const warning of warnings) {
    try {
      const superseded = warning.status === 'resolved' && receipt.warnings.some((item) =>
        item.status === 'open' && item.step === warning.step && item.target === warning.target && item.code !== warning.code
      );
      const projected = projectFinalizationWarning(taskId, warning, { repoRoot, resolution: superseded ? 'superseded' : 'passed' });
      if (projected.status === 'failed') {
        const detail: FinalizationError = {
          code: projected.error?.code || 'FINALIZATION_WARNING_PROJECTION_FAILED',
          message: projected.error?.message || 'workflow warning projection failed',
          retryable: true
        };
        const capability = issueCapability(receipt, 'warning-projection');
        return mutateFinalizationReceipt(repoRoot, receipt, capability, { scope: 'warning-projection', operation: 'failed', error: detail });
      }
    } catch (error) {
      const detail = errorOf(error, 'FINALIZATION_WARNING_PROJECTION_FAILED', true);
      try {
        const capability = issueCapability(receipt, 'warning-projection');
        return mutateFinalizationReceipt(repoRoot, receipt, capability, { scope: 'warning-projection', operation: 'failed', error: detail });
      }
      catch { return receipt; }
    }
  }
  try {
    const capability = issueCapability(receipt, 'warning-projection');
    return mutateFinalizationReceipt(repoRoot, receipt, capability, { scope: 'warning-projection', operation: 'succeeded' });
  }
  catch { return receipt; }
}

type PendingTaskCommentInput = {
  repoRoot: string;
  taskId: string;
  agent: string;
  receipt: TaskFinalizationReceipt;
  receiptUpdated?: (receipt: TaskFinalizationReceipt) => void;
  projection?: TaskCompletionProjection;
  refreshProjection?: () => TaskCompletionProjection | undefined;
  commentSync: typeof syncPlatformComment;
};

async function completeTaskCommentSync(
  input: PendingTaskCommentInput,
  result: PlatformResult,
  step: TaskFinalizationStep
): Promise<TaskCommentSyncOutcome> {
  const skipped = result.error?.code === 'ISSUE_NOT_LINKED';
  let receipt = mutateFinalizationReceipt(input.repoRoot, input.receipt, issueCapability(input.receipt, 'task-comment'), {
    scope: 'task-comment', operation: 'succeeded', state: skipped ? 'skipped' : 'done'
  });
  input.receiptUpdated?.(receipt);
  receipt = reconcileWarningProjection(input.repoRoot, input.taskId, receipt);
  input.receiptUpdated?.(receipt);
  if (!skipped && receipt.taskComment === 'pending') {
    const retry = await syncPendingTaskComment({
      ...input,
      receipt,
      projection: input.refreshProjection?.() ?? input.projection
    });
    return { ...retry, changed: result.changed || retry.changed };
  }
  return { receipt, step: skipped ? { ...step, status: 'skipped' } : step, changed: result.changed, error: null };
}

function failTaskCommentSync(
  input: PendingTaskCommentInput,
  result: PlatformResult,
  step: TaskFinalizationStep
): TaskCommentSyncOutcome {
  const detail = step.error ?? { code: 'COMMENT_SYNC_FAILED', message: 'task comment synchronization failed', retryable: true };
  let receipt = mutateFinalizationReceipt(input.repoRoot, input.receipt, issueCapability(input.receipt, 'task-comment'), {
    scope: 'task-comment', operation: 'failed', error: detail
  });
  input.receiptUpdated?.(receipt);
  receipt = reconcileWarningProjection(input.repoRoot, input.taskId, receipt);
  input.receiptUpdated?.(receipt);
  return { receipt, step, changed: result.changed, error: detail };
}

function handleTaskCommentSyncResult(
  input: PendingTaskCommentInput,
  result: PlatformResult
): Promise<TaskCommentSyncOutcome> | TaskCommentSyncOutcome {
  const step = commentStep(result);
  if (result.status === 'applied' || result.status === 'no-op') return completeTaskCommentSync(input, result, step);
  return failTaskCommentSync(input, result, step);
}

async function syncPendingTaskComment(input: PendingTaskCommentInput): Promise<TaskCommentSyncOutcome> {
  const { repoRoot, taskId, agent, commentSync } = input;
  let receipt = input.receipt;
  if (input.receipt.taskComment !== 'pending') {
    return {
      receipt: input.receipt,
      step: { status: input.receipt.taskComment === 'skipped' ? 'skipped' : 'no-op', changed: false, error: null },
      changed: false,
      error: null
    };
  }
  try {
    const result = await commentSync(taskId, {
      kind: 'task', agent, cwd: repoRoot, dependency: 'required',
      ...(input.projection ? {
        taskProjection: {
          content: input.projection.content,
          sha256: createHash('sha256').update(input.projection.content).digest('hex')
        }
      } : {})
    });
    return await handleTaskCommentSyncResult({
      ...input,
      receipt: input.receipt,
      receiptUpdated: (updated) => { receipt = updated; }
    }, result);
  } catch (error) {
    const detail = errorOf(error, 'COMMENT_SYNC_FAILED', true);
    try {
      receipt = mutateFinalizationReceipt(repoRoot, receipt, issueCapability(receipt, 'task-comment'), {
        scope: 'task-comment', operation: 'failed', error: detail
      });
      receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
      return { receipt, step: { status: 'blocked', changed: false, error: detail }, changed: false, error: detail };
    } catch { /* preserve the primary error */ }
    return { receipt, step: { status: 'blocked', changed: false, error: detail }, changed: false, error: detail };
  }
}

function readDeliverySummary(taskDir: string, taskId: string): { body: string; sha256: string } {
  const file = path.join(taskDir, '.delivery-summary.json');
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error('delivery summary staging record is unavailable'), { code: 'SUMMARY_STAGING_INVALID' });
  }
  if (value.taskId !== taskId || !value.content || typeof value.contentSha256 !== 'string') {
    throw Object.assign(new Error('delivery summary staging record is invalid'), { code: 'SUMMARY_STAGING_INVALID' });
  }
  let content;
  try { content = parseDeliverySummaryContent(value.content); }
  catch { throw Object.assign(new Error('delivery summary staging payload is invalid'), { code: 'SUMMARY_STAGING_INVALID' }); }
  if (content.taskId !== taskId || createHash('sha256').update(JSON.stringify(content)).digest('hex') !== value.contentSha256) {
    throw Object.assign(new Error('delivery summary staging digest does not match payload'), { code: 'SUMMARY_STAGING_INVALID' });
  }
  const body = renderDeliverySummaryContent(content);
  const canonical = canonicalizeSummaryBody(body);
  if (!canonical.ok) throw Object.assign(new Error('delivery summary staging body is not canonical'), { code: 'SUMMARY_STAGING_INVALID' });
  const digest = createHash('sha256').update(canonical.value).digest('hex');
  return { body: canonical.value, sha256: digest };
}

function recordSummaryFailure(repoRoot: string, receipt: TaskFinalizationReceipt, error: FinalizationError): TaskFinalizationReceipt {
  const warning = warningFromError('summary', error);
  const alreadyOpen = receipt.warnings.some((item) => item.step === warning.step && item.code === warning.code && item.target === warning.target && item.status === 'open');
  const warnings = replaceWarning(receipt, warning, 'open');
  return updateReceipt(repoRoot, receipt, { summary: 'pending', taskComment: alreadyOpen ? receipt.taskComment : 'pending', warningProjection: 'pending', warnings, lastError: error });
}

function applySummarySuccess(repoRoot: string, receipt: TaskFinalizationReceipt, result: PlatformResult, step: TaskFinalizationStep): { receipt: TaskFinalizationReceipt; step: TaskFinalizationStep; changed: boolean; error: null } {
  const skipped = result.error?.code === 'ISSUE_NOT_LINKED';
  const resolvedWarning = receipt.warnings.some((warning) => warning.step === 'summary' && warning.status === 'open');
  const warnings = resolveStepWarnings(receipt, 'summary');
  receipt = updateReceipt(repoRoot, receipt, {
    summary: skipped ? 'skipped' : 'done',
    taskComment: resolvedWarning ? 'pending' : receipt.taskComment,
    warningProjection: warnings.some((warning) => warning.status === 'open') || resolvedWarning ? 'pending' : 'done',
    warnings, lastError: null
  });
  return { receipt, step: skipped ? { ...step, status: 'skipped' } : step, changed: result.changed, error: null };
}

async function syncPendingSummary(input: {
  repoRoot: string;
  taskId: string;
  agent: string;
  receipt: TaskFinalizationReceipt;
  commentSync: typeof syncPlatformComment;
}): Promise<{ receipt: TaskFinalizationReceipt; step: TaskFinalizationStep; changed: boolean; error: FinalizationError | null }> {
  let { receipt } = input;
  try {
    const resolved = resolveTaskRef(input.taskId, { repoRoot: input.repoRoot });
    if (!resolved.ok || (resolved.state !== 'active' && resolved.state !== 'completed')) throw Object.assign(new Error('task is unavailable for summary sync'), { code: 'SUMMARY_STAGING_INVALID' });
    if (!fs.existsSync(path.join(resolved.taskDir, '.delivery-summary.json'))) {
      receipt = updateReceipt(input.repoRoot, receipt, { summary: 'skipped', lastError: null });
      return { receipt, step: { status: 'skipped', changed: false, error: null }, changed: false, error: null };
    }
    if (!taskIssueIdentity(parseTaskFrontmatter(fs.readFileSync(resolved.taskMdPath, 'utf8')))) {
      receipt = updateReceipt(input.repoRoot, receipt, {
        summary: 'skipped', lastError: null
      });
      return { receipt, step: { status: 'skipped', changed: false, error: null }, changed: false, error: null };
    }
    const summary = readDeliverySummary(resolved.taskDir, input.taskId);
    const result = await input.commentSync(input.taskId, {
      kind: 'summary', agent: input.agent, body: summary.body, cwd: input.repoRoot,
      summaryAuthorization: { sha256: summary.sha256 },
      dependency: 'required'
    });
    const step = commentStep(result);
    if (result.status === 'applied' || result.status === 'no-op') {
      return applySummarySuccess(input.repoRoot, receipt, result, step);
    }
    const error = step.error ?? { code: 'SUMMARY_SYNC_FAILED', message: 'delivery summary synchronization failed', retryable: true };
    receipt = recordSummaryFailure(input.repoRoot, receipt, error);
    return { receipt, step, changed: result.changed, error };
  } catch (cause) {
    const error = errorOf(cause, 'SUMMARY_SYNC_FAILED', true);
    try {
      receipt = recordSummaryFailure(input.repoRoot, receipt, error);
    } catch { /* preserve primary error */ }
    return { receipt, step: { status: 'blocked', changed: false, error }, changed: false, error };
  }
}

function terminalClassification(hardError: boolean | undefined, resultError: FinalizationError | null, pendingCount: number, postLifecyclePending: boolean, blocked: boolean): { status: TaskFinalizationResult['status']; result: TaskFinalizationResult['result'] } {
  if (hardError) {
    const status = resultError?.retryable ? 'blocked' : 'failed';
    return { status, result: status };
  }
  if (postLifecyclePending) return { status: 'completed', result: 'completed_with_warnings' };
  if (pendingCount === 0) return { status: 'completed', result: 'completed' };
  const status = blocked ? 'blocked' : 'failed';
  return { status, result: status };
}

function terminalStepDetails(receipt: TaskFinalizationReceipt, steps: Partial<Pick<TaskFinalizationResult, 'backfill' | 'lifecycle' | 'taskComment' | 'verification' | 'summary'>>) {
  return {
    blocked: [steps.backfill, steps.lifecycle, steps.taskComment, steps.verification, steps.summary].some((step) => step?.status === 'blocked'),
    warnings: mergeOperationWarnings(openWarnings(receipt), steps.lifecycle?.warnings ?? [], steps.verification?.warnings ?? []),
    backfill: steps.backfill ?? null, lifecycle: steps.lifecycle ?? null, taskComment: steps.taskComment ?? null,
    verification: steps.verification ?? null, summary: steps.summary ?? null
  };
}

function terminalResult(
  taskId: string,
  receipt: TaskFinalizationReceipt,
  steps: Partial<Pick<TaskFinalizationResult, 'backfill' | 'lifecycle' | 'taskComment' | 'verification' | 'summary'>>,
  changed: boolean,
  error: FinalizationError | null = null
): TaskFinalizationResult {
  const pending = pendingSteps(receipt);
  const details = terminalStepDetails(receipt, steps);
  const postLifecyclePending = receipt.lifecycle === 'done' && (pending.some((step) => step !== 'lifecycle') || receipt.warningProjection === 'pending');
  const terminalVerificationPending = receipt.lifecycle === 'done' && receipt.verification === 'pending';
  const resultError = error ?? (terminalVerificationPending ? steps.verification?.error : null) ?? null;
  const hardError = error?.code.startsWith('FINALIZATION_') || error?.code === 'TASK_FINALIZATION_RECEIPT_INVALID'
    || terminalVerificationPending;
  return {
    status: terminalClassification(hardError, resultError, pending.length, postLifecyclePending, details.blocked).status,
    changed,
    taskId,
    backfill: details.backfill,
    lifecycle: details.lifecycle,
    taskComment: details.taskComment,
    verification: details.verification,
    summary: details.summary,
    completedSteps: completedSteps(receipt),
    pendingSteps: pending,
    result: terminalClassification(hardError, resultError, pending.length, postLifecyclePending, details.blocked).result,
    warnings: details.warnings,
    error: hardError ? resultError : postLifecyclePending ? null : resultError
  };
}

function preparedResult(
  taskId: string,
  receipt: TaskFinalizationReceipt,
  steps: Partial<Pick<TaskFinalizationResult, 'backfill' | 'lifecycle' | 'taskComment' | 'verification' | 'summary'>>,
  changed: boolean
): TaskFinalizationResult {
  return {
    status: 'prepared', changed, taskId,
    backfill: steps.backfill ?? null,
    lifecycle: steps.lifecycle ?? null,
    taskComment: steps.taskComment ?? null,
    verification: steps.verification ?? null,
    summary: steps.summary ?? null,
    completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt),
    result: 'prepared', warnings: mergeOperationWarnings(openWarnings(receipt), steps.lifecycle?.warnings ?? []), error: null
  };
}

function validateIssueSync(taskId: string, synced: IssueResult): TaskFinalizationResult | null {
  const issueOperations = synced.operations as Array<{ name: string; status: string; reasonCode: string | null; value?: unknown }>;
  const badOperation = issueOperations?.find((operation) =>
    ['requirements', 'issue-type', 'fields'].includes(operation.name)
    && operation.status !== 'applied' && operation.status !== 'no-op'
    && !(operation.name === 'requirements' && operation.status === 'skipped' && operation.reasonCode === 'NO_REQUIREMENTS_ANCHOR')
    && !(!synced.capabilities.push && ['issue-type', 'fields'].includes(operation.name)
      && operation.status === 'skipped' && operation.reasonCode === 'PUSH_REQUIRED')
  );
  if ((synced.status !== 'applied' && synced.status !== 'no-op') || synced.error || badOperation) {
    const error = synced.error ?? {
      code: badOperation?.reasonCode || 'FINALIZATION_ISSUE_METADATA_UNCONFIRMED',
      message: `Required Issue metadata operation '${badOperation?.name ?? 'sync'}' was not confirmed`,
      retryable: true
    };
    return failed(taskId, errorOf(error, 'FINALIZATION_ISSUE_METADATA_FAILED', true));
  }
  if (!synced.capabilities.push) {
    const missingCapabilitySkip = ['issue-type', 'fields'].find((name) => !issueOperations?.some((operation) =>
      operation.name === name && operation.status === 'skipped' && operation.reasonCode === 'PUSH_REQUIRED'
    ));
    if (missingCapabilitySkip) return failed(taskId, {
      code: 'FINALIZATION_ISSUE_METADATA_UNCONFIRMED',
      message: `Issue metadata operation '${missingCapabilitySkip}' did not report the required PUSH_REQUIRED capability skip`,
      retryable: true
    });
  }
  return null;
}

function issueFieldsExpected(value: unknown, fallback: NonNullable<IssueResult['issue']>['fields'] | undefined) {
  return value && typeof value === 'object' ? value as Record<string, string | number> : fallback;
}

function validateIssueRereadField(taskId: string, name: string, operation: { value?: unknown }, synced: IssueResult, remote: NonNullable<IssueResult['issue']>): TaskFinalizationResult | null {
  const before = synced.issue;
  if (name === 'requirements') {
    const expected = typeof operation.value === 'string' ? operation.value : before?.body;
    if (expected === undefined || remote.body !== expected) return failed(taskId, {
      code: 'FINALIZATION_ISSUE_REQUIREMENTS_UNCONFIRMED', message: 'Issue requirements did not match the verified target', retryable: true
    });
  } else if (name === 'issue-type') {
    const expected = typeof operation.value === 'string' ? operation.value : before?.issueType;
    if (!expected || remote.issueType !== expected) return failed(taskId, {
      code: 'FINALIZATION_ISSUE_TYPE_UNCONFIRMED', message: 'Issue Type did not match the verified target', retryable: true
    });
  } else {
    const expected = issueFieldsExpected(operation.value, before?.fields);
    if (!expected || Object.entries(expected).some(([field, value]) => remote.fields[field] !== value)) return failed(taskId, {
      code: 'FINALIZATION_ISSUE_FIELDS_UNCONFIRMED', message: 'Pinned Issue fields did not match the verified target', retryable: true
    });
  }
  return null;
}

function validateIssueReread(taskId: string, synced: IssueResult, remote: NonNullable<IssueResult['issue']>): TaskFinalizationResult | null {
  const issueOperations = synced.operations as Array<{ name: string; status: string; reasonCode: string | null; value?: unknown }>;
  const rereadNames = synced.capabilities.push ? ['requirements', 'issue-type', 'fields'] : ['requirements'];
  for (const name of rereadNames) {
    const operation = issueOperations?.find((candidate) => candidate.name === name);
    if (!operation) return failed(taskId, {
      code: 'FINALIZATION_ISSUE_METADATA_UNCONFIRMED',
      message: `Required Issue metadata operation '${name}' was not reported`, retryable: true
    });
    const fieldError = validateIssueRereadField(taskId, name, operation, synced, remote);
    if (fieldError) return fieldError;
  }
  return null;
}

async function syncFinalizationIssue(taskId: string, request: TaskFinalizationRequest, repoRoot: string, issueIdentity: NonNullable<ReturnType<typeof taskIssueIdentity>>, issueSync: typeof syncPlatformIssue, issueInspect: typeof inspectPlatformIssue): Promise<TaskFinalizationResult | null> {
  let synced: IssueResult;
  try {
    synced = await issueSync(taskId, {
      agent: request.agent, cwd: repoRoot, requirements: true, issueType: true, fields: true, dependency: 'required'
    } satisfies IssueSyncOptions);
  } catch (error) {
    const detail = errorOf(error, 'FINALIZATION_ISSUE_METADATA_FAILED', true);
    return failed(taskId, detail);
  }
  const syncError = validateIssueSync(taskId, synced);
  if (syncError) return syncError;
  let inspected: IssueResult;
  try { inspected = await issueInspect(taskId, { cwd: repoRoot }); }
  catch (error) { return failed(taskId, errorOf(error, 'FINALIZATION_ISSUE_INSPECT_FAILED', true)); }
  if (inspected.status !== 'no-op' || inspected.error || !inspected.issue
    || !resourceIdentityEquals(inspected.issue.identity, issueIdentity)) {
    return failed(taskId, inspected.error ?? {
      code: 'FINALIZATION_ISSUE_IDENTITY_UNCONFIRMED',
      message: 'Required Issue metadata could not be reread under the bound Issue identity',
      retryable: true
    });
  }
  return validateIssueReread(taskId, synced, inspected.issue);
}

function backfillException(taskId: string, repoRoot: string, receipt: TaskFinalizationReceipt, changed: boolean, error: unknown): TaskFinalizationResult {
  const detail = errorOf(error, 'COMPLETION_BACKFILL_FAILED', true);
  if (receipt.lifecycle === 'done') {
    const warnings = replaceWarning(receipt, warningFromError('backfill', detail), 'open');
    receipt = updateReceipt(repoRoot, receipt, { warningProjection: 'pending', warnings, lastError: detail });
    receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
    return terminalResult(taskId, receipt, {
      backfill: { status: 'blocked', changed: false, error: detail }
    }, changed, detail);
  }
  return failed(taskId, detail, {
    backfill: { status: detail.retryable ? 'blocked' : 'failed', changed: false, error: detail },
    completedSteps: completedSteps(receipt),
    pendingSteps: pendingSteps(receipt)
  });
}

function resolveBackfillWarnings(repoRoot: string, receipt: TaskFinalizationReceipt): TaskFinalizationReceipt {

  if (receipt.warnings.some((warning) => warning.step === 'backfill' && warning.status === 'open')) {
    const warnings = receipt.warnings.map((warning) => warning.step === 'backfill' && warning.status === 'open'
      ? { ...warning, status: 'resolved' as const, resolvedAt: now() }
      : warning);
    receipt = updateReceipt(repoRoot, receipt, { warningProjection: 'pending', warnings, lastError: null });
  }
  return receipt;
}

function backfillFailure(taskId: string, repoRoot: string, receipt: TaskFinalizationReceipt, changed: boolean, result: PlatformResult, backfillResult: TaskFinalizationStep): TaskFinalizationResult | null {
  const issueNotLinked = result.status === 'no-op' && result.error?.code === 'ISSUE_NOT_LINKED';
  if (!issueNotLinked && (result.status !== 'applied' && result.status !== 'no-op' || result.error)) {
    const detail = backfillResult.error ?? {
      code: 'COMPLETION_BACKFILL_FAILED', message: 'completion artifact backfill did not reach a successful terminal result', retryable: true
    };
    if (receipt.lifecycle !== 'done') return failed(taskId, detail, {
      backfill: backfillResult,
      completedSteps: completedSteps(receipt),
      pendingSteps: pendingSteps(receipt)
    });
    const warnings = replaceWarning(receipt, warningFromError('backfill', detail), 'open');
    receipt = updateReceipt(repoRoot, receipt, { warningProjection: 'pending', warnings, lastError: detail });
    receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
    if (!detail.retryable) return failed(taskId, detail, {
      changed, backfill: backfillResult, completedSteps: completedSteps(receipt),
      pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt)
    });
    return terminalResult(taskId, receipt, { backfill: backfillResult }, changed, detail);
  }
return null;
}

async function prepareBackfill(taskId: string, request: TaskFinalizationRequest, repoRoot: string, receipt: TaskFinalizationReceipt, backfill: typeof backfillCompletionComments): Promise<TaskFinalizationResult | { receipt: TaskFinalizationReceipt; changed: boolean; backfillResult: TaskFinalizationStep | null }> {
  let changed = false;
  let backfillResult: TaskFinalizationStep | null;
  let runBackfill = shouldRunBackfill(receipt);
  if (!runBackfill && receipt.lifecycle === 'done') {
    const eligibility = inspectCompletionBackfillEligibility(taskId, { cwd: repoRoot });
    if (eligibility.status === 'failed') return failed(taskId, eligibility.error!, {
      completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt)
    });
    runBackfill = eligibility.eligible;
  }
  if (receipt.lifecycle === 'done' && runBackfill && receipt.summary === 'done') {
    receipt = updateReceipt(repoRoot, receipt, { summary: 'pending' });
  }
  if (runBackfill) try {
    const result = await backfill(taskId, { agent: request.agent, cwd: repoRoot });
    backfillResult = commentStep(result);
    const failure = backfillFailure(taskId, repoRoot, receipt, changed, result, backfillResult);
    if (failure) return failure;
    changed = result.changed;
    receipt = resolveBackfillWarnings(repoRoot, receipt);
    if (result.changed && receipt.taskComment !== 'pending') {
      receipt = updateReceipt(repoRoot, receipt, { taskComment: 'pending' });
    }
  } catch (error) {
    return backfillException(taskId, repoRoot, receipt, changed, error);
  } else backfillResult = { status: 'no-op', changed: false, error: null };

  return { receipt, changed, backfillResult };
}

async function prepareActiveTask(taskId: string, request: TaskFinalizationRequest, options: TaskFinalizationOptions, repoRoot: string, receipt: TaskFinalizationReceipt): Promise<TaskFinalizationResult | null> {
  const issueSync = options.issueSync ?? syncPlatformIssue;
  const issueInspect = options.issueInspect ?? inspectPlatformIssue;
  const preflightState = resolveTaskRef(taskId, { repoRoot });
  if (options.preflight && preflightState.ok && preflightState.state === 'active') {
    try {
      const preflight = await options.preflight(
        { taskRef: taskId, event: 'complete-task.preflight' },
        { repoRoot }
      );
      if (preflight.status !== 'pass') {
        const detail = verificationFailure(preflight);
        return failed(taskId, detail, {
          lifecycle: null,
          taskComment: null,
          verification: null,
          completedSteps: completedSteps(receipt),
          pendingSteps: pendingSteps(receipt)
        });
      }
    } catch (error) {
      return failed(taskId, errorOf(error, 'TASK_FINALIZATION_PREFLIGHT_FAILED', true));
    }
  }

  if (preflightState.ok && preflightState.state === 'active') {
    const recovery = await recoverPlatformOperations(taskId, 'all', { agent: request.agent, cwd: repoRoot });
    if (recovery.status !== 'applied' && recovery.status !== 'no-op') {
      return failed(taskId, recovery.error ? { ...recovery.error, retryable: true } : {
        code: 'PLATFORM_OPERATION_RECOVERY_PENDING',
        message: 'Pending platform operations remain unresolved',
        retryable: true
      });
    }
    const taskContent = fs.readFileSync(preflightState.taskMdPath, 'utf8');
    const taskFrontmatter = parseTaskFrontmatter(taskContent);
    const issueIdentity = taskIssueIdentity(taskFrontmatter);
    if (issueIdentity) {
      const issueResult = await syncFinalizationIssue(taskId, request, repoRoot, issueIdentity, issueSync, issueInspect);
      if (issueResult) return issueResult;
    }
  }

  return null;
}

function prepareLifecycle(taskId: string, request: TaskFinalizationRequest, options: TaskFinalizationOptions, repoRoot: string, receipt: TaskFinalizationReceipt, changed: boolean, backfillResult: TaskFinalizationStep | null, lifecycle: typeof applyTaskLifecycle): TaskFinalizationResult | { receipt: TaskFinalizationReceipt; changed: boolean; lifecycleResult: TaskFinalizationStep | null; projection: TaskCompletionProjection | undefined } {
  let lifecycleResult: TaskFinalizationStep | null = null;
  let projection: TaskCompletionProjection | undefined;
  try {
    const resolved = resolveTaskRef(taskId, { repoRoot });
    if (resolved.ok && resolved.state === 'completed') {
      lifecycleResult = { status: 'no-op', changed: false, error: null };
      receipt = updateReceipt(repoRoot, receipt, { lifecycle: 'done', lastError: null });
    } else {
      const result = lifecycle(
        { taskRef: taskId, intent: 'complete', agent: request.agent },
        {
          repoRoot,
          prepareOnly: true,
          ...(options.controlRoot ? { controlRoot: options.controlRoot } : {}),
          ...(options.controlProject ? { controlProject: options.controlProject } : {}),
          ...(options.metadataProvider ? { metadataProvider: options.metadataProvider } : {})
        }
      );
      lifecycleResult = lifecycleStep(result);
      if (result.status !== 'applied' && result.status !== 'no-op') {
        receipt = updateReceipt(repoRoot, receipt, { lifecycle: 'pending', lastError: lifecycleResult.error });
        return terminalResult(taskId, receipt, { backfill: backfillResult, lifecycle: lifecycleResult, taskComment: null, verification: null }, result.changed, lifecycleResult.error);
      }
      changed = changed || result.changed;
      if (result.timestamp && result.agentInfraVersion) {
        projection = previewTaskCompletion(taskId, request.agent, {
          repoRoot,
          metadataProvider: () => ({ timestamp: result.timestamp!, agentInfraVersion: result.agentInfraVersion! })
        });
      }
    }
  } catch (error) {
    const detail = errorOf(error, 'TASK_FINALIZATION_LIFECYCLE_FAILED');
    try { receipt = updateReceipt(repoRoot, receipt, { lifecycle: 'pending', lastError: detail }); } catch { /* preserve the primary error */ }
    return failed(taskId, detail, { backfill: backfillResult, lifecycle: lifecycleResult });
  }

  return { receipt, changed, lifecycleResult, projection };
}

async function finishPreparation(taskId: string, request: TaskFinalizationRequest, repoRoot: string, receipt: TaskFinalizationReceipt, changed: boolean, backfillResult: TaskFinalizationStep | null, lifecycleResult: TaskFinalizationStep | null, projection: TaskCompletionProjection | undefined, commentSync: typeof syncPlatformComment): Promise<TaskFinalizationResult> {
  let taskComment: TaskFinalizationStep | null = null;
  receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
  const currentProjection = (): TaskCompletionProjection | undefined => projection
    ? previewTaskCompletion(taskId, request.agent, {
      repoRoot,
      metadataProvider: () => ({ timestamp: projection.timestamp, agentInfraVersion: projection.agentInfraVersion })
    })
    : undefined;

  const verification: TaskFinalizationStep = receipt.verification === 'done'
    ? { status: 'no-op', changed: false, error: null }
    : { status: 'skipped', changed: false, error: null };

  let summary: TaskFinalizationStep = { status: 'no-op', changed: false, error: null };
  while (receipt.taskComment === 'pending' || receipt.summary === 'pending') {
    if (receipt.taskComment === 'pending') {
      if (receipt.summary === 'done') receipt = updateReceipt(repoRoot, receipt, { summary: 'pending' });
      const finalComment = await syncPendingTaskComment({
        repoRoot, taskId, agent: request.agent, receipt, projection: currentProjection(), refreshProjection: currentProjection, commentSync
      });
      receipt = finalComment.receipt;
      taskComment = finalComment.step;
      changed = changed || finalComment.changed;
      if (finalComment.error) return terminalResult(taskId, receipt, { backfill: backfillResult, lifecycle: lifecycleResult, taskComment, verification, summary }, changed, finalComment.error);
    }
    if (receipt.summary === 'pending') {
      const finalSummary = await syncPendingSummary({ repoRoot, taskId, agent: request.agent, receipt, commentSync });
      receipt = finalSummary.receipt;
      summary = finalSummary.step;
      changed = changed || finalSummary.changed;
      if (finalSummary.error) {
        receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
        return terminalResult(taskId, receipt, { backfill: backfillResult, lifecycle: lifecycleResult, taskComment, verification, summary }, changed, finalSummary.error);
      }
      receipt = reconcileWarningProjection(repoRoot, taskId, receipt);
    }
  }
  return preparedResult(taskId, receipt, { backfill: backfillResult, lifecycle: lifecycleResult, taskComment, verification, summary }, changed);
}

async function prepareTaskFinalizationCore(
  request: TaskFinalizationRequest,
  taskId: string,
  options: TaskFinalizationOptions
): Promise<TaskFinalizationResult> {
  const repoRoot = path.resolve(options.repoRoot);
  const lifecycle = options.lifecycle ?? ((lifecycleRequest, lifecycleOptions) => (
    applyTaskLifecycle(lifecycleRequest, lifecycleOptions ?? { repoRoot })
  ));
  const backfill = options.backfill ?? backfillCompletionComments;
  const commentSync = options.commentSync ?? syncPlatformComment;
  let receipt: TaskFinalizationReceipt;
  try {
    const file = receiptPath(repoRoot, taskId);
    const existed = file !== null && fs.existsSync(file);
    receipt = readReceipt(repoRoot, taskId) ?? emptyReceipt(taskId, options.controlBinding);
    if (!existed) writeReceipt(repoRoot, receipt);
  } catch (error) {
    return failed(taskId, errorOf(error, 'TASK_FINALIZATION_RECEIPT_INVALID'));
  }
  const activeError = await prepareActiveTask(taskId, request, options, repoRoot, receipt);
  if (activeError) return activeError;

  const backfillState = await prepareBackfill(taskId, request, repoRoot, receipt, backfill);
  if ('status' in backfillState) return backfillState;
  receipt = backfillState.receipt;
  let { changed } = backfillState;
  const { backfillResult } = backfillState;

  const lifecycleState = prepareLifecycle(taskId, request, options, repoRoot, receipt, changed, backfillResult, lifecycle);
  if ('status' in lifecycleState) return lifecycleState;
  receipt = lifecycleState.receipt;
  changed = lifecycleState.changed;
  const { lifecycleResult, projection } = lifecycleState;

  return finishPreparation(taskId, request, repoRoot, receipt, changed, backfillResult, lifecycleResult, projection, commentSync);
}

async function prepareTaskFinalizationInner(request: TaskFinalizationRequest, options: TaskFinalizationOptions): Promise<TaskFinalizationResult> {
  if (request.intent !== 'complete' || !request.taskRef || !request.agent) {
    return failed(null, { code: 'TASK_FINALIZATION_PAYLOAD_INVALID', message: 'complete finalization requires taskRef and agent', retryable: false });
  }
  const repoRoot = path.resolve(options.repoRoot);
  const resolved = resolveTaskRef(request.taskRef, { repoRoot });
  if (!resolved.ok) return failed(resolved.taskId, { code: resolved.code, message: resolved.message, retryable: false });
  try {
    return await prepareTaskFinalizationCore(request, resolved.taskId, options);
  } catch (error) {
    const detail = errorOf(error, 'TASK_FINALIZATION_FAILED');
    return failed(resolved.taskId, detail);
  }
}

function finishFinalizationVerification(repoRoot: string, taskId: string, receipt: TaskFinalizationReceipt, result: TaskLifecycleResult, step: TaskFinalizationStep, verificationResult: TaskVerificationResult): TaskFinalizationResult {
  const verification = verificationStep(verificationResult);
  if (verificationResult.status === 'pass') {
    const resolvedVerificationWarning = receipt.warnings.some((warning) => warning.step === 'verification' && warning.status === 'open');
    const warnings = applyVerificationWarnings(receipt, verificationResult);
    const hasOpenWarnings = warnings.some((warning) => warning.status === 'open');
    let updated: TaskFinalizationReceipt;
    try {
      updated = updateReceipt(repoRoot, receipt, {
        lifecycle: 'done', verification: 'done',
        taskComment: resolvedVerificationWarning ? 'pending' : receipt.taskComment,
        warningProjection: hasOpenWarnings ? 'pending' : 'done', warnings, lastError: null
      });
    } catch (persistCause) {
      const persistError = errorOf(persistCause, 'FINALIZATION_RECEIPT_WRITE_FAILED', true);
      persistError.code = 'FINALIZATION_RECEIPT_WRITE_FAILED';
      return failed(taskId, persistError, {
        changed: result.changed,
        lifecycle: step,
        verification,
        completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt)
      });
    }
    return terminalResult(taskId, updated, { lifecycle: step, verification }, result.changed);
  }

  const detail = verification.error ?? { code: 'VERIFY_FAILED', message: 'verification failed', retryable: true };
  const warnings = applyVerificationWarnings(receipt, verificationResult);
  let updated: TaskFinalizationReceipt;
  try {
    updated = updateReceipt(repoRoot, receipt, {
      lifecycle: 'done', verification: 'pending', taskComment: 'pending', warningProjection: 'pending',
      warnings, lastError: detail
    });
  } catch (persistCause) {
    const persistError = errorOf(persistCause, 'FINALIZATION_RECEIPT_WRITE_FAILED', true);
    persistError.code = 'FINALIZATION_RECEIPT_WRITE_FAILED';
    persistError.message = `${persistError.message}; verification also failed: ${detail.code}: ${detail.message}`;
    return failed(taskId, persistError, {
      changed: result.changed,
      lifecycle: step,
      verification: { status: 'blocked', changed: false, error: persistError },
      completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt)
    });
  }
  return terminalResult(taskId, updated, { lifecycle: step, verification }, result.changed, detail);
}

async function prepareFinalizationVerification(resolved: Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>, options: TaskFinalizationOptions, repoRoot: string): Promise<{ engine?: ReturnType<typeof createCompletionVerificationEngine>; failure?: TaskFinalizationResult }> {
  if (resolved.state !== 'active') return {};
  const engine = createCompletionVerificationEngine();
  const prechecked = await (options.verify ?? verifyTaskEvent)(
    { taskRef: resolved.taskId, event: 'complete-task.pre-migration' }, { repoRoot, engine }
  );
  if (prechecked.status !== 'pass') {
    return { failure: failed(resolved.taskId, verificationFailure(prechecked), { verification: verificationStep(prechecked) }) };
  }
  return { engine };
}

async function commitFinalizationLifecycle(request: TaskFinalizationRequest, options: TaskFinalizationOptions, repoRoot: string, resolved: Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>, receipt: TaskFinalizationReceipt): Promise<TaskFinalizationResult> {
  const registry = inspectShortIdRegistry(repoRoot);
  if (registry.status !== 'valid') return failed(resolved.taskId, {
    code: 'TASK_FINALIZATION_SHORT_ID_REGISTRY_UNAVAILABLE',
    message: `cannot verify canonical short-id registry: ${registry.error.code}: ${registry.error.message}`,
    retryable: false
  });
  const precheck = await prepareFinalizationVerification(resolved, options, repoRoot);
  if (precheck.failure) return precheck.failure;
  const engine = precheck.engine;
  receipt = updateReceipt(repoRoot, receipt, { verification: 'pending' });
  const lifecycleRequest = { taskRef: resolved.taskId, intent: 'complete' as const, agent: request.agent };
  const lifecycleOptions = {
    repoRoot,
    ...(options.controlRoot ? { controlRoot: options.controlRoot } : {}),
    ...(options.controlProject ? { controlProject: options.controlProject } : {}),
    ...(options.metadataProvider ? { metadataProvider: options.metadataProvider } : {})
  };
  const result = options.lifecycle
    ? options.lifecycle(lifecycleRequest, lifecycleOptions)
    : applyTaskLifecycle(lifecycleRequest, lifecycleOptions);
  const step = lifecycleStep(result);
  if (result.status !== 'applied' && result.status !== 'no-op') {
    const updated = updateReceipt(repoRoot, receipt, { lifecycle: 'pending', lastError: step.error });
    return terminalResult(resolved.taskId, updated, { lifecycle: step }, result.changed, step.error);
  }

  let verificationResult: TaskVerificationResult;
  try {
    verificationResult = await (options.verify ?? verifyTaskEvent)(
      { taskRef: resolved.taskId, event: 'complete-task.completed' },
      { repoRoot, ...(engine ? { engine } : {}) }
    );
  } catch (error) {
    const detail = errorOf(error, 'VERIFY_FAILED', true);
    const warnings = replaceWarning(receipt, warningFromError('verification', detail), 'open');
    let updated: TaskFinalizationReceipt;
    try {
      updated = updateReceipt(repoRoot, receipt, {
        lifecycle: 'done', verification: 'pending', taskComment: 'pending', warningProjection: 'pending',
        warnings, lastError: detail
      });
    } catch (persistCause) {
      const persistError = errorOf(persistCause, 'FINALIZATION_RECEIPT_WRITE_FAILED', true);
      persistError.code = 'FINALIZATION_RECEIPT_WRITE_FAILED';
      persistError.message = `${persistError.message}; verification also failed: ${detail.code}: ${detail.message}`;
      return failed(resolved.taskId, persistError, {
        changed: result.changed,
        lifecycle: step,
        verification: { status: 'blocked', changed: false, error: persistError },
        completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt)
      });
    }
    const verification: TaskFinalizationStep = { status: detail.retryable ? 'blocked' : 'failed', changed: false, error: detail };
    return terminalResult(resolved.taskId, updated, { lifecycle: step, verification }, result.changed, detail);
  }

  return finishFinalizationVerification(repoRoot, resolved.taskId, receipt, result, step, verificationResult);
}

function validateCommitManifest(taskId: string, options: TaskFinalizationOptions, repoRoot: string): TaskFinalizationResult | null {
  if (options.controlBinding && options.manifestPath) {
    try {
      const manifest = readSandboxControlManifest(options.manifestPath);
      const identity = validateSandboxControlIdentity({
        publicStatusDir: manifest.publicStatusDir,
        root: path.dirname(path.resolve(options.manifestPath)),
        mode: manifest.mode,
        taskId: manifest.taskId,
        generation: manifest.generation,
        controlRootId: manifest.controlRootId
      });
      if (identity.state !== 'valid' || manifest.taskId !== taskId
        || manifest.generation !== options.controlBinding.generation
        || fs.realpathSync.native(manifest.repoRoot) !== fs.realpathSync.native(repoRoot)) {
        throw new Error('current sandbox manifest does not match finalization request');
      }
    } catch (error) {
      return failed(taskId, {
        code: 'TASK_FINALIZATION_RECOVERY_PROOF_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error), retryable: false
      });
    }
  }
  return null;
}

async function commitPreparedTaskFinalization(request: TaskFinalizationRequest, options: TaskFinalizationOptions): Promise<TaskFinalizationResult> {
  if (request.intent !== 'complete' || !request.taskRef || !request.agent) {
    return failed(null, { code: 'TASK_FINALIZATION_PAYLOAD_INVALID', message: 'complete finalization requires taskRef and agent', retryable: false });
  }
  const repoRoot = path.resolve(options.repoRoot);
  const resolved = resolveTaskRef(request.taskRef, { repoRoot });
  if (!resolved.ok) return failed(resolved.taskId, { code: resolved.code, message: resolved.message, retryable: false });
  try {
    return await (async () => {
      const manifestError = validateCommitManifest(resolved.taskId, options, repoRoot);
      if (manifestError) return manifestError;
      let receipt = readReceipt(repoRoot, resolved.taskId);
      if (!receipt) return failed(resolved.taskId, {
        code: 'TASK_FINALIZATION_PREPARATION_REQUIRED', message: 'sandbox preparation receipt is unavailable', retryable: true
      });
      if (options.controlBinding && !receipt.controlBinding) {
        receipt = updateReceipt(repoRoot, receipt, { controlBinding: options.controlBinding });
      }
      if (receipt.lifecycle === 'done' && receipt.verification !== 'pending' && resolved.state === 'completed') {
        return terminalResult(resolved.taskId, receipt, { lifecycle: { status: 'no-op', changed: false, error: null } }, false);
      }
      if (options.controlBinding) {
        const proof = inspectTaskLifecycleProgress(repoRoot, resolved.taskId, request.agent);
        if (proof === 'unknown') {
          return failed(resolved.taskId, {
            code: 'TASK_FINALIZATION_RECOVERY_PROOF_UNAVAILABLE',
            message: 'task lifecycle progress cannot be verified', retryable: false
          });
        }
      }
      if (receipt.taskComment === 'pending' || receipt.summary === 'pending' || receipt.warningProjection === 'pending') {
        return failed(resolved.taskId, {
          code: 'TASK_FINALIZATION_PREPARATION_REQUIRED', message: 'sandbox preparation has pending external steps', retryable: true
        }, { completedSteps: completedSteps(receipt), pendingSteps: pendingSteps(receipt), warnings: openWarnings(receipt) });
      }
      return await commitFinalizationLifecycle(request, options, repoRoot, resolved, receipt);
    })();
  } catch (error) {
    const detail = errorOf(error, 'TASK_FINALIZATION_FAILED');
    return failed(resolved.taskId, detail);
  }
}

function withActivityWarnings(result: TaskFinalizationResult, request: TaskFinalizationRequest, options: TaskFinalizationOptions): TaskFinalizationResult {
  if (result.status === 'failed' || result.status === 'blocked') return result;
  const resolved = resolveTaskRef(request.taskRef, { repoRoot: options.repoRoot });
  if (!resolved.ok) return result;
  let diagnostics: ReturnType<typeof activityWarnings>;
  try { diagnostics = activityWarnings(fs.readFileSync(resolved.taskMdPath, 'utf8')); }
  catch { return result; }
  const warnings = diagnostics.map((warning) => ({ ...warning, step: 'lifecycle', target: 'activity-log', severity: 'IMPORTANT' as const, retryable: true }));
  return { ...result, warnings: mergeOperationWarnings(result.warnings, warnings) };
}

async function prepareTaskFinalization(request: TaskFinalizationRequest, options: TaskFinalizationOptions): Promise<TaskFinalizationResult> {
  return withActivityWarnings(await prepareTaskFinalizationInner(request, options), request, options);
}

async function commitPreparedTaskFinalizationWithWarnings(request: TaskFinalizationRequest, options: TaskFinalizationOptions): Promise<TaskFinalizationResult> {
  return withActivityWarnings(await commitPreparedTaskFinalization(request, options), request, options);
}

async function applyTaskFinalization(request: TaskFinalizationRequest, options: TaskFinalizationOptions): Promise<TaskFinalizationResult> {
  const prepared = await prepareTaskFinalization(request, options);
  if (prepared.status !== 'prepared') return prepared;
  if (options.beforeLifecycle) {
    try {
      await options.beforeLifecycle(prepared.taskId!);
    } catch (error) {
      const detail = errorOf(error, 'TASK_FINALIZATION_PRE_LIFECYCLE_FAILED', true);
      return failed(prepared.taskId, detail, {
        changed: prepared.changed,
        completedSteps: prepared.completedSteps,
        pendingSteps: prepared.pendingSteps,
        warnings: prepared.warnings
      });
    }
  }
  const committed = await commitPreparedTaskFinalizationWithWarnings(request, options);
  return { ...committed, warnings: mergeOperationWarnings(prepared.warnings, committed.warnings) };
}

export {
  applyFinalizationReceiptMutation,
  commitPreparedTaskFinalizationWithWarnings as commitPreparedTaskFinalization,
  applyTaskFinalization,
  prepareTaskFinalization,
  issueCapability as createFinalizationCapability,
  readTaskFinalizationReceipt,
  terminalResult
};
export type {
  FinalizationError,
  FinalizationCapability,
  FinalizationMutation,
  FinalizationWarning,
  FinalizationStep,
  TaskFinalizationOptions,
  TaskFinalizationReceipt,
  TaskFinalizationRequest,
  TaskFinalizationResult,
  TaskFinalizationStep
};
