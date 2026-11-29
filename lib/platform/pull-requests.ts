import { execNoInput } from '../exec-no-input.ts';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';


import { parseTypedTaskFrontmatter } from '../task/frontmatter.ts';
import { resolveTaskRef } from '../task/resolve-ref.ts';
import { activityWarnings, locateActivityLog } from '../task/activity-log.ts';
import type { TaskMutation } from '../task/write.ts';
import type { PrDeliveryIdentity } from '../task/pr-delivery-fact.ts';
import { captureTaskWriteMetadata, writeTask } from '../task/write.ts';
import type { PlatformChangeRequestSnapshot } from './snapshots.ts';
import { resolvePlatformProviderContext } from './context.ts';
import { createGitHubClient } from './github-client.ts';
import { fetchScopedClosingIssue } from './github-provider.ts';
import type { PlatformClient } from './context.ts';
import { inspectPlatformIssue } from './issues.ts';
import { providerErrorRetryable } from './provider-validation.ts';
import { planPullRequestMetadata } from './pull-request-metadata.ts';
import {
  planInLabelUpdate,
  validateInLabelMapping, inLabelMappingDigest
} from './in-label-sync.ts';
import { platformResult } from './types.ts';
import type { PlatformOperation, PlatformResult } from './types.ts';
import { inspectCompletionArtifacts } from '../task/finalization-artifacts.ts';
import { resolveDeliveryTarget } from '../task/delivery-target.ts';
import { mergeOperationWarnings, type OperationWarning } from '../task/operation-outcome.ts';
import {
  buildBoundFact,
  buildSkippedFact,
  factFrontmatterMutation,
  readPrDeliveryFact
} from '../task/pr-delivery-fact.ts';
import type { CreationOutcome, PrDeliveryBindingSource, PrDeliveryFact } from '../task/pr-delivery-fact.ts';
import {
  providerError,
  providerOperationContext,
  providerStatus,
  providerResourceToken,
  providerResourceIdentity,
  resourceIdentity,
  unsupportedProviderOperation
} from './provider-bridge.ts';
import { isResourceIdentity, resourceIdentityEquals, resourceIdentityNumber, serializeResourceIdentity } from './resource-identity.ts';
import type { ResourceIdentity } from './resource-identity.ts';
import { taskIssueIdentity, taskIssueIdentityError } from './task-identities.ts';
import type { CoordinatePlatformWrite, CoordinatedWrite, DryRunWrite, ReplayWrite } from './operation-coordination-types.ts';
import type { PlatformPullRequestIntent } from '../task/platform-operation-journal.ts';
import type { ChangeRequestSnapshot as ProviderChangeRequestSnapshot, IssueSnapshot as ProviderIssueSnapshot } from './provider-contract.ts';

type PullRequestSnapshot = PlatformChangeRequestSnapshot;

type PullRequestResult = PlatformResult & {
  task: { id: string | null; issueNumber: number | null; prNumber: number | null };
  pullRequest: PullRequestSnapshot | null;
  result: 'pr_created' | 'pr_reused' | 'no_op' | 'pr_created_with_warnings' | 'pr_reused_with_warnings' | 'no_op_with_warnings' | 'failed' | 'blocked' | null;
  creation: CreationOutcome | null;
  warnings: readonly OperationWarning[];
  evidence?: { kind: string; pullRequestFiles?: string[]; closingIssues?: ResourceIdentity[] };
  resources?: Array<{
    kind: 'issue' | 'pull-request';
    number: number | null;
    identity: ResourceIdentity;
    before: string[];
    expected: string[];
    after: string[] | null;
    effect: 'no-op' | 'applied' | 'unknown';
  }>;
};
type InspectionOptions = { cwd?: string; client?: PlatformClient; runtimeVersion?: string };
type WatchLabelScope = { snapshot: PullRequestSnapshot; association: { number: number | null; id: string | null; reason: string | null }; mapping: Record<string, unknown> };
type SharedOptions = { cwd?: string; client?: PlatformClient; runtimeVersion?: string; skipQueue?: boolean; coordinate?: CoordinatePlatformWrite; watchLabelScope?: WatchLabelScope };
type CreateOptions = SharedOptions & {
  agent: string;
  base: string;
  head: string;
  title: string;
  body: string;
  draft?: boolean;
  dryRun?: boolean;
  phase?: { value: CreatePhase };
};
type BindOptions = SharedOptions & { agent: string; pr: string | number; dryRun?: boolean; expectedHeadSha?: string };
type PullRequestPrimaryResult = 'pr_created' | 'pr_reused' | 'no_op';
type SyncOptions = SharedOptions & { agent: string; metadata?: boolean; closingIssue?: boolean; dryRun?: boolean; primaryResult: PullRequestPrimaryResult };
type ResolveExternalOptions = SharedOptions & { agent: string; pr?: string | number; dryRun?: boolean };
type SkipFactOptions = { cwd?: string; agent: string; dryRun?: boolean; runtimeVersion?: string };
type ExternalPullRequestSelection =
  | { status: 'normal'; candidates: PullRequestSnapshot[]; eligible: [] }
  | { status: 'selected'; source: 'unique' | 'explicit'; selected: PullRequestSnapshot; candidates: PullRequestSnapshot[]; eligible: PullRequestSnapshot[] }
  | { status: 'failed'; code: string; message: string; candidates: PullRequestSnapshot[]; eligible: PullRequestSnapshot[] };
type ExternalPullRequestResult = PullRequestResult & {
  mode: 'normal' | 'external' | null;
  authorization: 'unique' | 'explicit' | null;
  candidates: PullRequestSnapshot[];
  eligible: PullRequestSnapshot[];
  selected: PullRequestSnapshot | null;
};

type CreatePhase = 'before-post' | 'post-dispatched' | 'post-accepted';

function warningResultForPrimary(primaryResult: PullRequestPrimaryResult): NonNullable<PullRequestResult['result']> {
  if (primaryResult === 'pr_created') return 'pr_created_with_warnings';
  if (primaryResult === 'pr_reused') return 'pr_reused_with_warnings';
  return 'no_op_with_warnings';
}

function result(
  status: PlatformResult['status'],
  taskId: string | null,
  issueNumber: number | null,
  prNumber: number | null,
  overrides: Partial<PullRequestResult> = {}
): PullRequestResult {
  const output = {
    ...platformResult(status),
    task: { id: taskId, issueNumber, prNumber },
    pullRequest: null,
    result: null,
    creation: null,
    warnings: [],
    ...overrides
  };
  return { ...output, warnings: mergeOperationWarnings(output.warnings) };
}

function externalResult(
  base: PullRequestResult,
  overrides: Partial<ExternalPullRequestResult> = {}
): ExternalPullRequestResult {
  return {
    ...base,
    mode: null,
    authorization: null,
    candidates: [],
    eligible: [],
    selected: null,
    ...overrides
  };
}

function withCreation(output: PullRequestResult, creation: CreationOutcome): PullRequestResult {
  return { ...output, creation };
}

async function journalPullRequestOperation(
  taskRef: string,
  options: SharedOptions & { agent: string; dryRun?: boolean },
  intent: PlatformPullRequestIntent,
  target: string,
  identityInput: unknown,
  execute: () => Promise<PullRequestResult>
): Promise<PullRequestResult> {
  if (options.dryRun) return execute();
  const resolved = resolveTaskRef(taskRef, options.cwd ? { repoRoot: options.cwd } : {});
  if (!resolved.ok) return execute();
  const expectedDigest = createHash('sha256').update(JSON.stringify({ taskId: resolved.taskId, intent, identityInput })).digest('hex');
  const operation = { kind: 'pull-request' as const, target: intent.action === 'sync' ? `bound-pr:${resolved.taskId}` : target, expectedDigest };
  const dependency = intent.action === 'sync' ? 'deferred' : 'required';
  if (options.skipQueue) return execute();
  if (typeof options.coordinate !== 'function') return result('failed', resolved.taskId, null, null, {
    error: { code: 'PLATFORM_COORDINATOR_REQUIRED', message: 'Platform write coordinator is required', retryable: false }
  });
  return options.coordinate({
    operation: { taskRef: resolved.taskId, cwd: resolved.repoRoot, ...operation, pullRequest: intent, dependency },
    agent: options.agent,
    execute,
    block: (error) => result('blocked', resolved.taskId, null, null, { error }),
    persistenceFailure: (error) => result('failed', resolved.taskId, null, null, { error })
  });
}

const PRECONDITION_NOT_CREATED: CreationOutcome = {
  kind: 'not-created', reason: 'precondition-failed', createdByCurrentOperation: false
};

function repositoryKey(repository: string): string {
  return repository.trim().toLowerCase();
}

function isUsableResourceIdentity(identity: ResourceIdentity): boolean {
  return isResourceIdentity(identity);
}

function identityLabel(identity: ResourceIdentity): string {
  return identity.kind === 'number' ? `PR #${identity.value}` : `PR ${identity.kind}:${identity.value}`;
}

function identitySignature(pullRequest: PullRequestSnapshot): string {
  return [
    pullRequest.repository, JSON.stringify(pullRequestIdentity(pullRequest)), pullRequest.nodeId, pullRequest.url,
    pullRequest.head.repository, pullRequest.head.ref, pullRequest.head.sha,
    pullRequest.base.repository, pullRequest.base.ref, pullRequest.base.sha,
    pullRequest.mergedAt || '', pullRequest.mergeCommitSha || ''
  ].join('|');
}

function hasCompleteExternalIdentity(pullRequest: PullRequestSnapshot): boolean {
  const required = [
    pullRequest.repository, pullRequest.nodeId, pullRequest.url,
    pullRequest.head.repository, pullRequest.head.ref, pullRequest.head.sha,
    pullRequest.base.repository, pullRequest.base.ref, pullRequest.base.sha
  ];
  return isUsableResourceIdentity(pullRequestIdentity(pullRequest)) && required.every((value) => Boolean(value?.trim())) &&
    (pullRequest.state === 'open' || Boolean(pullRequest.mergedAt) === Boolean(pullRequest.mergeCommitSha));
}

function selectExplicitExternalPullRequest(
  candidates: PullRequestSnapshot[],
  unique: PullRequestSnapshot[],
  eligible: PullRequestSnapshot[],
  existingIdentity: ResourceIdentity | null,
  explicitIdentity: ResourceIdentity
): ExternalPullRequestSelection {
  const selected = unique.find((candidate) => resourceIdentityEquals(pullRequestIdentity(candidate), explicitIdentity));
  if (!selected) return { status: 'failed', code: 'PR_NOT_FOUND', message: `PR ${identityLabel(explicitIdentity)} is not a closing PR`, candidates, eligible };
  if (!eligible.some((candidate) => resourceIdentityEquals(pullRequestIdentity(candidate), explicitIdentity))) {
    return { status: 'failed', code: 'PR_IDENTITY_INVALID', message: `PR ${identityLabel(explicitIdentity)} is not an eligible merged PR`, candidates, eligible };
  }
  if (existingIdentity !== null && !resourceIdentityEquals(existingIdentity, explicitIdentity)) {
    return { status: 'failed', code: 'PR_BIND_CONFLICT', message: `Task is already bound to ${identityLabel(existingIdentity)}`, candidates, eligible };
  }
  return { status: 'selected', source: 'explicit', selected, candidates, eligible };
}

function selectUnspecifiedExternalPullRequest(
  candidates: PullRequestSnapshot[],
  eligible: PullRequestSnapshot[],
  existingIdentity: ResourceIdentity | null
): ExternalPullRequestSelection {
  if (existingIdentity !== null && eligible.length === 1 && !resourceIdentityEquals(existingIdentity, pullRequestIdentity(eligible[0]!))) {
    return { status: 'failed', code: 'PR_BIND_CONFLICT', message: `Task is already bound to ${identityLabel(existingIdentity)}`, candidates, eligible };
  }
  if (eligible.length === 0) return { status: 'normal', candidates, eligible: [] };
  if (eligible.length > 1) return {
    status: 'failed', code: 'PR_IDENTITY_AMBIGUOUS',
    message: 'Multiple eligible merged closing pull requests were found', candidates, eligible
  };
  return { status: 'selected', source: 'unique', selected: eligible[0]!, candidates, eligible };
}

function selectExternalPullRequest(
  candidates: PullRequestSnapshot[],
  repository: string,
  existingPrIdentity: ResourceIdentity | number | null,
  explicitPrIdentity: ResourceIdentity | number | null
): ExternalPullRequestSelection {
  const existingIdentity = typeof existingPrIdentity === 'number'
    ? resourceIdentity(existingPrIdentity) : existingPrIdentity;
  const explicitIdentity = typeof explicitPrIdentity === 'number'
    ? resourceIdentity(explicitPrIdentity) : explicitPrIdentity;
  const invalid = candidates.find((candidate) => !hasCompleteExternalIdentity(candidate));
  if (invalid) return {
    status: 'failed', code: 'PR_IDENTITY_INVALID',
    message: `Closing PR #${invalid.number} lacks required identity`, candidates, eligible: []
  };
  const byIdentity = new Map<string, string>();
  for (const candidate of candidates) {
    const signature = identitySignature(candidate);
    const identityKey = JSON.stringify(pullRequestIdentity(candidate));
    const prior = byIdentity.get(identityKey);
    if (prior && prior !== signature) return {
      status: 'failed', code: 'PR_IDENTITY_INVALID',
      message: `Closing PR #${candidate.number} has conflicting identities`, candidates, eligible: []
    };
    byIdentity.set(identityKey, signature);
  }
  const unique = candidates.filter((candidate, index) =>
    candidates.findIndex((other) => resourceIdentityEquals(pullRequestIdentity(other), pullRequestIdentity(candidate))) === index
  );
  const wantedRepository = repositoryKey(repository);
  const eligible = unique.filter((candidate) =>
    repositoryKey(candidate.repository) === wantedRepository &&
    repositoryKey(candidate.base.repository) === wantedRepository &&
    candidate.state === 'closed' &&
    Boolean(candidate.mergedAt && candidate.mergeCommitSha)
  );
  if (explicitIdentity !== null) {
    return selectExplicitExternalPullRequest(candidates, unique, eligible, existingIdentity, explicitIdentity);
  }
  return selectUnspecifiedExternalPullRequest(candidates, eligible, existingIdentity);
}

function expectedHead(repository: string, head: string): { repository: string; ref: string } {
  const colon = head.indexOf(':');
  if (colon === -1) return { repository, ref: head };
  const repoName = repository.split('/')[1] || '';
  return { repository: `${head.slice(0, colon)}/${repoName}`, ref: head.slice(colon + 1) };
}

type BindingIdentityOptions = {
  expectedHead?: string;
  expectedHeadSha?: string;
  errorCode?: string;
};

function resolveTaskDeliveryTarget(repoRoot: string, frontmatter: Record<string, unknown>) {
  const existing = {
    ...(typeof frontmatter.delivery_remote === 'string' && frontmatter.delivery_remote
      ? { remote: frontmatter.delivery_remote } : {}),
    ...(typeof frontmatter.delivery_base_ref === 'string' && frontmatter.delivery_base_ref
      ? { baseRef: frontmatter.delivery_base_ref } : {})
  };
  const target = resolveDeliveryTarget(repoRoot, existing);
  return target.ok
    ? { ok: true as const, value: target.value }
    : { ok: false as const, error: { code: target.code, message: target.message, retryable: false } };
}

function taskDeliveryTarget(base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true }) {
  return resolveTaskDeliveryTarget(base.resolved.repoRoot, base.frontmatter);
}

function validateIdentityAgainstTarget(
  repository: string,
  target: { remote: string; baseRef: string },
  pullRequest: PullRequestSnapshot | null,
  options: BindingIdentityOptions = {}
): { ok: true } | { ok: false; error: { code: string; message: string; retryable: boolean } } {
  if (!pullRequest || !hasCompleteExternalIdentity(pullRequest)) return {
    ok: false,
    error: { code: options.errorCode || 'PR_BIND_IDENTITY_MISMATCH', message: 'Pull request identity is incomplete', retryable: false }
  };
  const wantedHead = options.expectedHead ? expectedHead(repository, options.expectedHead) : null;
  const matches = repositoryKey(pullRequest.repository) === repositoryKey(repository)
    && repositoryKey(pullRequest.base.repository) === repositoryKey(repository)
    && pullRequest.base.ref === target.baseRef
    && (!wantedHead || (repositoryKey(pullRequest.head.repository) === repositoryKey(wantedHead.repository) && pullRequest.head.ref === wantedHead.ref))
    && (!options.expectedHeadSha || pullRequest.head.sha === options.expectedHeadSha);
  if (!matches) return {
    ok: false,
    error: {
      code: options.errorCode || 'PR_BIND_IDENTITY_MISMATCH',
      message: 'Pull request identity does not match the task branch and delivery target',
      retryable: false
    }
  };
  return { ok: true };
}

function validateWriterIdentity(
  base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true },
  pullRequest: PullRequestSnapshot | null,
  options: BindingIdentityOptions = {}
): { ok: true } | { ok: false; error: { code: string; message: string; retryable: boolean } } {
  const target = taskDeliveryTarget(base);
  if (!target.ok) return target;
  return validateIdentityAgainstTarget(base.context.platform.repository!, target.value, pullRequest, options);
}

function sameDeliveryIdentity(left: PullRequestSnapshot, right: PullRequestSnapshot): boolean {
  return JSON.stringify(deliveryIdentity(left)) === JSON.stringify(deliveryIdentity(right));
}

function validateExternalMergedEvidence(
  initial: PullRequestSnapshot,
  rechecked: PullRequestSnapshot
): { ok: true } | { ok: false; error: { code: string; message: string; retryable: boolean } } {
  if (
    initial.state !== 'closed'
    || !initial.mergedAt
    || !initial.mergeCommitSha
    || rechecked.state !== 'closed'
    || !rechecked.mergedAt
    || !rechecked.mergeCommitSha
    || initial.mergedAt !== rechecked.mergedAt
    || initial.mergeCommitSha !== rechecked.mergeCommitSha
  ) return {
    ok: false,
    error: { code: 'PR_EXTERNAL_IDENTITY_MISMATCH', message: 'Selected pull request merged evidence changed before task binding', retryable: false }
  };
  return { ok: true };
}

async function resolvedContext(taskRef: string, options: InspectionOptions) {
  const resolved = resolveTaskRef(taskRef, options.cwd ? { repoRoot: options.cwd } : {});
  if (!resolved.ok) return { ok: false as const, output: result('failed', resolved.taskId, null, null, {
    error: { code: resolved.code, message: resolved.message, retryable: false }
  }) };
  const content = fs.readFileSync(resolved.taskMdPath, 'utf8');
  const frontmatter = parseTypedTaskFrontmatter(content);
  const factRead = readPrDeliveryFact(frontmatter, options.runtimeVersion);
  if (factRead.status === 'invalid') return { ok: false as const, output: result('failed', resolved.taskId, null, null, {
    error: { code: factRead.error.code, message: factRead.error.message, retryable: false }
  }) };
  const fact = factRead.status === 'valid' ? factRead.fact : null;
  let issueIdentity: ResourceIdentity | null;
  try { issueIdentity = taskIssueIdentity(frontmatter); }
  catch (error) { return { ok: false as const, output: result('failed', resolved.taskId, null, null, { error: { ...taskIssueIdentityError(error), retryable: false } }) }; }
  const issueNumber = resourceIdentityNumber(issueIdentity);
  const prIdentity = fact?.state === 'bound' ? fact.identity.resource : null;
  const prNumber = resourceIdentityNumber(prIdentity);
  const client = options.client;
  const loaded = await resolvePlatformProviderContext({ cwd: resolved.repoRoot, client });
  const context = loaded.ok ? loaded.value.context : loaded.context;
  const usable = (context.status === 'no-op' || context.status === 'degraded') && context.platform.repository;
  if (!usable || !loaded.ok) return { ok: false as const, output: result(context.status, resolved.taskId, issueNumber, prNumber, {
    platform: context.platform, capabilities: context.capabilities, operations: context.operations, error: context.error
  }) };
  return { ok: true as const, resolved, content, frontmatter, fact, issueIdentity, issueNumber, prIdentity, prNumber, client, context, provider: loaded.value.provider, providerType: loaded.value.providerType, loadedContext: loaded.value };
}

function pullRequestSnapshotIdentity(remote: ProviderChangeRequestSnapshot, fallback?: PullRequestSnapshot | null): ResourceIdentity {
  return remote.identity || fallback?.identity || (remote.number
    ? { kind: 'number', value: remote.number }
    : { kind: 'id', value: remote.id });
}

function pullRequestSnapshotSide(
  remoteSide: ProviderChangeRequestSnapshot['head'],
  remoteSha: string | undefined,
  fallbackSide: PullRequestSnapshot['head'] | undefined,
  repository: string
): PullRequestSnapshot['head'] {
  const side = remoteSide || fallbackSide || { repository, ref: '', sha: remoteSha || '' };
  return { ...side, sha: remoteSha || side.sha };
}

function pullRequestSnapshotPresentation(remote: ProviderChangeRequestSnapshot, fallback?: PullRequestSnapshot | null) {
  return {
    url: remote.displayUrl || fallback?.url || '',
    draft: remote.draft ?? fallback?.draft ?? false
  };
}

function pullRequestSnapshotMergeFacts(remote: ProviderChangeRequestSnapshot, fallback?: PullRequestSnapshot | null) {
  return {
    mergedAt: remote.mergedAt ?? fallback?.mergedAt ?? null,
    mergeCommitSha: remote.mergeCommitSha ?? fallback?.mergeCommitSha ?? null,
    mergeability: remote.mergeability || fallback?.mergeability || { state: 'unknown' as const, detail: null }
  };
}

function pullRequestSnapshotAssignments(remote: ProviderChangeRequestSnapshot, fallback?: PullRequestSnapshot | null) {
  return {
    labels: [...(remote.labels || fallback?.labels || [])].sort(),
    assignees: [...(remote.assignees || fallback?.assignees || [])].sort(),
    milestone: remote.milestone ?? fallback?.milestone ?? null
  };
}

function normalizeProviderPullRequest(
  remote: ProviderChangeRequestSnapshot,
  repository: string,
  fallbackNumber: number,
  fallback?: PullRequestSnapshot | null
): PullRequestSnapshot {
  const identity = pullRequestSnapshotIdentity(remote, fallback);
  const snapshot: PullRequestSnapshot = {
    ...pullRequestSnapshotPresentation(remote, fallback),
    ...pullRequestSnapshotMergeFacts(remote, fallback),
    ...pullRequestSnapshotAssignments(remote, fallback),
    repository,
    number: remote.number ?? resourceIdentityNumber(identity) ?? fallbackNumber,
    nodeId: remote.id,
    state: remote.state === 'closed' ? 'closed' : 'open',
    title: remote.title,
    body: remote.body,
    head: pullRequestSnapshotSide(remote.head, remote.headSha, fallback?.head, repository),
    base: pullRequestSnapshotSide(remote.base, remote.baseSha, fallback?.base, repository)
  };
  Object.defineProperty(snapshot, 'identity', { value: identity, enumerable: false, configurable: true });
  return snapshot;
}

function inspectedPullRequestIdentityError(
  remote: ProviderChangeRequestSnapshot,
  requested: ResourceIdentity
): { code: string; message: string; retryable: boolean } | null {
  if (!remote.identity) return {
    code: 'PR_IDENTITY_MISSING',
    message: 'Provider pull-request inspection did not return a canonical identity',
    retryable: false
  };
  if (!resourceIdentityEquals(remote.identity, requested)) return {
    code: 'PR_IDENTITY_MISMATCH',
    message: 'Provider returned a different pull request identity than requested',
    retryable: false
  };
  return null;
}

function missingFreshSide(side: ProviderChangeRequestSnapshot['head'], sha: ProviderChangeRequestSnapshot['headSha']): boolean {
  return !side?.repository?.trim() || !side.ref?.trim() || !(sha || side.sha)?.trim()
    || Boolean(sha && side.sha && sha !== side.sha);
}

function freshIdentityError(remote: ProviderChangeRequestSnapshot, merged = false) {
  for (const [side, sha] of [[remote.head, remote.headSha], [remote.base, remote.baseSha]] as const) {
    if (missingFreshSide(side, sha)) {
      return { code: 'PR_IDENTITY_MISSING', message: 'Provider did not supply consistent fresh pull request refs and SHAs', retryable: false };
    }
  }
  if (merged && (remote.state !== 'closed' || !remote.mergedAt || !remote.mergeCommitSha)) {
    return { code: 'PR_EXTERNAL_IDENTITY_MISMATCH', message: 'Provider did not supply current merge evidence', retryable: false };
  }
  return null;
}

function pullRequestIdentity(pullRequest: PullRequestSnapshot): ResourceIdentity {
  return pullRequest.identity || { kind: 'number', value: pullRequest.number };
}

function providerPullRequestError(
  base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true },
  error: { code: string; message: string; retryable: boolean },
  prNumber: number | null
): PullRequestResult {
  return result(error.code.startsWith('IN_LABEL_SYNC') ? 'blocked' : providerStatus(error), base.resolved.taskId, base.issueNumber, prNumber, {
    changed: error.code.startsWith('IN_LABEL_SYNC'),
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: prNumber },
    error: providerError(error, 'PLATFORM_PROVIDER_OPERATION_FAILED')
  });
}

async function inspectExternalPullRequest(
  base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true },
  prIdentity: ResourceIdentity,
  requireFresh = false,
  requireOpen = false
): Promise<PullRequestResult> {
  const prNumber = resourceIdentityNumber(prIdentity);
  const fallback = base.fact?.state === 'bound' && resourceIdentityEquals(base.fact.identity.resource, prIdentity)
    ? base.fact.identity as unknown as PullRequestSnapshot
    : null;
  const inspected = base.provider.changeRequests?.inspect
    ? await base.provider.changeRequests.inspect({ context: providerOperationContext(base.loadedContext), target: prIdentity })
    : unsupportedProviderOperation(base.provider, 'changeRequests.inspect');
  if (!inspected.ok) return providerPullRequestError(base, inspected.error, prNumber);
  const identityError = inspectedPullRequestIdentityError(inspected.value, prIdentity);
  if (identityError) return providerPullRequestError(base, identityError, prNumber);
  if (requireOpen && inspected.value.state !== 'open') return providerPullRequestError(base, { code: 'PR_NOT_OPEN', message: 'Pull request is not open', retryable: false }, prNumber);
  const freshError = requireFresh ? freshIdentityError(inspected.value) : null;
  if (freshError) return providerPullRequestError(base, freshError, prNumber);
  const pullRequest = normalizeProviderPullRequest(inspected.value, base.context.platform.repository!, prNumber || 0, fallback);
  return result('no-op', base.resolved.taskId, base.issueNumber, prNumber, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: prNumber, identity: prIdentity },
    pullRequest,
    error: null
  });
}

async function inspectPlatformPullRequest(taskRef: string, options: InspectionOptions = {}): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (!base.fact) return result('no-op', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  });
  if (!base.prIdentity) return result('no-op', base.resolved.taskId, base.issueNumber, null, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    error: { code: 'PR_NOT_LINKED', message: 'Task has no verified bound pull request', retryable: false }
  });
  return inspectExternalPullRequest(base, base.prIdentity);
}

async function inspectLoadedPlatformPullRequestByNumber(
  loaded: Awaited<ReturnType<typeof resolvePlatformProviderContext>>,
  identity: ResourceIdentity
): Promise<PullRequestResult> {
  if (!loaded.ok) return result('failed', null, null, null, {
    platform: loaded.context.platform, capabilities: loaded.context.capabilities,
    resource: { kind: 'pull-request', number: null },
    error: { code: 'PLATFORM_PROVIDER_LOAD_FAILED', message: 'Selected provider failed to load', retryable: false }
  });

  const { context } = loaded.value;
  const number = resourceIdentityNumber(identity);
  const inspected = loaded.value.provider.changeRequests?.inspect
    ? await loaded.value.provider.changeRequests.inspect({ context: providerOperationContext(loaded.value), target: identity })
    : unsupportedProviderOperation(loaded.value.provider, 'changeRequests.inspect');
  if (!inspected.ok) return result(providerStatus(inspected.error), null, null, number, {
    platform: context.platform, capabilities: context.capabilities,
    resource: { kind: 'pull-request', number, identity }, error: providerError(inspected.error, 'PLATFORM_PROVIDER_OPERATION_FAILED')
  });
  const identityError = inspectedPullRequestIdentityError(inspected.value, identity);
  if (identityError) return result('failed', null, null, number, {
    platform: context.platform, capabilities: context.capabilities,
    resource: { kind: 'pull-request', number, identity }, error: identityError
  });
  return result('no-op', null, null, number, {
    platform: context.platform, capabilities: context.capabilities,
    resource: { kind: 'pull-request', number, identity },
    pullRequest: normalizeProviderPullRequest(inspected.value, context.platform.repository!, number || 0), error: null
  });
}

async function inspectPlatformPullRequestByNumber(prNumber: string | number, options: InspectionOptions = {}): Promise<PullRequestResult> {
  const loaded = await resolvePlatformProviderContext({ cwd: options.cwd || process.cwd(), client: options.client });
  const context = loaded.ok ? loaded.value.context : loaded.context;
  const usable = (context.status === 'no-op' || context.status === 'degraded') && context.platform.repository;
  if (!usable) {
    return result(context.status, null, null, null, {
      platform: context.platform, capabilities: context.capabilities, operations: context.operations, error: context.error
    });
  }
  let identity: ResourceIdentity;
  try { identity = loaded.ok ? providerResourceToken(loaded.value.provider, 'pull-request', String(prNumber)) : resourceIdentity(prNumber); }
  catch (error) {
    return result('failed', null, null, null, {
      platform: context.platform, capabilities: context.capabilities,
      error: { code: 'PLATFORM_IDENTITY_TOKEN_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
    });
  }
  return inspectLoadedPlatformPullRequestByNumber(loaded, identity);
}

function readInLabelMapping(repoRoot: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: { code: string; message: string; retryable: boolean } } {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(repoRoot, '.agents', '.airc.json'), 'utf8')) as {
      labels?: { in?: unknown };
    };
    const mapping = validateInLabelMapping(config.labels?.in);
    return mapping.ok ? { ok: true, value: mapping.value } : mapping;
  } catch (error) {
    return {
      ok: false,
      error: { code: 'IN_LABEL_SYNC_CONFIG_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
    };
  }
}

function taskInLabelTarget(
  repoRoot: string,
  frontmatter: Record<string, unknown>,
  currentLabels: readonly string[],
  repositoryLabels: Set<string>
) {
  const baseRef = typeof frontmatter.delivery_base_ref === 'string' ? frontmatter.delivery_base_ref.trim() : '';
  if (!baseRef) return {
    ok: false as const,
    error: { code: 'IN_LABEL_SYNC_BASE_MISSING', message: 'Task has no delivery_base_ref for in-label evidence', retryable: false }
  };
  let changedFiles: string[];
  try {
    changedFiles = execNoInput('git', ['diff', `${baseRef}...HEAD`, '--name-only'], {
      cwd: repoRoot, encoding: 'utf8'
    }).trim().split(/\r?\n/).filter(Boolean);
  } catch (error) {
    return {
      ok: false as const,
      error: { code: 'IN_LABEL_SYNC_EVIDENCE_UNAVAILABLE', message: error instanceof Error ? error.message : String(error), retryable: false }
    };
  }
  const mapping = readInLabelMapping(repoRoot);
  if (!mapping.ok) return mapping;
  const planned = planInLabelUpdate({ changedFiles, currentLabels, mapping: mapping.value, repositoryLabels });
  if (planned.error) return { ok: false as const, error: planned.error };
  return { ok: true as const, value: planned.target };
}

function resourceIdentityLabel(identity: ResourceIdentity): string {
  const number = resourceIdentityNumber(identity);
  return number === null ? `${identity.kind} ${identity.value}` : `#${number}`;
}

function inLabelResource(
  kind: 'issue' | 'pull-request',
  identity: ResourceIdentity,
  before: string[],
  expected: string[],
  after: string[] | null,
  effect: 'no-op' | 'applied' | 'unknown',
  displayNumber = resourceIdentityNumber(identity)
) {
  return { kind, number: displayNumber, identity, before: [...before].sort(), expected: [...expected].sort(), after: after ? [...after].sort() : null, effect };
}

type InLabelPlanningContext = {
  provider: ReadyPlatformContext['provider'];
  context: ReadyPlatformContext['context'];
  operationContext: ReturnType<typeof providerOperationContext>;
  repository: string;
  pullRequestIdentity: ResourceIdentity;
  prNumber: number | null;
  fetched: PullRequestSnapshot;
  changedFiles: string[];
  mapping: Extract<ReturnType<typeof readInLabelMapping>, { ok: true }>['value'];
  repositoryLabels: Set<string>;
  closingIssueIdentities: ResourceIdentity[];
  issueIdentity: ResourceIdentity | null;
  issueNumber: number | null;
  issue: ProviderIssueSnapshot | null;
  options: SharedOptions & { dryRun?: boolean };
};

type InLabelResourcePlan = {
  kind: 'issue' | 'pull-request';
  identity: ResourceIdentity;
  number: number | null;
  snapshot: ProviderIssueSnapshot | PullRequestSnapshot;
  plan: ReturnType<typeof planInLabelUpdate>;
};
type InLabelExecutionContext = InLabelPlanningContext & {
  plans: InLabelResourcePlan[];
  operations: PlatformOperation[];
  resourcesState: ReturnType<typeof inLabelResource>[];
};

function scopedIssueMismatch(scope: WatchLabelScope | undefined, kind: string, issue: ProviderIssueSnapshot): boolean {
  return kind === 'issue' && scope !== undefined && issue.id !== scope.association.id;
}

async function verifyInLabelResource(input: InLabelExecutionContext, item: InLabelResourcePlan, targetIdentity: ResourceIdentity, currentPullRequest: PullRequestSnapshot, successfulWrites: number): Promise<PullRequestResult | { currentPullRequest: PullRequestSnapshot; successfulWrites: number }> {
  const { provider, context, operationContext, repository, pullRequestIdentity, prNumber, changedFiles, closingIssueIdentities, issueNumber, operations, resourcesState } = input;
  const reread = item.kind === 'issue'
    ? provider.issues?.inspect
      ? await provider.issues.inspect({ context: operationContext, target: targetIdentity })
      : unsupportedProviderOperation(provider, 'issues.inspect')
    : provider.changeRequests?.inspect
      ? await provider.changeRequests.inspect({ context: operationContext, target: targetIdentity })
      : unsupportedProviderOperation(provider, 'changeRequests.inspect');
  if (!reread.ok) return result('blocked', null, issueNumber, prNumber, {
    changed: true, platform: context.platform, capabilities: context.capabilities,
    pullRequest: currentPullRequest, resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, operations, resources: resourcesState,
    evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities },
    error: { ...providerError(reread.error, 'PLATFORM_PROVIDER_OPERATION_FAILED'), code: 'IN_LABEL_SYNC_PARTIAL', message: `In-label synchronization is partial or unknown: ${reread.error.message}` }
  });
  if (item.kind === 'pull-request') {
    const identityError = inspectedPullRequestIdentityError(reread.value as ProviderChangeRequestSnapshot, item.identity);
    if (identityError) return result('blocked', null, issueNumber, prNumber, {
      changed: true, platform: context.platform, capabilities: context.capabilities,
      pullRequest: currentPullRequest, resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, operations, resources: resourcesState,
      evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities },
      error: { ...identityError, code: 'IN_LABEL_SYNC_PARTIAL', message: `In-label synchronization is partial or unknown: ${identityError.message}` }
    });
  }
  if (scopedIssueMismatch(input.options.watchLabelScope, item.kind, reread.value as ProviderIssueSnapshot)) return result('blocked', null, issueNumber, prNumber, {
    changed: true, platform: context.platform, capabilities: context.capabilities, operations, resources: resourcesState,
    error: { code: 'IN_LABEL_SYNC_PARTIAL', message: 'Issue readback identity changed; outcome is unknown', retryable: false }
  });
  const after = reread.value.labels || [];
  const state = resourcesState.find((resource) => resource.kind === item.kind && resourceIdentityEquals(resource.identity, item.identity))!;
  state.after = after;
  state.effect = after.filter((label: string) => label.startsWith('in:')).sort().join('\0') === item.plan.target.join('\0') ? 'applied' : 'unknown';
  if (state.effect === 'unknown') return result('blocked', null, issueNumber, prNumber, {
    changed: true, platform: context.platform, capabilities: context.capabilities,
    pullRequest: currentPullRequest, resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, operations, resources: resourcesState,
    evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities },
    error: { code: 'IN_LABEL_SYNC_PARTIAL', message: `${item.kind} ${resourceIdentityLabel(item.identity)} did not converge to the expected in: labels`, retryable: true }
  });
  if (item.kind === 'pull-request') currentPullRequest = normalizeProviderPullRequest(reread.value as ProviderChangeRequestSnapshot, repository, prNumber ?? currentPullRequest.number, currentPullRequest);
  return { currentPullRequest, successfulWrites };
}

async function executeInLabelResource(input: InLabelExecutionContext, item: InLabelResourcePlan, currentPullRequest: PullRequestSnapshot, successfulWrites: number): Promise<PullRequestResult | { currentPullRequest: PullRequestSnapshot; successfulWrites: number }> {
  const { provider, context, operationContext, pullRequestIdentity, prNumber, changedFiles, closingIssueIdentities, issueIdentity, issueNumber, operations, resourcesState } = input;
  const targetIdentity = item.kind === 'issue' ? issueIdentity! : pullRequestIdentity;
  const synced = item.kind === 'issue'
    ? provider.issues?.update
      ? await provider.issues.update({
        context: operationContext,
        target: targetIdentity,
        currentLabels: item.snapshot.labels,
        patch: { labels: item.plan.labels },
        mutation: { idempotencyKey: `issue:update:${serializeResourceIdentity(targetIdentity)}:in-labels`, target: targetIdentity }
      })
      : unsupportedProviderOperation(provider, 'issues.update')
    : provider.changeRequests?.update
      ? await provider.changeRequests.update({
        context: operationContext,
        target: targetIdentity,
        currentLabels: item.snapshot.labels,
        patch: { labels: item.plan.labels },
        mutation: { idempotencyKey: `pull-request:update:${serializeResourceIdentity(targetIdentity)}:in-labels`, target: targetIdentity }
      })
      : unsupportedProviderOperation(provider, 'changeRequests.update');
  if (!synced.ok) {
    const state = resourcesState.find((resource) => resource.kind === item.kind && resourceIdentityEquals(resource.identity, item.identity))!;
    const retryable = synced.error.retryable || providerErrorRetryable(synced.error.code);
    state.effect = retryable ? 'unknown' : 'no-op';
    state.after = state.effect === 'unknown' ? null : item.snapshot.labels;
    const partial = successfulWrites > 0 || retryable;
    const error = partial
      ? { ...synced.error, code: 'IN_LABEL_SYNC_PARTIAL', message: `In-label synchronization is partial or unknown: ${synced.error.message}` }
      : synced.error;
    return result(partial ? 'blocked' : providerStatus(synced.error), null, issueNumber, prNumber, {
      changed: successfulWrites > 0, platform: context.platform, capabilities: context.capabilities,
      pullRequest: currentPullRequest, resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, operations, resources: resourcesState,
      evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities }, error: providerError(error, 'PLATFORM_PROVIDER_OPERATION_FAILED')
    });
  }
  successfulWrites += synced.value.changed ? 1 : 0;
  return verifyInLabelResource(input, item, targetIdentity, currentPullRequest, successfulWrites);
}

async function executeInLabelPlans(input: InLabelExecutionContext): Promise<PullRequestResult> {
  const { context, pullRequestIdentity, prNumber, fetched, changedFiles, closingIssueIdentities, issueNumber, plans, operations, resourcesState } = input;
  let currentPullRequest = fetched;
  let successfulWrites = 0;
  for (const item of plans) {
    if (!item.plan.changed) continue;
    const outcome = await executeInLabelResource(input, item, currentPullRequest, successfulWrites);
    if ('status' in outcome) return outcome;
    currentPullRequest = outcome.currentPullRequest;
    successfulWrites = outcome.successfulWrites;
  }
  return result(closingIssueIdentities.length !== 1 ? 'degraded' : successfulWrites > 0 ? 'applied' : 'no-op', null, issueNumber, prNumber, {
    changed: successfulWrites > 0, platform: context.platform, capabilities: context.capabilities,
    pullRequest: currentPullRequest, resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity },
    operations: operations.map((operation) => operation.status === 'planned' ? { ...operation, status: 'applied' as const } : operation),
    resources: resourcesState, evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities }, error: null
  });
}

async function planAndSyncInLabelResources(input: InLabelPlanningContext): Promise<PullRequestResult> {
  const { context, pullRequestIdentity, prNumber, fetched, changedFiles, mapping, repositoryLabels, closingIssueIdentities, issueIdentity, issueNumber, issue, options } = input;
  const resources = issue
    ? [
      { kind: 'issue' as const, identity: issueIdentity!, number: issueNumber, snapshot: issue },
      { kind: 'pull-request' as const, identity: pullRequestIdentity, number: prNumber, snapshot: fetched }
    ]
    : [{ kind: 'pull-request' as const, identity: pullRequestIdentity, number: prNumber, snapshot: fetched }];
  const plans = resources.map((resource) => ({
    ...resource,
    plan: planInLabelUpdate({
      changedFiles: changedFiles, currentLabels: resource.snapshot.labels,
      mapping: mapping, repositoryLabels
    })
  }));
  const operations: PlatformOperation[] = [
    { name: 'closing-issues', status: 'no-op', reasonCode: options.watchLabelScope?.association.reason ?? (closingIssueIdentities.length === 1 ? null : closingIssueIdentities.length === 0 ? 'ISSUE_ASSOCIATION_NONE' : 'ISSUE_ASSOCIATION_AMBIGUOUS') },
    ...plans.map((item) => ({
      name: `labels:in:${item.kind}`,
      status: !context.capabilities.triage ? 'skipped' as const : item.plan.changed ? 'planned' as const : 'no-op' as const,
      reasonCode: !context.capabilities.triage ? 'TRIAGE_REQUIRED' : null
    }))
  ];
  const willWrite = context.capabilities.triage && !options.dryRun;
  const resourcesState = plans.map((item) => inLabelResource(
    item.kind,
    item.identity,
    item.snapshot.labels,
    item.plan.target,
    item.plan.changed && willWrite ? null : item.snapshot.labels,
    item.plan.changed && willWrite ? 'unknown' : 'no-op',
    item.number
  ));
  if (options.dryRun || !context.capabilities.triage) return result(
    !context.capabilities.triage || closingIssueIdentities.length !== 1 ? 'degraded' : plans.some((item) => item.plan.changed) ? 'planned' : 'no-op',
    null, issueNumber, prNumber, {
      platform: context.platform, capabilities: context.capabilities, pullRequest: fetched,
      resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, operations, resources: resourcesState,
      evidence: { kind: 'pull-request-files', pullRequestFiles: changedFiles, closingIssues: closingIssueIdentities }, error: null
    }
  );

  return executeInLabelPlans({ ...input, plans, operations, resourcesState });
}

function inLabelProviderFailure(context: ReadyPlatformContext['context'], pullRequestIdentity: ResourceIdentity, prNumber: number | null, error: { code: string; message: string; retryable: boolean }): PullRequestResult {
  return result(error.code === 'PLATFORM_CAPABILITY_UNSUPPORTED' ? 'degraded' : providerStatus(error), null, null, prNumber, {
    platform: context.platform, capabilities: context.capabilities,
    resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity },
    error: providerError(error, 'PLATFORM_PROVIDER_OPERATION_FAILED')
  });
}

type InLabelReadContext = {
  cwd: string;
  provider: ReadyPlatformContext['provider'];
  context: ReadyPlatformContext['context'];
  operationContext: ReturnType<typeof providerOperationContext>;
  repository: string;
  pullRequestIdentity: ResourceIdentity;
  prNumber: number | null;
  inspected: ProviderChangeRequestSnapshot;
  options: SharedOptions & { dryRun?: boolean };
};

type InLabelAssociationContext = InLabelReadContext & {
  fetched: PullRequestSnapshot;
  changedFiles: string[];
  mapping: Extract<ReturnType<typeof readInLabelMapping>, { ok: true }>['value'];
  repositoryLabels: Set<string>;
};

async function associateInLabelIssue(input: InLabelAssociationContext): Promise<PullRequestResult> {
  const { provider, context, operationContext, repository, pullRequestIdentity, prNumber, options, fetched, changedFiles, mapping, repositoryLabels } = input;
  const scoped = options.watchLabelScope?.association;
  const association = await readInLabelAssociation(input, scoped);
  if (!association.ok) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, association.error);

  const issueIdentity = association.value.length === 1 ? association.value[0]! : null;
  const issueNumber = issueIdentity ? resourceIdentityNumber(issueIdentity) : null;
  const closingIssueIdentities = association.value;
  let issue: ProviderIssueSnapshot | null = null;
  if (issueIdentity) {
    const fetchedIssue = provider.issues?.inspect
      ? await provider.issues.inspect({ context: operationContext, target: issueIdentity })
      : unsupportedProviderOperation(provider, 'issues.inspect');
    if (!fetchedIssue.ok) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, fetchedIssue.error);
    if (scoped && (fetchedIssue.value.id !== scoped.id || !resourceIdentityEquals(fetchedIssue.value.identity, issueIdentity))) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, { code: 'IN_LABEL_SYNC_ASSOCIATION_INVALID', message: 'Closing Issue identity does not match association', retryable: false });
    issue = fetchedIssue.value;
  }

  return planAndSyncInLabelResources({ provider, context, operationContext, repository, pullRequestIdentity, prNumber, fetched, changedFiles: changedFiles, mapping: mapping, repositoryLabels, closingIssueIdentities, issueIdentity, issueNumber, issue, options });
}

async function readInLabelAssociation(input: InLabelAssociationContext, scoped: WatchLabelScope['association'] | undefined) {
  if (scoped) return { ok: true as const, value: scoped.number === null ? [] : [resourceIdentity(scoped.number)] };
  return input.provider.changeRequests?.listClosingIssues
    ? input.provider.changeRequests.listClosingIssues({ context: input.operationContext, target: input.pullRequestIdentity })
    : unsupportedProviderOperation(input.provider, 'changeRequests.listClosingIssues');
}

async function readInLabelEvidence(input: InLabelReadContext): Promise<PullRequestResult> {
  const { cwd, provider, context, operationContext, repository, pullRequestIdentity, prNumber, inspected } = input;
  const fetched = normalizeProviderPullRequest(inspected, repository, prNumber ?? 0);
  const files = provider.changeRequests?.listFiles
    ? await provider.changeRequests.listFiles({ context: operationContext, target: pullRequestIdentity })
    : unsupportedProviderOperation(provider, 'changeRequests.listFiles');
  if (!files.ok) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, files.error);
  const mapping = input.options.watchLabelScope ? { ok: true as const, value: input.options.watchLabelScope.mapping } : readInLabelMapping(cwd);
  if (!mapping.ok) return result('failed', null, null, prNumber, {
    platform: context.platform, capabilities: context.capabilities, pullRequest: fetched,
    resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, error: mapping.error
  });
  let repositoryLabels = new Set<string>();
  if (Object.keys(mapping.value).length > 0) {
    const labels = provider.issues?.listLabels
      ? await provider.issues.listLabels({ context: operationContext })
      : unsupportedProviderOperation(provider, 'issues.listLabels');
    if (!labels.ok) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, labels.error);
    repositoryLabels = new Set(labels.value);
  }
  const plannedTarget = planInLabelUpdate({
    changedFiles: files.value, currentLabels: fetched.labels,
    mapping: mapping.value, repositoryLabels
  });
  if (plannedTarget.error) return result('failed', null, null, prNumber, {
    platform: context.platform, capabilities: context.capabilities, pullRequest: fetched,
    resource: { kind: 'pull-request', number: prNumber, identity: pullRequestIdentity }, error: plannedTarget.error
  });
  return associateInLabelIssue({ ...input, fetched, changedFiles: files.value, mapping: mapping.value, repositoryLabels });
}

async function inspectInLabelPullRequest(input: Omit<InLabelReadContext, 'prNumber' | 'inspected'>): Promise<PullRequestResult> {
  const { cwd, provider, context, operationContext, repository, pullRequestIdentity, options } = input;
  let prNumber = resourceIdentityNumber(pullRequestIdentity);
  const inspected = provider.changeRequests?.inspect
    ? await provider.changeRequests.inspect({ context: operationContext, target: pullRequestIdentity })
    : unsupportedProviderOperation(provider, 'changeRequests.inspect');
  if (!inspected.ok) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, inspected.error);
  const identityError = inspectedPullRequestIdentityError(inspected.value, pullRequestIdentity);
  if (identityError) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, identityError);
  if (options.watchLabelScope && !watchProviderSnapshotUnchanged(inspected.value, repository, prNumber, options.watchLabelScope.snapshot)) return inLabelProviderFailure(context, pullRequestIdentity, prNumber, { code: 'IN_LABEL_SYNC_HEAD_CHANGED', message: 'PR state, head, or base changed before label synchronization', retryable: true });
  if (Number.isSafeInteger(inspected.value.number) && (inspected.value.number as number) > 0) {
    prNumber = inspected.value.number as number;
  }
  return readInLabelEvidence({ cwd, provider, context, operationContext, repository, pullRequestIdentity, prNumber, inspected: inspected.value, options });
}

async function syncPlatformPullRequestInLabels(prToken: string | number, options: SharedOptions & { dryRun?: boolean } = {}): Promise<PullRequestResult> {
  const cwd = path.resolve(options.cwd || process.cwd());
  const token = String(prToken);
  const loaded = await resolvePlatformProviderContext({ cwd, client: options.client });
  const context = loaded.ok ? loaded.value.context : loaded.context;
  const usable = (context.status === 'no-op' || context.status === 'degraded') && context.platform.repository;
  if (!loaded.ok || !usable) return result(context.status, null, null, null, {
    platform: context.platform, capabilities: context.capabilities, operations: context.operations, error: context.error
  });
  if (!token || token.trim() !== token) return result('failed', null, null, null, {
    platform: context.platform, capabilities: context.capabilities,
    error: { code: 'PR_IDENTITY_INVALID', message: 'PR identity token must be non-empty and trimmed', retryable: false }
  });
  const provider = loaded.value.provider;
  const operationContext = providerOperationContext(loaded.value);
  const repository = context.platform.repository!;
  let pullRequestIdentity: ResourceIdentity;
  try {
    pullRequestIdentity = providerResourceToken(provider, 'pull-request', token);
  } catch (error) {
    return result('failed', null, null, null, {
      platform: context.platform, capabilities: context.capabilities,
      error: { code: 'PR_IDENTITY_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
    });
  }
  return inspectInLabelPullRequest({ cwd, provider, context, operationContext, repository, pullRequestIdentity, options });
}

function watchPullRequestMatches(pr: PullRequestSnapshot, identity: PrDeliveryIdentity, head: string): boolean {
  return pr.state === 'open' && pr.repository === identity.repository && pr.head.repository === pr.repository && pr.base.repository === pr.repository
    && pr.head.repository === identity.head.repository && pr.head.ref === identity.head.ref && pr.base.repository === identity.base.repository
    && pr.base.ref === identity.base.ref && pr.head.sha === head && /^[a-f0-9]{40}$/i.test(pr.base.sha);
}

function watchPullRequestUnchanged(current: PullRequestSnapshot, initial: PullRequestSnapshot): boolean {
  return current.state === 'open' && current.head.sha === initial.head.sha && current.base.sha === initial.base.sha && current.repository === initial.repository
    && current.head.repository === initial.head.repository && current.head.ref === initial.head.ref
    && current.base.repository === initial.base.repository && current.base.ref === initial.base.ref;
}

function watchProviderSnapshotUnchanged(current: ProviderChangeRequestSnapshot, repository: string, number: number | null, initial: PullRequestSnapshot): boolean {
  if (current.state !== 'open' || freshIdentityError(current)) return false;
  return watchPullRequestUnchanged(normalizeProviderPullRequest(current, repository, number ?? 0), initial);
}

function readTrustedWatchMapping(cwd: string, baseSha: string): { value: Record<string, unknown>; error?: never } | { value?: never; error: { code: string; message: string } } {
  try {
    const config = JSON.parse(execNoInput('git', ['show', `${baseSha}:.agents/.airc.json`], { cwd, encoding: 'utf8' })) as { labels?: { in?: unknown } };
    const trusted = validateInLabelMapping(config.labels?.in);
    const local = readInLabelMapping(cwd);
    if (!trusted.ok || !local.ok) return { error: { code: 'IN_LABEL_SYNC_CONFIG_INVALID', message: 'Trusted or local in-label mapping is invalid' } };
    const a = inLabelMappingDigest(trusted.value); const b = inLabelMappingDigest(local.value);
    if (!a.ok || !b.ok || a.digest !== b.digest) return { error: { code: 'IN_LABEL_SYNC_CONFIG_MISMATCH', message: 'Working mapping differs from PR base mapping' } };
    return { value: trusted.value };
  } catch (error) { return { error: { code: 'IN_LABEL_SYNC_CONFIG_INVALID', message: `Cannot read PR base mapping: ${error instanceof Error ? error.message : String(error)}` } }; }
}

function watchScopeIsValid(base: Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>): boolean {
  return base.fact?.state === 'bound' && base.context.platform.type === 'github' && base.context.platform.repository === 'fitlab-ai/agent-infra'
    && base.fact.identity.repository === base.context.platform.repository && !!base.prIdentity && !!base.prNumber;
}

async function executeWatchInLabels(input: { base: Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>; pr: PullRequestSnapshot; prIdentity: ResourceIdentity; prNumber: number; mapping: Record<string, unknown>; options: InspectionOptions }): Promise<PullRequestResult> {
  const { base, pr, prIdentity, prNumber, mapping, options } = input;
  const client = (options.client || createGitHubClient()) as ReturnType<typeof createGitHubClient>;
  const association = fetchScopedClosingIssue(client, pr.repository, base.resolved.repoRoot, prNumber);
  if (!association.ok) return result('failed', base.resolved.taskId, base.issueNumber, prNumber, { platform: base.context.platform, capabilities: base.context.capabilities, error: { ...association.error, retryable: false } });
  const scope = { snapshot: pr, association: association.value, mapping };
  const synced = await inspectInLabelPullRequest({ cwd: base.resolved.repoRoot, provider: base.provider, context: base.context, operationContext: providerOperationContext(base.loadedContext), repository: pr.repository, pullRequestIdentity: prIdentity, options: { ...options, watchLabelScope: scope } });
  const final = await inspectExternalPullRequest(base, prIdentity, true, true);
  if (final.error || !final.pullRequest || !watchPullRequestUnchanged(final.pullRequest, pr)) return { ...synced, status: 'blocked', error: { code: 'IN_LABEL_SYNC_HEAD_CHANGED', message: 'PR changed after label synchronization; effects may be partial or unknown', retryable: true } };
  return synced;
}

async function syncWatchPullRequestInLabels(taskRef: string, expectedHead: string, options: InspectionOptions = {}): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  const fail = (code: string, message: string, status: 'failed' | 'blocked' = 'failed') => result(status, base.resolved.taskId, base.issueNumber, base.prNumber, { platform: base.context.platform, capabilities: base.context.capabilities, error: { code, message, retryable: status === 'blocked' } });
  if (!watchScopeIsValid(base) || base.fact?.state !== 'bound' || !base.prIdentity || !base.prNumber) return fail('IN_LABEL_SYNC_SCOPE_INVALID', 'Task and provider must bind the authorized repository and PR');
  if (!/^[a-f0-9]{40}$/i.test(expectedHead)) return fail('IN_LABEL_SYNC_HEAD_INVALID', 'Expected PR head must be a full SHA');
  const initial = await inspectExternalPullRequest(base, base.prIdentity, true, true);
  const pr = initial.pullRequest;
  if (initial.error || !pr || !watchPullRequestMatches(pr, base.fact.identity, expectedHead)) return fail('IN_LABEL_SYNC_HEAD_CHANGED', 'Bound PR identity, head, or base cannot be verified', 'blocked');
  const mapping = readTrustedWatchMapping(base.resolved.repoRoot, pr.base.sha);
  if (mapping.error) return fail(mapping.error.code, mapping.error.message);
  return executeWatchInLabels({ base, pr, prIdentity: base.prIdentity, prNumber: base.prNumber, mapping: mapping.value, options });
}

function activityMutation(content: string, line: string): TaskMutation[] {
  const section = locateActivityLog(content);
  if (!section) return [];
  return [{ kind: 'section', aliases: ['活动日志', 'Activity Log'], heading: section.heading,
    body: `${section.body}${section.body ? '\n' : ''}${line}` }];
}

function deliveryIdentity(pullRequest: PullRequestSnapshot) {
  return {
    resource: pullRequestIdentity(pullRequest),
    repository: pullRequest.repository,
    url: pullRequest.url,
    head: { ...pullRequest.head },
    base: { ...pullRequest.base }
  };
}

function factTimestamp(timestamp: string): string {
  return new Date(timestamp.replace(' ', 'T')).toISOString();
}

function boundFactFor(
  pullRequest: PullRequestSnapshot,
  source: PrDeliveryBindingSource,
  issue: number | ResourceIdentity | null,
  verifiedAt: string
): PrDeliveryFact {
  return buildBoundFact({
    identity: deliveryIdentity(pullRequest),
    source,
    ...(typeof issue === 'object' ? { issueIdentity: issue } : { issueNumber: issue }),
    verifiedAt: factTimestamp(verifiedAt),
    remoteState: pullRequest.state,
    mergedAt: pullRequest.state === 'closed' ? pullRequest.mergedAt : null,
    mergeCommitSha: pullRequest.state === 'closed' ? pullRequest.mergeCommitSha : null
  });
}

function writeCreateStarted(base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true }, agent: string) {
  const metadata = captureTaskWriteMetadata();
  return writeTask({
    taskRef: base.resolved.taskId,
    expectedState: 'active',
    mutations: activityMutation(base.content, `- ${metadata.timestamp} — **Create PR [started]** by ${agent} — started`)
  }, { repoRoot: base.resolved.repoRoot, metadataProvider: () => metadata });
}

function boundIdentityMatches(previous: ReturnType<typeof deliveryIdentity>, current: ReturnType<typeof deliveryIdentity>): boolean {
  return repositoryKey(previous.repository) === repositoryKey(current.repository)
    && repositoryKey(previous.head.repository) === repositoryKey(current.head.repository)
    && previous.head.ref === current.head.ref
    && repositoryKey(previous.base.repository) === repositoryKey(current.base.repository)
    && previous.base.ref === current.base.ref;
}

function bindIdentity(
  base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true },
  pullRequest: PullRequestSnapshot,
  agent: string,
  source: PrDeliveryBindingSource,
  dryRun = false,
  expectedHead?: string,
  expectedHeadSha?: string
) {
  const identity = validateWriterIdentity(base, pullRequest, {
    expectedHead: source === 'explicit-bind' ? String(base.frontmatter.branch || '') : expectedHead,
    expectedHeadSha,
    errorCode: 'PR_BIND_IDENTITY_MISMATCH'
  });
  if (!identity.ok) return { status: 'failed' as const, error: identity.error };
  if (base.prIdentity && !resourceIdentityEquals(base.prIdentity, pullRequestIdentity(pullRequest))) return { status: 'failed' as const, error: {
    code: 'PR_BIND_CONFLICT', message: 'Task is already bound to a different pull request identity'
  } };
  if (base.prIdentity && resourceIdentityEquals(base.prIdentity, pullRequestIdentity(pullRequest)) && base.fact?.state === 'bound') {
    const previous = base.fact.identity;
    const current = deliveryIdentity(pullRequest);
    if (!boundIdentityMatches(previous, current)) return { status: 'failed' as const, error: {
      code: 'PR_BIND_IDENTITY_MISMATCH', message: `Task binding for PR #${pullRequest.number} does not match the fetched pull request identity`
    } };
    return { status: 'no-op' as const, error: null };
  }
  const current = fs.readFileSync(base.resolved.taskMdPath, 'utf8');
  const metadata = captureTaskWriteMetadata();
  const fact = boundFactFor(pullRequest, source, taskIssueIdentity(base.frontmatter), metadata.timestamp);
  const factMutation = factFrontmatterMutation(fact);
  return writeTask({
    taskRef: base.resolved.taskId,
    expectedState: 'active',
    dryRun,
    mutations: [
      { kind: 'frontmatter', set: { ...factMutation.set, assigned_to: agent } },
      ...activityMutation(current, `- ${metadata.timestamp} — **Create PR** by ${agent} — PR #${pullRequest.number} created → ${pullRequest.url}`)
    ]
  }, { repoRoot: base.resolved.repoRoot, metadataProvider: () => metadata });
}

async function bindPlatformPullRequestImpl(taskRef: string, options: BindOptions): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (!base.fact) return result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  });
  let prIdentity: ResourceIdentity;
  try { prIdentity = providerResourceToken(base.provider, 'pull-request', String(options.pr)); }
  catch (error) { return result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, { error: { code: 'PLATFORM_IDENTITY_TOKEN_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false } }); }
  const requestedNumber = resourceIdentityNumber(prIdentity);
  if (base.prIdentity && !resourceIdentityEquals(base.prIdentity, prIdentity)) return result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    error: { code: 'PR_BIND_CONFLICT', message: 'Task is already bound to a different pull request identity', retryable: false }
  });
  const inspected = await inspectExternalPullRequest(base, prIdentity, true);
  if (inspected.status === 'failed' || inspected.status === 'blocked' || !inspected.pullRequest) return inspected;
  return bindInspectedPullRequest(base, options, inspected.pullRequest, requestedNumber);
}

function bindInspectedPullRequest(
  base: Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>,
  options: BindOptions,
  pullRequest: PullRequestSnapshot,
  requestedNumber: number | null
): PullRequestResult {
  const initialIdentity = validateWriterIdentity(base, pullRequest, {
    expectedHead: String(base.frontmatter.branch || ''),
    expectedHeadSha: options.expectedHeadSha,
    errorCode: 'PR_BIND_IDENTITY_MISMATCH'
  });
  if (!initialIdentity.ok) return result('failed', base.resolved.taskId, base.issueNumber, requestedNumber, {
    pullRequest, error: initialIdentity.error
  });
  const written = bindIdentity(base, pullRequest, options.agent, 'explicit-bind', options.dryRun, undefined, options.expectedHeadSha);
  if (written.status === 'failed') return result('failed', base.resolved.taskId, base.issueNumber, requestedNumber, {
    pullRequest, error: { code: written.error.code, message: written.error.message, retryable: false }
  });
  return result(options.dryRun ? 'planned' : written.status === 'no-op' ? 'no-op' : 'applied', base.resolved.taskId, base.issueNumber, options.dryRun ? base.prNumber : pullRequest.number, {
    changed: !options.dryRun && written.status === 'applied', platform: base.context.platform, capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: pullRequest.number, identity: pullRequestIdentity(pullRequest) }, pullRequest,
    operations: [{ name: 'task:bind-pr', status: options.dryRun ? 'planned' : written.status === 'no-op' ? 'no-op' : 'applied', reasonCode: null }], error: null
  });
}

async function bindPlatformPullRequestWithProjection(taskRef: string, options: BindOptions): Promise<PullRequestResult> {
  const intent: PlatformPullRequestIntent = { action: 'bind', prToken: String(options.pr) };
  return journalPullRequestOperation(taskRef, options, intent, `pr:${options.pr}`, { pr: String(options.pr) },
    () => bindPlatformPullRequestImpl(taskRef, options));
}

function externalEvidenceNote(
  issueIdentity: ResourceIdentity | null,
  source: 'unique' | 'explicit',
  pullRequest: PullRequestSnapshot
): string {
  return [
    `authorization=${source}`,
    externalIdentityEvidenceNote(issueIdentity, pullRequest)
  ].join('; ');
}

function externalIdentityEvidenceNote(
  issueIdentity: ResourceIdentity | null,
  pullRequest: PullRequestSnapshot
): string {
  const issueLabel = issueIdentity
    ? issueIdentity.kind === 'number' ? `#${issueIdentity.value}` : `${issueIdentity.kind}:${issueIdentity.value}`
    : 'unknown';
  return [
    `issue=${issueLabel}`,
    `pr=#${pullRequest.number}`,
    `url=${pullRequest.url}`,
    `base=${pullRequest.base.repository}:${pullRequest.base.ref}@${pullRequest.base.sha}`,
    `head=${pullRequest.head.repository}:${pullRequest.head.ref}@${pullRequest.head.sha}`,
    `mergedAt=${pullRequest.mergedAt}`,
    `mergeCommitSha=${pullRequest.mergeCommitSha}`
  ].join('; ');
}

type ReadyPlatformContext = Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>;
type SelectedExternalPullRequest = Extract<ExternalPullRequestSelection, { status: 'selected' }>;

function completionInventoryResult(base: ReadyPlatformContext, options: ResolveExternalOptions): ExternalPullRequestResult | null {
  const inventory = inspectCompletionArtifacts(base.resolved.taskId, { repoRoot: base.resolved.repoRoot });
  if (inventory.status === 'failed') return externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    error: { code: inventory.error?.code || 'ARTIFACT_TOPOLOGY_CONFLICT', message: inventory.error?.message || 'Completion artifact inventory failed', retryable: false }
  }));
  if (inventory.artifacts.length === 0) {
    if (!base.issueIdentity) return externalResult(result('failed', base.resolved.taskId, null, base.prNumber, {
      platform: base.context.platform, capabilities: base.context.capabilities,
      error: { code: 'EXTERNAL_DELIVERY_ISSUE_REQUIRED', message: 'External delivery requires a valid platform issue identity', retryable: false }
    }));
    return null;
  }
  if (options.pr !== undefined) return externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    error: { code: 'EXTERNAL_DELIVERY_NOT_APPLICABLE', message: 'External PR selection is only valid when the completion inventory is empty', retryable: false }
  }), { mode: 'normal' });
  return externalResult(result('no-op', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    operations: [{ name: 'external-pr:inventory', status: 'no-op', reasonCode: 'CANONICAL_ARTIFACTS_PRESENT' }], error: null
  }), { mode: 'normal' });
}

async function selectExternalPullRequestForTask(base: ReadyPlatformContext, options: ResolveExternalOptions): Promise<
  { selected: ExternalPullRequestSelection; error: null } | { selected: null; error: ExternalPullRequestResult }
> {
  const inspected = base.provider.changeRequests?.listClosing
    ? await base.provider.changeRequests.listClosing({ context: providerOperationContext(base.loadedContext), issue: base.issueIdentity! })
    : unsupportedProviderOperation(base.provider, 'changeRequests.listClosing');
  if (!inspected.ok || !inspected.value) {
    const error = 'error' in inspected && inspected.error
      ? inspected.error
      : { code: 'PR_IDENTITY_INVALID', message: 'Closing PR inspection returned no candidates', retryable: false };
    return { selected: null, error: externalResult(result(error.retryable ? 'blocked' : 'failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
      platform: base.context.platform, capabilities: base.context.capabilities, error
    })) };
  }
  const candidates = (inspected.value as ProviderChangeRequestSnapshot[]).map((item) =>
    normalizeProviderPullRequest(item, base.context.platform.repository!, item.number || 0));
  let explicitIdentity: ResourceIdentity | null = null;
  if (options.pr !== undefined) {
    try { explicitIdentity = providerResourceToken(base.provider, 'pull-request', String(options.pr)); }
    catch (error) {
      return { selected: null, error: externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
        platform: base.context.platform, capabilities: base.context.capabilities,
        error: { code: 'PLATFORM_IDENTITY_TOKEN_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
      })) };
    }
  }
  return { selected: selectExternalPullRequest(candidates, base.context.platform.repository!, base.prIdentity, explicitIdentity), error: null };
}

function externalSelectionResult(base: ReadyPlatformContext, selected: ExternalPullRequestSelection): ExternalPullRequestResult | null {
  if (selected.status === 'normal') return externalResult(result('no-op', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    operations: [{ name: 'external-pr:select', status: 'no-op', reasonCode: 'NO_ELIGIBLE_CANDIDATE' }], error: null
  }), { mode: 'normal', candidates: selected.candidates, eligible: selected.eligible });
  if (selected.status === 'failed') return externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    error: { code: selected.code, message: selected.message, retryable: false }
  }), { candidates: selected.candidates, eligible: selected.eligible });
  return null;
}

function externalSelectionFailure(
  base: ReadyPlatformContext,
  selected: SelectedExternalPullRequest,
  pullRequest: PullRequestSnapshot,
  error: NonNullable<PullRequestResult['error']>
): ExternalPullRequestResult {
  return externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, pullRequest, error
  }), { candidates: selected.candidates, eligible: selected.eligible, selected: pullRequest });
}

async function recheckExternalPullRequest(base: ReadyPlatformContext, selected: SelectedExternalPullRequest): Promise<
  { pullRequest: PullRequestSnapshot; error: null } | { pullRequest: null; error: ExternalPullRequestResult }
> {
  const initialIdentity = validateWriterIdentity(base, selected.selected, { errorCode: 'PR_EXTERNAL_IDENTITY_MISMATCH' });
  if (!initialIdentity.ok) return { pullRequest: null, error: externalSelectionFailure(base, selected, selected.selected, initialIdentity.error) };
  const response = base.provider.changeRequests?.inspect
    ? await base.provider.changeRequests.inspect({ context: providerOperationContext(base.loadedContext), target: pullRequestIdentity(selected.selected) })
    : unsupportedProviderOperation(base.provider, 'changeRequests.inspect');
  if (!response.ok || !response.value) {
    const error = response.ok
      ? { code: 'PR_EXTERNAL_RECHECK_FAILED', message: 'Selected pull request recheck returned no identity', retryable: false }
      : response.error;
    return { pullRequest: null, error: externalResult(result(error.retryable ? 'blocked' : 'failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
      platform: base.context.platform, capabilities: base.context.capabilities, pullRequest: selected.selected, error
    }), { candidates: selected.candidates, eligible: selected.eligible, selected: selected.selected }) };
  }
  const identityError = inspectedPullRequestIdentityError(response.value, pullRequestIdentity(selected.selected));
  if (identityError) return { pullRequest: null, error: externalResult(result(identityError.retryable ? 'blocked' : 'failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, pullRequest: selected.selected, error: identityError
  }), { candidates: selected.candidates, eligible: selected.eligible, selected: selected.selected }) };
  const freshError = freshIdentityError(response.value, true);
  if (freshError) return { pullRequest: null, error: externalSelectionFailure(base, selected, selected.selected, freshError) };
  const current = normalizeProviderPullRequest(response.value, base.context.platform.repository!, selected.selected.number, selected.selected);
  if (!sameDeliveryIdentity(selected.selected, current)) return { pullRequest: null, error: externalSelectionFailure(base, selected, current,
    { code: 'PR_EXTERNAL_IDENTITY_MISMATCH', message: 'Selected pull request identity changed before task binding', retryable: false }) };
  const finalIdentity = validateWriterIdentity(base, current, { errorCode: 'PR_EXTERNAL_IDENTITY_MISMATCH' });
  if (!finalIdentity.ok) return { pullRequest: null, error: externalSelectionFailure(base, selected, current, finalIdentity.error) };
  const finalEvidence = validateExternalMergedEvidence(selected.selected, current);
  if (!finalEvidence.ok) return { pullRequest: null, error: externalSelectionFailure(base, selected, current, finalEvidence.error) };
  return { pullRequest: current, error: null };
}

function bindExternalPullRequest(
  base: ReadyPlatformContext,
  options: ResolveExternalOptions,
  selected: SelectedExternalPullRequest,
  pullRequest: PullRequestSnapshot
): ExternalPullRequestResult {
  const identity = pullRequestIdentity(pullRequest);
  if (base.prIdentity && !resourceIdentityEquals(base.prIdentity, identity)) return externalSelectionFailure(base, selected, pullRequest,
    { code: 'PR_BIND_CONFLICT', message: 'Selected identity does not match the task binding', retryable: false });
  if (base.prIdentity && base.fact?.state === 'bound') return externalResult(result('no-op', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, pullRequest,
    operations: [{ name: 'task:bind-external-pr', status: 'no-op', reasonCode: 'EVIDENCE_ALREADY_RECORDED' }], error: null
  }), { mode: 'external', authorization: selected.source, candidates: selected.candidates, eligible: selected.eligible, selected: pullRequest });

  const metadata = captureTaskWriteMetadata();
  const note = externalEvidenceNote(base.issueIdentity, selected.source, pullRequest);
  const write = writeTask({
    taskRef: base.resolved.taskId,
    expectedState: 'active',
    dryRun: options.dryRun,
    mutations: [
      { kind: 'frontmatter', set: { ...factFrontmatterMutation(boundFactFor(pullRequest, selected.source === 'unique' ? 'external-unique' : 'external-explicit', base.issueNumber, metadata.timestamp)).set, assigned_to: options.agent } },
      ...activityMutation(base.content, `- ${metadata.timestamp} — **Bind External PR** by ${options.agent} — ${note}`)
    ]
  }, { repoRoot: base.resolved.repoRoot, metadataProvider: () => metadata });
  if (write.status === 'failed') return externalResult(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, pullRequest,
    error: { code: write.error.code, message: write.error.message, retryable: false }
  }), { candidates: selected.candidates, eligible: selected.eligible, selected: pullRequest });
  const status = options.dryRun ? 'planned' : write.status === 'applied' ? 'applied' : 'no-op';
  return externalResult(result(status, base.resolved.taskId, base.issueNumber, options.dryRun ? base.prNumber : pullRequest.number, {
    changed: !options.dryRun && write.changed, platform: base.context.platform, capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: pullRequest.number }, pullRequest,
    operations: [{ name: 'task:bind-external-pr', status, reasonCode: null }], error: null
  }), { mode: 'external', authorization: selected.source, candidates: selected.candidates, eligible: selected.eligible, selected: pullRequest });
}

async function resolveExternalPullRequest(taskRef: string, options: ResolveExternalOptions): Promise<ExternalPullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return externalResult(base.output);
  if (!base.fact) return externalResult(result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  }));
  const inventory = completionInventoryResult(base, options);
  if (inventory) return inventory;
  const candidateResult = await selectExternalPullRequestForTask(base, options);
  if (candidateResult.error) return candidateResult.error;
  const selectionResult = externalSelectionResult(base, candidateResult.selected);
  if (selectionResult) return selectionResult;
  const rechecked = await recheckExternalPullRequest(base, candidateResult.selected as SelectedExternalPullRequest);
  if (rechecked.error) return rechecked.error;
  return bindExternalPullRequest(base, options, candidateResult.selected as SelectedExternalPullRequest, rechecked.pullRequest);
}

async function createPlatformPullRequestImpl(taskRef: string, options: CreateOptions): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return withCreation(base.output, PRECONDITION_NOT_CREATED);
  if (!options.base || !options.head || !options.title.trim() || !options.body.trim()) {
    return withCreation(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
      error: { code: 'PR_PAYLOAD_INVALID', message: 'base, head, title and body are required', retryable: false }
    }), PRECONDITION_NOT_CREATED);
  }
  try {
    return await createExternalPullRequest(options, base);
  } catch (error) {
    return withCreation(result('failed', base.resolved.taskId, base.issueNumber, null, {
      platform: base.context.platform,
      capabilities: base.context.capabilities,
      error: {
        code: 'PR_CREATE_FAILED',
        message: error instanceof Error ? error.message : String(error),
        retryable: false
      }
    }), PRECONDITION_NOT_CREATED);
  }
}

async function inspectRecoveredBoundPullRequest(base: ReadyPlatformContext, options: SharedOptions & { agent: string; base: string; head: string }, headSha: string): Promise<PullRequestResult> {
  const inspected = await inspectExternalPullRequest(base, base.prIdentity!);
  if (!inspected.pullRequest || inspected.status === 'failed' || inspected.status === 'blocked'
    || inspected.pullRequest.base.repository !== base.context.platform.repository
    || inspected.pullRequest.base.ref !== options.base || inspected.pullRequest.head.ref !== options.head
    || inspected.pullRequest.head.sha !== headSha) {
    return result('blocked', base.resolved.taskId, base.issueNumber, base.prNumber, {
      error: inspected.error ?? { code: 'PLATFORM_OPERATION_PR_NOT_CONFIRMED', message: 'Bound pull request does not match the pending create intent', retryable: true }
    });
  }
  return inspected;
}

async function bindRecoveredPullRequest(base: ReadyPlatformContext, options: SharedOptions & { agent: string; base: string; head: string }, headSha: string, number: number): Promise<PullRequestResult> {
  const bound = await bindPlatformPullRequest(base.resolved.taskId, { agent: options.agent, cwd: base.resolved.repoRoot, client: options.client, pr: number, skipQueue: true, expectedHeadSha: headSha });
  if (!bound.pullRequest || (bound.status !== 'applied' && bound.status !== 'no-op') || bound.error) return bound;
  if (bound.pullRequest.base.repository !== base.context.platform.repository || bound.pullRequest.base.ref !== options.base
    || bound.pullRequest.head.repository !== base.context.platform.repository || bound.pullRequest.head.ref !== options.head
    || bound.pullRequest.head.sha !== headSha) return result('blocked', base.resolved.taskId, base.issueNumber, bound.task.prNumber, {
    error: { code: 'PLATFORM_OPERATION_PR_NOT_CONFIRMED', message: 'Bound pull request changed while recovering the create intent', retryable: true }
  });
  return bound;
}

function matchesRecoveryCandidate(candidate: PullRequestSnapshot, repository: string, options: { base: string; head: string }, headSha: string): boolean {
  return candidate.base.repository === repository && candidate.base.ref === options.base
    && candidate.head.repository === repository && candidate.head.ref === options.head && candidate.head.sha === headSha;
}

async function recoveryHeadSha(base: ReadyPlatformContext, head: string): Promise<{ ok: true; sha: string } | { ok: false; output: PullRequestResult }> {
  if (base.provider.changeRequests?.verifyHead) {
    const verified = await base.provider.changeRequests.verifyHead({ context: providerOperationContext(base.loadedContext), head });
    if (!verified.ok) return { ok: false, output: providerPullRequestError(base, verified.error, base.prNumber) };
    return { ok: true, sha: verified.value.sha };
  }
  const sha = typeof base.frontmatter.delivery_remote_head === 'string' ? base.frontmatter.delivery_remote_head.trim() : '';
  if (!sha) return { ok: false, output: result('blocked', base.resolved.taskId, base.issueNumber, base.prNumber, {
    error: { code: 'PR_HEAD_UNVERIFIED', message: 'Verify and record the delivered remote head before retrying pull-request recovery', retryable: true }
  }) };
  return { ok: true, sha };
}

async function recoverCreatedPullRequest(
  taskRef: string,
  options: SharedOptions & { agent: string; base: string; head: string }
): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (!base.issueIdentity) return result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    error: { code: 'PLATFORM_OPERATION_ISSUE_REQUIRED', message: 'Pull-request recovery requires a bound Issue identity', retryable: false }
  });
  const head = await recoveryHeadSha(base, options.head);
  if (!head.ok) return head.output;
  const headSha = head.sha;
  if (base.prIdentity) return inspectRecoveredBoundPullRequest(base, options, headSha);
  const candidates = base.provider.changeRequests?.listClosing
    ? await base.provider.changeRequests.listClosing({ context: providerOperationContext(base.loadedContext), issue: base.issueIdentity })
    : unsupportedProviderOperation(base.provider, 'changeRequests.listClosing');
  if (!candidates.ok) return providerPullRequestError(base, candidates.error, null);
  const matches = candidates.value.map((candidate) => normalizeProviderPullRequest(candidate, base.context.platform.repository!, candidate.number || 0))
    .filter((candidate) => matchesRecoveryCandidate(candidate, base.context.platform.repository!, options, headSha));
  if (matches.length !== 1 || !matches[0]?.number) return result('blocked', base.resolved.taskId, base.issueNumber, null, {
    error: { code: matches.length > 1 ? 'PLATFORM_OPERATION_PR_AMBIGUOUS' : 'PLATFORM_OPERATION_PR_NOT_CONFIRMED',
      message: 'Pending pull-request creation does not resolve to one exact repository/base/head identity', retryable: true }
  });
  return bindRecoveredPullRequest(base, options, headSha, matches[0].number);
}

async function createPlatformPullRequestWithProjection(taskRef: string, options: CreateOptions): Promise<PullRequestResult> {
  const intent: PlatformPullRequestIntent = { action: 'create', baseRef: options.base, headRef: options.head };
  const identityInput = {
    title: createHash('sha256').update(options.title).digest('hex'),
    body: createHash('sha256').update(options.body).digest('hex'),
    draft: options.draft === true
  };
  return journalPullRequestOperation(taskRef, options, intent, `head:${options.head}:base:${options.base}`, identityInput,
    () => createPlatformPullRequestImpl(taskRef, options));
}

async function reuseBoundPullRequest(options: CreateOptions, base: ReadyPlatformContext, verifiedHeadSha: string | undefined): Promise<PullRequestResult> {
  const inspected = await inspectExternalPullRequest(base, base.prIdentity!, true);
  if (inspected.status === 'failed' || inspected.status === 'blocked') {
    return withCreation(inspected, PRECONDITION_NOT_CREATED);
  }
  const deliveredHeadSha = typeof base.frontmatter.delivery_remote_head === 'string'
    ? base.frontmatter.delivery_remote_head
    : undefined;
  const expectedHeadSha = verifiedHeadSha ?? deliveredHeadSha;
  if (!expectedHeadSha) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: base.prNumber, identity: base.prIdentity! },
    pullRequest: inspected.pullRequest,
    error: { code: 'PR_HEAD_UNVERIFIED', message: 'Unable to verify the bound pull request head SHA', retryable: false }
  }), PRECONDITION_NOT_CREATED);
  const identity = validateWriterIdentity(base, inspected.pullRequest ?? null, {
    expectedHead: options.head,
    expectedHeadSha,
    errorCode: 'PR_BIND_IDENTITY_MISMATCH'
  });
  if (!identity.ok) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: base.prNumber, identity: base.prIdentity! },
    pullRequest: inspected.pullRequest,
    error: identity.error
  }), PRECONDITION_NOT_CREATED);
  return withCreation({ ...inspected, result: 'no_op' }, { kind: 'no-op', createdByCurrentOperation: false });
}

async function bindCreatedPullRequest(options: CreateOptions, base: ReadyPlatformContext, verifiedHeadSha: string | undefined, remoteId: string): Promise<PullRequestResult> {
  let createdIdentity: ResourceIdentity;
  try { createdIdentity = providerResourceIdentity(base.provider, 'pull-request', remoteId); }
  catch (error) {
    return withCreation(result('failed', base.resolved.taskId, base.issueNumber, null, {
      platform: base.context.platform, capabilities: base.context.capabilities,
      error: { code: 'PR_CREATE_RESPONSE_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
    }), { kind: 'created', createdByCurrentOperation: true });
  }
  const number = resourceIdentityNumber(createdIdentity);
  const fallbackNumber = number ?? 0;
  const fallback = normalizeProviderPullRequest({
    id: remoteId,
    identity: createdIdentity,
    number: number || undefined,
    state: 'open',
    title: options.title,
    body: options.body,
    headSha: '',
    baseSha: '',
    head: { repository: base.context.platform.repository!, ref: options.head, sha: '' },
    base: { repository: base.context.platform.repository!, ref: options.base, sha: '' },
    displayUrl: `${base.provider.type}:${remoteId}`
  }, base.context.platform.repository!, fallbackNumber);
  const inspected = base.provider.changeRequests?.inspect
    ? await base.provider.changeRequests.inspect({
      context: providerOperationContext(base.loadedContext),
      target: createdIdentity
    })
    : unsupportedProviderOperation(base.provider, 'changeRequests.inspect');
  if (!inspected.ok) return withCreation(providerPullRequestError(base, inspected.error, number), { kind: 'created', createdByCurrentOperation: true });
  const identityError = inspectedPullRequestIdentityError(inspected.value, createdIdentity);
  if (identityError) return withCreation(providerPullRequestError(base, identityError, number), { kind: 'created', createdByCurrentOperation: true });
  const freshError = freshIdentityError(inspected.value);
  if (freshError) return withCreation(providerPullRequestError(base, freshError, number), { kind: 'created', createdByCurrentOperation: true });
  const pullRequest = normalizeProviderPullRequest(
    inspected.value,
    base.context.platform.repository!,
    inspected.value.number ?? fallback.number,
    fallback
  );
  if (!pullRequest.nodeId || !isUsableResourceIdentity(pullRequestIdentity(pullRequest))) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, null, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    error: { code: 'PR_CREATE_RESPONSE_INVALID', message: 'Provider create response lacks validated identity', retryable: false }
  }), { kind: 'created', createdByCurrentOperation: true });
  const identity = validateWriterIdentity(base, pullRequest, {
    expectedHead: options.head,
    expectedHeadSha: verifiedHeadSha,
    errorCode: 'PR_BIND_IDENTITY_MISMATCH'
  });
  if (!identity.ok) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, pullRequest.number, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: pullRequest.number },
    pullRequest,
    error: identity.error
  }), { kind: 'created', createdByCurrentOperation: true });
  const bound = bindIdentity(base, pullRequest, options.agent, 'created', false, options.head);
  if (bound.status === 'failed') return withCreation(result('failed', base.resolved.taskId, base.issueNumber, pullRequest.number, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: pullRequest.number },
    pullRequest,
    error: { code: 'PR_CREATED_BIND_FAILED', message: `${pullRequest.url}: ${bound.error.message}`, retryable: false }
  }), { kind: 'created', createdByCurrentOperation: true });
  return withCreation(result('applied', base.resolved.taskId, base.issueNumber, pullRequest.number, {
    changed: true,
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: pullRequest.number },
    pullRequest,
    operations: [{ name: 'pr:create', status: 'applied', reasonCode: null }, { name: 'task:bind-pr', status: 'applied', reasonCode: null }],
    result: 'pr_created',
    error: null
  }), { kind: 'created', createdByCurrentOperation: true });
}

async function createExternalPullRequest(
  options: CreateOptions,
  base: Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>
): Promise<PullRequestResult> {
  if (!base.fact) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  }), PRECONDITION_NOT_CREATED);
  const target = taskDeliveryTarget(base);
  if (!target.ok) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    error: target.error
  }), PRECONDITION_NOT_CREATED);
  if (options.base !== target.value.baseRef) return withCreation(result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    error: { code: 'PR_DELIVERY_TARGET_MISMATCH', message: `Pull request base '${options.base}' does not match delivery target '${target.value.baseRef}'`, retryable: false }
  }), PRECONDITION_NOT_CREATED);
  let verifiedHeadSha: string | undefined;
  if (base.provider.changeRequests?.verifyHead) {
    const verified = await base.provider.changeRequests.verifyHead({
      context: providerOperationContext(base.loadedContext),
      head: options.head
    });
    if (!verified.ok) return withCreation(providerPullRequestError(base, verified.error, base.prNumber), PRECONDITION_NOT_CREATED);
    verifiedHeadSha = verified.value.sha;
  }
  if (base.prIdentity) return reuseBoundPullRequest(options, base, verifiedHeadSha);
  if (options.dryRun) return withCreation(result('planned', base.resolved.taskId, base.issueNumber, null, {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    operations: [{ name: 'pr:create', status: 'planned', reasonCode: null }],
    result: 'pr_created',
    error: null
  }), { kind: 'planned', action: 'create', createdByCurrentOperation: false });

  const started = writeCreateStarted(base, options.agent);
  if (started.status === 'failed') return withCreation(result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: started.error.code, message: started.error.message, retryable: false }
  }), PRECONDITION_NOT_CREATED);
  const created = base.provider.changeRequests?.create
    ? await base.provider.changeRequests.create({
      context: providerOperationContext(base.loadedContext),
      base: options.base,
      head: options.head,
      title: options.title,
      body: options.body,
      draft: Boolean(options.draft),
      mutation: { idempotencyKey: `pull-request:create:${base.resolved.taskId}` }
    })
    : unsupportedProviderOperation(base.provider, 'changeRequests.create');
  if (!created.ok) return withCreation(providerPullRequestError(base, created.error, null), { kind: 'unknown', errorCode: 'PR_CREATE_OUTCOME_UNKNOWN' });
  return bindCreatedPullRequest(options, base, verifiedHeadSha, String(created.value.remoteId || ''));
}

function softenPullRequestSyncFailure(primaryResult: PullRequestPrimaryResult, output: PullRequestResult): PullRequestResult {
  const warningResult = warningResultForPrimary(primaryResult);
  const authorityError = output.error?.code.startsWith('IN_LABEL_SYNC') || output.error?.code.startsWith('PR_IDENTITY');
  const warning = output.error && output.task.prNumber !== null
    && !authorityError
    && !['PR_NOT_LINKED', 'PR_BIND_CONFLICT'].includes(output.error.code)
    ? {
      code: output.error.code,
      message: output.error.message,
      retryable: output.error.retryable,
      step: 'pr-metadata',
      target: `pull-request:${output.task.prNumber}`,
      severity: 'ACTION_REQUIRED' as const
    }
    : null;
  return warning
    ? { ...output, status: 'applied', changed: false, error: null, result: warningResult, warnings: mergeOperationWarnings([warning]) }
    : output;
}

function buildPullRequestSyncPatch(planned: ReturnType<typeof planPullRequestMetadata>['operations']): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const operation of planned) {
    if (operation.status !== 'planned') continue;
    if (operation.name === 'labels') patch.labels = operation.value;
    if (operation.name === 'assignees') patch.assignees = operation.value;
    if (operation.name === 'closing-issue') patch.body = operation.value;
    if (operation.name === 'milestone') patch.milestone = operation.value;
  }
  return patch;
}

async function syncTaskIssueInLabels(base: ReadyPlatformContext, options: SyncOptions, issue: NonNullable<Awaited<ReturnType<typeof inspectPlatformIssue>>['issue']>, inLabels: string[]): Promise<boolean | PullRequestResult> {
  const desiredIssueLabels = [...new Set([
    ...issue.labels.filter((label) => !label.startsWith('in:')),
    ...inLabels
  ])].sort();
  const updatedIssue = base.provider.issues?.update
    ? await base.provider.issues.update({
      context: providerOperationContext(base.loadedContext),
      target: base.issueIdentity!,
      currentLabels: issue.labels,
      patch: { labels: desiredIssueLabels },
      mutation: { idempotencyKey: `issue:update:${base.resolved.taskId}:in-labels` }
    })
    : unsupportedProviderOperation(base.provider, 'issues.update');
  if (!updatedIssue.ok) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, updatedIssue.error, base.prNumber));
  const issueChanged = updatedIssue.value.changed;
  const rereadIssue = base.provider.issues?.inspect
    ? await base.provider.issues.inspect({ context: providerOperationContext(base.loadedContext), target: base.issueIdentity! })
    : unsupportedProviderOperation(base.provider, 'issues.inspect');
  if (!rereadIssue.ok) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, {
    ...rereadIssue.error,
    code: 'IN_LABEL_SYNC_PARTIAL',
    message: `In-label synchronization is partial or unknown: ${rereadIssue.error.message}`
  }, base.prNumber));
  const actualIssueLabels = rereadIssue.value.labels.filter((label) => label.startsWith('in:')).sort();
  if (actualIssueLabels.join('\0') !== inLabels.join('\0')) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, {
    code: 'IN_LABEL_SYNC_PARTIAL',
    message: 'Issue in: labels did not converge after update',
    retryable: true
  }, base.prNumber));
  return issueChanged;
}

async function verifyTaskPullRequestLabels(base: ReadyPlatformContext, options: SyncOptions, pullRequest: PullRequestSnapshot, planned: ReturnType<typeof planPullRequestMetadata>['operations']): Promise<PullRequestSnapshot | PullRequestResult> {
  const reread = base.provider.changeRequests?.inspect
    ? await base.provider.changeRequests.inspect({ context: providerOperationContext(base.loadedContext), target: base.prIdentity! })
    : unsupportedProviderOperation(base.provider, 'changeRequests.inspect');
  if (!reread.ok) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, {
    ...reread.error,
    code: 'IN_LABEL_SYNC_PARTIAL',
    message: `In-label synchronization is partial or unknown: ${reread.error.message}`
  }, base.prNumber));
  const identityError = inspectedPullRequestIdentityError(reread.value, base.prIdentity!);
  if (identityError) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, {
    ...identityError,
    code: 'IN_LABEL_SYNC_PARTIAL',
    message: `Pull-request metadata synchronization is partial or unknown: ${identityError.message}`
  }, base.prNumber));
  const finalPullRequest = normalizeProviderPullRequest(reread.value, base.context.platform.repository!, base.prNumber || 0, pullRequest);
  const expected = ((planned.find((operation) => operation.name === 'labels')?.value as string[] || [])
    .filter((label) => label.startsWith('in:') || label.startsWith('type:'))).sort();
  const actual = finalPullRequest.labels.filter((label) => label.startsWith('in:') || label.startsWith('type:')).sort();
  if (actual.join('\0') !== expected.join('\0')) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, {
    code: 'IN_LABEL_SYNC_PARTIAL',
    message: 'Pull request labels did not converge after update',
    retryable: true
  }, base.prNumber));
  return finalPullRequest;
}

async function applyTaskPullRequestMetadata(base: ReadyPlatformContext, options: SyncOptions, pullRequest: PullRequestSnapshot, issue: NonNullable<Awaited<ReturnType<typeof inspectPlatformIssue>>['issue']>, inLabels: string[], issueInLabelOperation: PlatformOperation | null, planned: ReturnType<typeof planPullRequestMetadata>['operations'], operations: PlatformOperation[]): Promise<PullRequestResult> {
  let issueChanged = false;
  if (issueInLabelOperation?.status === 'planned') {
    const updatedIssue = await syncTaskIssueInLabels(base, options, issue, inLabels);
    if (typeof updatedIssue !== 'boolean') return updatedIssue;
    issueChanged = updatedIssue;
  }
  const patch = buildPullRequestSyncPatch(planned);
  if (Object.keys(patch).length === 0) return softenPullRequestSyncFailure(options.primaryResult, result(planned.some((operation) => operation.status === 'skipped') ? 'degraded' : 'no-op', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, resource: { kind: 'pull-request', number: base.prNumber }, pullRequest: pullRequest, operations, error: null
  }));
  const updated = base.provider.changeRequests?.update
    ? await base.provider.changeRequests.update({
      context: providerOperationContext(base.loadedContext),
      target: base.prIdentity!,
      currentLabels: pullRequest.labels,
      patch: patch as never,
      mutation: { idempotencyKey: `pull-request:update:${base.resolved.taskId}` }
    })
    : unsupportedProviderOperation(base.provider, 'changeRequests.update');
  if (!updated.ok) {
    const error = issueChanged && !updated.error.code.startsWith('IN_LABEL_SYNC')
      ? { ...updated.error, code: 'IN_LABEL_SYNC_PARTIAL', message: `In-label synchronization is partial or unknown: ${updated.error.message}` }
      : updated.error;
    return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, error, base.prNumber));
  }
  let finalPullRequest = pullRequest;
  if (planned.some((operation) => operation.name === 'labels' && operation.status === 'planned')) {
    const verified = await verifyTaskPullRequestLabels(base, options, pullRequest, planned);
    if ('status' in verified) return verified;
    finalPullRequest = verified;
  }
  return softenPullRequestSyncFailure(options.primaryResult, result(planned.some((operation) => operation.status === 'skipped') ? 'degraded' : 'applied', base.resolved.taskId, base.issueNumber, base.prNumber, {
    changed: issueChanged || updated.value.changed,
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'pull-request', number: base.prNumber },
    pullRequest: finalPullRequest,
    operations: operations.map((operation) => operation.status === 'planned' ? { ...operation, status: 'applied' } : operation),
    error: null
  }));
}

async function checkTaskPullRequestMilestone(base: ReadyPlatformContext, planned: ReturnType<typeof planPullRequestMetadata>['operations']): Promise<PullRequestResult | null> {
  const milestoneOperation = planned.find((operation) => operation.name === 'milestone' && operation.status === 'planned');
  if (milestoneOperation && base.provider.issues?.listMilestones) {
    const milestones = await base.provider.issues.listMilestones({ context: providerOperationContext(base.loadedContext) });
    if (!milestones.ok) return providerPullRequestError(base, milestones.error, base.prNumber);
  }
  return null;
}

async function planTaskPullRequestMetadata(base: ReadyPlatformContext, options: SyncOptions, pullRequest: PullRequestSnapshot, issue: NonNullable<Awaited<ReturnType<typeof inspectPlatformIssue>>['issue']>): Promise<PullRequestResult> {
  let inLabels = pullRequest.labels.filter((label) => label.startsWith('in:')).sort();
  let issueInLabelOperation: PlatformOperation | null = null;
  if (options.metadata && base.provider.issues?.listLabels) {
    const labels = await base.provider.issues.listLabels({ context: providerOperationContext(base.loadedContext) });
    if (!labels.ok) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, labels.error, base.prNumber));
    const target = taskInLabelTarget(base.resolved.repoRoot, base.frontmatter, pullRequest.labels, new Set(labels.value));
    if (!target.ok) return softenPullRequestSyncFailure(options.primaryResult, providerPullRequestError(base, target.error, base.prNumber));
    inLabels = target.value;
    const currentIssueLabels = issue.labels.filter((label) => label.startsWith('in:')).sort();
    issueInLabelOperation = base.context.capabilities.triage
      ? currentIssueLabels.join('\0') === inLabels.join('\0')
        ? { name: 'labels:in:issue', status: 'no-op', reasonCode: null }
        : { name: 'labels:in:issue', status: 'planned', reasonCode: null }
      : { name: 'labels:in:issue', status: 'skipped', reasonCode: 'TRIAGE_REQUIRED' };
  }
  const planned = planPullRequestMetadata({
    pullRequest: pullRequest,
    issue: issue,
    taskType: String(base.frontmatter.type || 'task'),
    issueNumber: base.issueNumber,
    capabilities: base.context.capabilities,
    inLabels
  }).operations.filter((operation) => options.metadata || operation.name === 'closing-issue')
    .filter((operation) => options.closingIssue || operation.name !== 'closing-issue');
  const operations: PlatformOperation[] = [
    ...(issueInLabelOperation ? [issueInLabelOperation] : []),
    ...planned.map(({ name, status, reasonCode }) => ({ name, status, reasonCode }))
  ];
  const milestoneError = await checkTaskPullRequestMilestone(base, planned);
  if (milestoneError) return milestoneError;
  if (options.dryRun) return softenPullRequestSyncFailure(options.primaryResult, result(planned.some((operation) => operation.status === 'planned') ? 'planned' : 'no-op', base.resolved.taskId, base.issueNumber, base.prNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, pullRequest: pullRequest, operations, error: null
  }));
  return applyTaskPullRequestMetadata(base, options, pullRequest, issue, inLabels, issueInLabelOperation, planned, operations);
}

async function syncPlatformPullRequestImpl(taskRef: string, options: SyncOptions): Promise<PullRequestResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return softenPullRequestSyncFailure(options.primaryResult, base.output);
  if (!base.fact) return softenPullRequestSyncFailure(options.primaryResult, result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  }));
  if (!base.prIdentity) return softenPullRequestSyncFailure(options.primaryResult, result('failed', base.resolved.taskId, base.issueNumber, null, {
    error: { code: 'PR_NOT_LINKED', message: 'Task has no verified bound pull request', retryable: false }
  }));
  {
    const inspected = await inspectExternalPullRequest(base, base.prIdentity!);
    if (inspected.status === 'failed' || inspected.status === 'blocked' || !inspected.pullRequest) return softenPullRequestSyncFailure(options.primaryResult, inspected);
    if (!options.metadata && !options.closingIssue) return softenPullRequestSyncFailure(options.primaryResult, result('failed', base.resolved.taskId, base.issueNumber, base.prNumber, {
      error: { code: 'PR_PAYLOAD_INVALID', message: 'sync requires a desired-state option', retryable: false }
    }));
    const issue = await inspectPlatformIssue(taskRef, { cwd: base.resolved.repoRoot, client: base.client });
    if (!issue.issue) return softenPullRequestSyncFailure(options.primaryResult, result(issue.status, base.resolved.taskId, base.issueNumber, base.prNumber, {
      platform: base.context.platform, capabilities: base.context.capabilities, pullRequest: inspected.pullRequest, error: issue.error
    }));
    return planTaskPullRequestMetadata(base, options, inspected.pullRequest, issue.issue);
  }
}

async function syncPlatformPullRequest(taskRef: string, options: SyncOptions & (CoordinatedWrite | DryRunWrite | ReplayWrite)): Promise<PullRequestResult> {
  const intent: PlatformPullRequestIntent = { action: 'sync', metadata: options.metadata === true, closingIssue: options.closingIssue === true };
  return journalPullRequestOperation(taskRef, options, intent, `bound-pr:${taskRef}`, {
    metadata: options.metadata === true, closingIssue: options.closingIssue === true
  }, () => syncPlatformPullRequestImpl(taskRef, options));
}

function readProjectPrFlow(repoRoot: string): 'required' | 'disabled' | undefined {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(repoRoot, '.agents', '.airc.json'), 'utf8')) as { prFlow?: unknown };
    return config.prFlow === 'required' || config.prFlow === 'disabled' ? config.prFlow : undefined;
  } catch {
    return undefined;
  }
}

function applySkippedPullRequestFact(
  resolved: Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>,
  options: SkipFactOptions
): PullRequestResult {
  let content: string;
  let frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>;
  try {
    content = fs.readFileSync(resolved.taskMdPath, 'utf8');
    frontmatter = parseTypedTaskFrontmatter(content);
  } catch (error) {
    return result('failed', resolved.taskId, null, null, {
      error: { code: 'TASK_DOCUMENT_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
    });
  }
  let issueIdentity: ResourceIdentity | null;
  try { issueIdentity = taskIssueIdentity(frontmatter); }
  catch (error) { return result('failed', resolved.taskId, null, null, { error: { ...taskIssueIdentityError(error), retryable: false } }); }
  const issueNumber = resourceIdentityNumber(issueIdentity);
  const existing = readPrDeliveryFact(frontmatter, options.runtimeVersion);
  if (existing.status === 'invalid') return result('failed', resolved.taskId, issueNumber, null, {
    error: { code: existing.error.code, message: existing.error.message, retryable: false }
  });
  if (existing.status === 'missing') return result('failed', resolved.taskId, issueNumber, null, {
    error: { code: 'PR_DELIVERY_FACT_MISSING', message: 'Task has no pr_delivery_fact; repair the task metadata or create a new task', retryable: false }
  });
  if (existing.fact.state === 'skipped') return result('no-op', resolved.taskId, issueNumber, null, {
    operations: [{ name: 'task:skip-pr', status: 'no-op', reasonCode: null }],
    error: null
  });
  if (existing.fact.state === 'bound') {
    const boundNumber = resourceIdentityNumber(existing.fact.identity.resource);
    return result('failed', resolved.taskId, issueNumber, boundNumber, {
      error: { code: 'PR_DELIVERY_FACT_CONFLICT', message: `Task is already bound to PR ${boundNumber === null ? 'identity' : `#${boundNumber}`}`, retryable: false }
    });
  }
  if (readProjectPrFlow(resolved.repoRoot) === 'required') return result('failed', resolved.taskId, issueNumber, null, {
    error: { code: 'PR_SKIP_FORBIDDEN', message: 'Cannot skip PR delivery when prFlow is required', retryable: false }
  });

  const metadata = captureTaskWriteMetadata();
  const fact = buildSkippedFact(factTimestamp(metadata.timestamp));
  const write = writeTask({
    taskRef: resolved.taskId,
    expectedState: 'active',
    dryRun: options.dryRun,
    mutations: [
      { kind: 'frontmatter', set: { ...factFrontmatterMutation(fact).set, assigned_to: options.agent } },
      ...activityMutation(content, `- ${metadata.timestamp} — **Skip PR** by ${options.agent} — PR delivery explicitly skipped`)
    ]
  }, { repoRoot: resolved.repoRoot, metadataProvider: () => metadata });
  if (write.status === 'failed') return result('failed', resolved.taskId, issueNumber, null, {
    error: { code: write.error.code, message: write.error.message, retryable: false }
  });
  const status = options.dryRun ? 'planned' : write.status === 'no-op' ? 'no-op' : 'applied';
  return result(status, resolved.taskId, issueNumber, null, {
    changed: !options.dryRun && write.changed,
    operations: [{ name: 'task:skip-pr', status, reasonCode: null }],
    error: null
  });
}

async function skipPlatformPullRequestFactWithProjection(taskRef: string, options: SkipFactOptions): Promise<PullRequestResult> {
  const resolved = resolveTaskRef(taskRef, options.cwd ? { repoRoot: options.cwd } : {});
  if (!resolved.ok) return result('failed', resolved.taskId, null, null, {
    error: { code: resolved.code, message: resolved.message, retryable: false }
  });
  if (resolved.state !== 'active') return result('failed', resolved.taskId, null, null, {
    error: { code: 'TASK_STATE_INVALID', message: 'platform-pr skip requires an active task', retryable: false }
  });
  try {
    return await applySkippedPullRequestFact(resolved, options);
  } catch (error) {
    return result('failed', resolved.taskId, null, null, {
      error: { code: 'PR_SKIP_FAILED', message: error instanceof Error ? error.message : String(error), retryable: false }
    });
  }
}

function withActivityWarnings<T extends PullRequestResult>(taskRef: string, cwd: string | undefined, output: T): T {
  if (output.status === 'failed' || output.status === 'blocked') return output;
  const resolved = resolveTaskRef(taskRef, cwd ? { repoRoot: cwd } : {});
  if (!resolved.ok) return output;
  let logWarnings: ReturnType<typeof activityWarnings>;
  try { logWarnings = activityWarnings(fs.readFileSync(resolved.taskMdPath, 'utf8')); }
  catch { return output; }
  if (!logWarnings.length) return output;
  const warnings: OperationWarning[] = logWarnings.map((item) => ({ ...item, retryable: true, step: 'pr', target: resolved.taskId, severity: 'IMPORTANT' }));
  return { ...output, warnings: mergeOperationWarnings(output.warnings, warnings) };
}
async function bindPlatformPullRequest(taskRef: string, options: BindOptions & (CoordinatedWrite | DryRunWrite | ReplayWrite)): Promise<PullRequestResult> {
  return withActivityWarnings(taskRef, options.cwd, await bindPlatformPullRequestWithProjection(taskRef, options));
}
async function createPlatformPullRequest(taskRef: string, options: CreateOptions & (CoordinatedWrite | DryRunWrite)): Promise<PullRequestResult> {
  return withActivityWarnings(taskRef, options.cwd, await createPlatformPullRequestWithProjection(taskRef, options));
}
async function resolveExternalPullRequestWithWarnings(taskRef: string, options: ResolveExternalOptions): Promise<ExternalPullRequestResult> {
  return withActivityWarnings(taskRef, options.cwd, await resolveExternalPullRequest(taskRef, options));
}
async function skipPlatformPullRequestFact(taskRef: string, options: SkipFactOptions): Promise<PullRequestResult> {
  return withActivityWarnings(taskRef, options.cwd, await skipPlatformPullRequestFactWithProjection(taskRef, options));
}

export { syncWatchPullRequestInLabels, bindPlatformPullRequest, createPlatformPullRequest, inspectPlatformPullRequest, inspectPlatformPullRequestByNumber, recoverCreatedPullRequest, resolveExternalPullRequestWithWarnings as resolveExternalPullRequest, skipPlatformPullRequestFact, selectExternalPullRequest, syncPlatformPullRequest, syncPlatformPullRequestInLabels };
export type { BindOptions, CreateOptions, ExternalPullRequestResult, ExternalPullRequestSelection, PullRequestPrimaryResult, PullRequestResult, PullRequestSnapshot, ResolveExternalOptions, SkipFactOptions, SyncOptions };
export { warningResultForPrimary };
