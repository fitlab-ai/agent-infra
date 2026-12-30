import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { isResourceIdentity } from '../platform/resource-identity.ts';
import type { ResourceIdentity } from '../platform/resource-identity.ts';
import { resolveTaskRef } from './resolve-ref.ts';

const JOURNAL_FILE = '.platform-operations.json';

type PlatformOperationKind = 'task-comment' | 'artifact-comment' | 'summary-comment' | 'cancel-comment' | 'issue-create' | 'issue-metadata' | 'pull-request' | 'pull-request-summary' | 'pull-request-review';
type PlatformOperationState = 'queued' | 'pending' | 'unknown' | 'succeeded' | 'failed';
type PlatformIssueMetadataIntent = Readonly<{
  requirements: boolean;
  issueType: boolean;
  fields: boolean;
  status?: string;
  assignees?: 'current' | 'none';
  milestone?: 'initial' | 'specific' | 'none';
  inLabels?: 'from-diff' | 'none';
  base?: string;
  fromDiffFiles?: readonly string[];
  inLabelMappingDigest?: string;
  state?: 'open' | 'closed';
  closeReason?: 'completed' | 'not_planned';
}>;
type PlatformPullRequestIntent = Readonly<{
  action: 'create' | 'bind' | 'sync';
  baseRef?: string;
  headRef?: string;
  prToken?: string;
  metadata?: boolean;
  closingIssue?: boolean;
}>;
type PlatformIssueCreateIntent = Readonly<{ title: string; bodyDigest: string }>;
type PlatformPullRequestSummaryManualValidationIntent = Readonly<{
  phase: 'pending' | 'final';
  transactionId: string;
  receiptDigest?: string;
  prHeadSha?: string;
  authority?: 'coordinator';
}>;
type PlatformPullRequestSummaryIntent = Readonly<{
  body: string;
  changeReportFile: string;
  manualValidation?: PlatformPullRequestSummaryManualValidationIntent;
}>;
type PlatformPullRequestReviewIntent = Readonly<{
  prNumber: string;
  resource: ResourceIdentity;
  providerScopeId: string;
  scope: string;
  round: number;
  commitSha: string;
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  artifactFile: string;
  bodyDigest: string;
}>;
type PlatformOperation = Readonly<{
  id: string;
  kind: PlatformOperationKind;
  target: string;
  expectedDigest: string;
  dependency: 'deferred' | 'required';
  state: PlatformOperationState;
  attempts: number;
  lastCode: string | null;
  taskComment?: Readonly<{ issue: ResourceIdentity; actor: string; scope: string; source: string;
    previous?: Readonly<{ id: string; bodyDigest: string }>; notApplied?: boolean; originalCode?: string }>;
  issueMetadata?: PlatformIssueMetadataIntent;
  issueCreate?: PlatformIssueCreateIntent;
  pullRequest?: PlatformPullRequestIntent;
  pullRequestSummary?: PlatformPullRequestSummaryIntent;
  pullRequestReview?: PlatformPullRequestReviewIntent;
  updatedAt: string;
}>;
type PlatformOperationJournal = Readonly<{
  version: 1;
  taskId: string;
  operations: readonly PlatformOperation[];
}>;

type RecordOperationInput = Readonly<{
  taskRef: string;
  kind: PlatformOperationKind;
  target: string;
  expectedDigest: string;
  dependency: 'deferred' | 'required';
  state: PlatformOperationState;
  lastCode?: string | null;
  issueMetadata?: PlatformIssueMetadataIntent;
  issueCreate?: PlatformIssueCreateIntent;
  pullRequest?: PlatformPullRequestIntent;
  pullRequestSummary?: PlatformPullRequestSummaryIntent;
  pullRequestReview?: PlatformPullRequestReviewIntent;
  replaceOperationId?: string;
  cwd?: string;
}>;

type PlatformOperationIntentFields = Pick<PlatformOperation,
  'issueMetadata' | 'issueCreate' | 'pullRequest' | 'pullRequestSummary' | 'pullRequestReview'>;

function operationId(input: Pick<RecordOperationInput, 'kind' | 'target' | 'expectedDigest'>): string {
  return createHash('sha256')
    .update(`${input.kind}\0${input.target}\0${input.expectedDigest}`)
    .digest('hex');
}

function journalPath(taskDir: string): string {
  return path.join(taskDir, JOURNAL_FILE);
}

function emptyIssueMetadata(item: PlatformOperation): boolean {
  return (!item.issueMetadata!.requirements && !item.issueMetadata!.issueType && !item.issueMetadata!.fields
      && item.issueMetadata!.status === undefined && item.issueMetadata!.assignees === undefined
      && item.issueMetadata!.milestone === undefined && item.issueMetadata!.inLabels === undefined && item.issueMetadata!.state === undefined);
}

function invalidIssueMetadataOptions(item: PlatformOperation): boolean {
  return (item.issueMetadata!.inLabels !== undefined && !['from-diff', 'none'].includes(item.issueMetadata!.inLabels))
    || (item.issueMetadata!.base !== undefined && (typeof item.issueMetadata!.base !== 'string' || !item.issueMetadata!.base.trim()))
    || (item.issueMetadata!.fromDiffFiles !== undefined && (!Array.isArray(item.issueMetadata!.fromDiffFiles)
      || item.issueMetadata!.fromDiffFiles.some((file: unknown) => typeof file !== 'string')))
    || (item.issueMetadata!.inLabelMappingDigest !== undefined && !/^[a-f0-9]{64}$/u.test(item.issueMetadata!.inLabelMappingDigest))
    || (item.issueMetadata!.state !== undefined && !['open', 'closed'].includes(item.issueMetadata!.state))
    || (item.issueMetadata!.closeReason !== undefined && !['completed', 'not_planned'].includes(item.issueMetadata!.closeReason))
    || emptyIssueMetadata(item);
}

function invalidIssueMetadata(item: PlatformOperation): boolean {
  return (item.kind === 'issue-metadata'
        ? !item.issueMetadata || typeof item.issueMetadata.requirements !== 'boolean'
    || typeof item.issueMetadata.issueType !== 'boolean' || typeof item.issueMetadata.fields !== 'boolean'
    || (item.issueMetadata.status !== undefined && typeof item.issueMetadata.status !== 'string')
    || (item.issueMetadata.assignees !== undefined && !['current', 'none'].includes(item.issueMetadata.assignees))
    || (item.issueMetadata.milestone !== undefined && !['initial', 'specific', 'none'].includes(item.issueMetadata.milestone))
    || invalidIssueMetadataOptions(item)
        : item.issueMetadata !== undefined);
}

function invalidPullRequest(item: PlatformOperation): boolean {
  return (item.kind === 'pull-request'
        ? !item.pullRequest || !['create', 'bind', 'sync'].includes(item.pullRequest.action)
    || Object.entries(item.pullRequest).some(([key, field]) => key !== 'action'
      && key !== 'metadata' && key !== 'closingIssue' && (typeof field !== 'string' || !field.trim()))
    || (item.pullRequest.metadata !== undefined && typeof item.pullRequest.metadata !== 'boolean')
    || (item.pullRequest.closingIssue !== undefined && typeof item.pullRequest.closingIssue !== 'boolean')
        : item.pullRequest !== undefined);
}

function invalidIssueCreate(item: PlatformOperation): boolean {
  return (item.kind === 'issue-create'
        ? !item.issueCreate || typeof item.issueCreate.title !== 'string' || !item.issueCreate.title.trim()
    || !/^[a-f0-9]{64}$/u.test(item.issueCreate.bodyDigest)
        : item.issueCreate !== undefined);
}

function invalidManualValidationEvidence(item: PlatformOperation): boolean {
  return (item.pullRequestSummary!.manualValidation!.receiptDigest !== undefined && !/^[a-f0-9]{64}$/u.test(item.pullRequestSummary!.manualValidation!.receiptDigest))
      || (item.pullRequestSummary!.manualValidation!.prHeadSha !== undefined && !/^[a-f0-9]{40}$/u.test(item.pullRequestSummary!.manualValidation!.prHeadSha))
      || (item.pullRequestSummary!.manualValidation!.authority !== undefined && item.pullRequestSummary!.manualValidation!.authority !== 'coordinator')
      || (item.pullRequestSummary!.manualValidation!.phase === 'final' && (
        !/^[a-f0-9]{64}$/u.test(item.pullRequestSummary!.manualValidation!.receiptDigest ?? '')
        || !/^[a-f0-9]{40}$/u.test(item.pullRequestSummary!.manualValidation!.prHeadSha ?? '')
        || item.pullRequestSummary!.manualValidation!.authority !== 'coordinator'
      ));
}

function invalidManualValidation(item: PlatformOperation): boolean {
  return (item.pullRequestSummary!.manualValidation !== undefined && (
      !item.pullRequestSummary!.manualValidation
      || typeof item.pullRequestSummary!.manualValidation !== 'object'
      || Array.isArray(item.pullRequestSummary!.manualValidation)
      || !['pending', 'final'].includes(item.pullRequestSummary!.manualValidation.phase)
      || typeof item.pullRequestSummary!.manualValidation.transactionId !== 'string'
      || !item.pullRequestSummary!.manualValidation.transactionId.trim()
      || invalidManualValidationEvidence(item)
    ));
}

function invalidPullRequestSummary(item: PlatformOperation): boolean {
  return (item.kind === 'pull-request-summary'
        ? !item.pullRequestSummary || typeof item.pullRequestSummary.body !== 'string'
    || !item.pullRequestSummary.body.trim() || typeof item.pullRequestSummary.changeReportFile !== 'string'
    || !item.pullRequestSummary.changeReportFile.trim()
    || invalidManualValidation(item)
        : item.pullRequestSummary !== undefined);
}

function invalidReviewDetails(item: PlatformOperation): boolean {
  return !/^[0-9a-f]{7,40}$/iu.test(item.pullRequestReview!.commitSha)
    || !['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(item.pullRequestReview!.event)
    || typeof item.pullRequestReview!.artifactFile !== 'string'
    || !/^pr-review(?:-r\d+)?\.md$/u.test(item.pullRequestReview!.artifactFile)
    || (item.pullRequestReview!.artifactFile === 'pr-review.md'
      ? item.pullRequestReview!.round !== 1
      : item.pullRequestReview!.artifactFile !== `pr-review-r${item.pullRequestReview!.round}.md`)
    || !/^[a-f0-9]{64}$/u.test(item.pullRequestReview!.bodyDigest);
}

function invalidPullRequestReview(item: PlatformOperation): boolean {
  return (item.kind === 'pull-request-review'
        ? !item.pullRequestReview || typeof item.pullRequestReview.prNumber !== 'string'
    || !isResourceIdentity(item.pullRequestReview.resource)
    || typeof item.pullRequestReview.providerScopeId !== 'string' || !item.pullRequestReview.providerScopeId.trim()
    || !item.pullRequestReview.prNumber.trim() || !/^TASK-\d{8}-\d{6}$|^pr\d+$/u.test(item.pullRequestReview.scope)
    || !Number.isSafeInteger(item.pullRequestReview.round) || item.pullRequestReview.round <= 0
    || invalidReviewDetails(item)
        : item.pullRequestReview !== undefined);
}

function invalidPreviousTaskComment(previous: NonNullable<PlatformOperation['taskComment']>['previous']): boolean {
  return previous !== undefined && (!previous || typeof previous.id !== 'string' || !previous.id.trim()
    || typeof previous.bodyDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(previous.bodyDigest));
}

function invalidTaskCommentBinding(item: PlatformOperation): boolean {
  const binding = item.taskComment;
  if (binding === undefined) return false;
  if (item.kind !== 'task-comment' || !binding || !isResourceIdentity(binding.issue)
    || typeof binding.actor !== 'string' || !binding.actor.trim()
    || typeof binding.scope !== 'string' || !binding.scope.trim()
    || typeof binding.source !== 'string' || !binding.source.trim()
    || (binding.notApplied !== undefined && typeof binding.notApplied !== 'boolean')
    || (binding.originalCode !== undefined && typeof binding.originalCode !== 'string')) return true;
  return invalidPreviousTaskComment(binding.previous);
}

function invalidOperationBase(item: PlatformOperation): boolean {
  return !item || typeof item !== 'object' || !/^[a-f0-9]{64}$/u.test(item.id)
      || !['task-comment', 'artifact-comment', 'summary-comment', 'cancel-comment', 'issue-create', 'issue-metadata', 'pull-request', 'pull-request-summary', 'pull-request-review'].includes(item.kind)
      || typeof item.target !== 'string' || !item.target
      || !/^[a-f0-9]{64}$/u.test(item.expectedDigest)
      || !['deferred', 'required'].includes(item.dependency)
      || !['queued', 'pending', 'unknown', 'succeeded', 'failed'].includes(item.state)
      || !Number.isSafeInteger(item.attempts) || item.attempts < 0
      || !(item.lastCode === null || typeof item.lastCode === 'string') || invalidTaskCommentBinding(item);
}

function invalidJournalIdentity(journal: Partial<PlatformOperationJournal>, taskId: string): boolean {
  return journal.version !== 1 || journal.taskId !== taskId || !Array.isArray(journal.operations);
}

function parseJournal(file: string, taskId: string): PlatformOperationJournal {
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, taskId, operations: [] };
    throw Object.assign(new Error(`Platform operation journal is unreadable: ${String(error)}`), { code: 'PLATFORM_OPERATION_JOURNAL_INVALID' });
  }
  if (!value || typeof value !== 'object') throw Object.assign(new Error('Platform operation journal is invalid'), { code: 'PLATFORM_OPERATION_JOURNAL_INVALID' });
  const journal = value as Partial<PlatformOperationJournal>;
  if (invalidJournalIdentity(journal, taskId)) {
    throw Object.assign(new Error('Platform operation journal identity or version is invalid'), { code: 'PLATFORM_OPERATION_JOURNAL_INVALID' });
  }
  for (const item of journal.operations!) {
    if (invalidOperationBase(item)
      || invalidIssueMetadata(item)
      || invalidPullRequest(item)
      || invalidIssueCreate(item)
      || invalidPullRequestSummary(item)
      || invalidPullRequestReview(item)
      || typeof item.updatedAt !== 'string') {
      throw Object.assign(new Error('Platform operation journal contains an invalid operation'), { code: 'PLATFORM_OPERATION_JOURNAL_INVALID' });
    }
  }
  return journal as PlatformOperationJournal;
}

function writeJournal(file: string, journal: PlatformOperationJournal): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(journal, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* renamed or already removed */ }
  }
}

function resolveJournal(taskRef: string, cwd?: string): { taskId: string; file: string } {
  const resolved = resolveTaskRef(taskRef, cwd ? { repoRoot: cwd } : {});
  if (!resolved.ok) throw Object.assign(new Error(resolved.message), { code: resolved.code });
  return { taskId: resolved.taskId, file: journalPath(resolved.taskDir) };
}

function operationIntentFields(input: RecordOperationInput): PlatformOperationIntentFields {
  return {
    ...(input.issueMetadata ? { issueMetadata: input.issueMetadata } : {}),
    ...(input.issueCreate ? { issueCreate: input.issueCreate } : {}),
    ...(input.pullRequest ? { pullRequest: input.pullRequest } : {}),
    ...(input.pullRequestSummary ? { pullRequestSummary: input.pullRequestSummary } : {}),
    ...(input.pullRequestReview ? { pullRequestReview: input.pullRequestReview } : {})
  };
}

function updateOperations(
  operations: readonly PlatformOperation[],
  replacementIndex: number,
  targetIndex: number,
  next: PlatformOperation
): PlatformOperation[] {
  if (replacementIndex >= 0) {
    return operations.flatMap((item, index) => index === replacementIndex
      ? [next]
      : index === targetIndex ? [] : [item]);
  }
  if (targetIndex >= 0) return operations.map((item, index) => index === targetIndex ? next : item);
  return [...operations, next];
}

function taskCommentOutcome(target: PlatformOperation | undefined, input: RecordOperationInput): PlatformOperation['taskComment'] {
  const binding = target?.taskComment;
  if (!binding) return undefined;
  return input.state === 'unknown' && target.attempts === 1 && binding.source.startsWith('builtin:github@')
    && input.lastCode === 'TASK_COMMENT_WRITE_NOT_STARTED' ? { ...binding, notApplied: true } : binding;
}

function recordPlatformOperation(input: RecordOperationInput): PlatformOperation {
  if (!/^[a-f0-9]{64}$/u.test(input.expectedDigest) || !input.target.trim()) {
    throw Object.assign(new Error('Platform operation requires a stable target and SHA-256 digest'), { code: 'PLATFORM_OPERATION_PAYLOAD_INVALID' });
  }
  const { taskId, file } = resolveJournal(input.taskRef, input.cwd);
  const journal = parseJournal(file, taskId);
  const id = operationId(input);
  const targetIndex = journal.operations.findIndex((item) => item.id === id);
  const replacementIndex = input.replaceOperationId
    ? journal.operations.findIndex((item) => item.id === input.replaceOperationId)
    : -1;
  const target = targetIndex >= 0 ? journal.operations[targetIndex] : undefined;
  const replacement = replacementIndex >= 0 ? journal.operations[replacementIndex] : undefined;
  const previousAttempts = Math.max(target?.attempts ?? 0, replacement?.attempts ?? 0);
  const taskComment = taskCommentOutcome(target, input);
  const next: PlatformOperation = {
    id,
    kind: input.kind,
    target: input.target,
    expectedDigest: input.expectedDigest,
    dependency: input.dependency,
    state: input.state,
    attempts: previousAttempts + (input.state === 'pending' ? 1 : 0),
    lastCode: input.lastCode ?? null,
    ...(taskComment ? { taskComment } : {}),
    ...operationIntentFields(input),
    updatedAt: new Date().toISOString()
  };
  const operations = updateOperations(journal.operations, replacementIndex, targetIndex, next);
  writeJournal(file, { version: 1, taskId, operations });
  return next;
}

function bindTaskCommentOperation(taskRef: string, cwd: string, id: string, binding: NonNullable<PlatformOperation['taskComment']>): void {
  const { taskId, file } = resolveJournal(taskRef, cwd);
  const journal = parseJournal(file, taskId);
  const index = journal.operations.findIndex((item) => item.id === id);
  const item = journal.operations[index];
  if (!item || item.kind !== 'task-comment' || item.state !== 'pending' || item.attempts !== 1 || item.taskComment) {
    throw Object.assign(new Error('Task comment operation cannot be bound safely'), { code: 'PLATFORM_OPERATION_BINDING_INVALID' });
  }
  writeJournal(file, { ...journal, operations: journal.operations.map((entry, i) => i === index ? { ...entry, taskComment: binding } : entry) });
}

function updateTaskCommentIfUnchanged(taskRef: string, cwd: string, expected: PlatformOperation,
  update: (current: PlatformOperation) => PlatformOperation | null): PlatformOperation | null {
  const { taskId, file } = resolveJournal(taskRef, cwd);
  const journal = parseJournal(file, taskId);
  const index = journal.operations.findIndex((item) => item.id === expected.id);
  if (index < 0 || JSON.stringify(journal.operations[index]) !== JSON.stringify(expected)) return null;
  const next = update(journal.operations[index]!);
  if (!next) return null;
  writeJournal(file, { ...journal, operations: journal.operations.map((entry, i) => i === index ? next : entry) });
  return next;
}

function settleTaskCommentOperation(taskRef: string, cwd: string, expected: PlatformOperation): boolean {
  return !!updateTaskCommentIfUnchanged(taskRef, cwd, expected, (current) =>
    current.state === 'unknown' ? { ...current, state: 'succeeded' } : null);
}

function beginTaskCommentRetry(taskRef: string, cwd: string, expected: PlatformOperation): PlatformOperation | null {
  return updateTaskCommentIfUnchanged(taskRef, cwd, expected, (current) => {
    if (current.state !== 'unknown' || current.attempts !== 1 || !current.taskComment?.notApplied) return null;
    return { ...current, state: 'pending', attempts: current.attempts + 1,
      taskComment: { ...current.taskComment, notApplied: false, ...(current.lastCode ? { originalCode: current.lastCode } : {}) },
      updatedAt: new Date().toISOString() };
  });
}

function readPlatformOperationJournal(taskRef: string, cwd?: string): PlatformOperationJournal {
  const { taskId, file } = resolveJournal(taskRef, cwd);
  return parseJournal(file, taskId);
}

export { JOURNAL_FILE as PLATFORM_OPERATION_JOURNAL_FILE, operationId, recordPlatformOperation, readPlatformOperationJournal, bindTaskCommentOperation, settleTaskCommentOperation, beginTaskCommentRetry };
export type { PlatformIssueCreateIntent, PlatformIssueMetadataIntent, PlatformOperation, PlatformOperationJournal, PlatformOperationKind, PlatformOperationState, PlatformPullRequestIntent, PlatformPullRequestReviewIntent, PlatformPullRequestSummaryIntent, PlatformPullRequestSummaryManualValidationIntent, RecordOperationInput };
