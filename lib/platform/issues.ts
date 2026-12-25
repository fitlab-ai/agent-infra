import { execNoInput } from '../exec-no-input.ts';
import type { PlatformIssueSnapshot as IssueSnapshot } from './snapshots.ts';
import type { IssueFieldSchema } from './issue-metadata.ts';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { buildDefaultBody } from '../task/commands/issue-body.ts';
import { extractTitle, parseTaskFrontmatter } from '../task/frontmatter.ts';
import { requirementFieldLabels, renderTemplateBody } from '../task/issue-form.ts';
import { resolveTaskRef } from '../task/resolve-ref.ts';
import { extractSection, findSectionHeading } from '../task/sections.ts';
import { writeTask } from '../task/write.ts';
import { resolvePlatformProviderContext } from './context.ts';
import type { PlatformClient } from './context.ts';
import {
  DEFAULT_REQUIREMENT_SECTION_ANCHORS,
  chooseMilestone,
  desiredIssueType,
  normalizeOption,
  planIssueMetadata
} from './issue-metadata.ts';
import type { IssueDesiredState, PlannedOperation, Requirement, RequirementSectionAnchor } from './issue-metadata.ts';
import { platformResult } from './types.ts';
import type { PlatformResult } from './types.ts';
import {
  labelDelta,
  inLabelMappingDigest,
  planInLabelUpdate,
  validateInLabelMapping,
} from './in-label-sync.ts';
import {
  providerError,
  providerOperationContext,
  providerStatus,
  providerResourceIdentity,
  providerResourceToken,
  unsupportedProviderOperation
} from './provider-bridge.ts';
import { resourceIdentityEquals, resourceIdentityNumber, resourceIdentityString, serializeResourceIdentity } from './resource-identity.ts';
import { taskIssueIdentity, taskIssueIdentityError } from './task-identities.ts';
import type { CoordinatePlatformWrite, CoordinatedWrite, DryRunWrite, ReplayWrite } from './operation-coordination-types.ts';
import type { ResourceIdentity } from './resource-identity.ts';
import type { IssueSnapshot as ProviderIssueSnapshot, RepositoryMetadataSnapshot } from './provider-contract.ts';
type IssueResult = Omit<PlatformResult, 'operations'> & {
  operations: PlannedOperation[];
  task: { id: string | null; issueNumber: number | null };
  issue: IssueSnapshot | null;
};
type SharedOptions = { cwd?: string; client?: PlatformClient; runtimeVersion?: string; coordinate?: CoordinatePlatformWrite };
type CreateOptions = SharedOptions & { agent: string; dryRun?: boolean };
type BindOptions = SharedOptions & { issue: string | number; agent: string; dryRun?: boolean };
type SyncOptions = SharedOptions & {
  agent: string;
  status?: string;
  assignees?: 'current' | 'none';
  milestone?: 'initial' | 'specific' | 'none';
  requirements?: boolean;
  issueType?: boolean;
  fields?: boolean;
  inLabels?: 'from-diff' | 'none';
  base?: string;
  state?: 'open' | 'closed';
  closeReason?: 'completed' | 'not_planned';
  dryRun?: boolean;
  dependency?: 'deferred' | 'required';
  skipQueue?: boolean;
};

function result(
  status: PlatformResult['status'],
  taskId: string | null,
  issueNumber: number | null,
  overrides: Partial<IssueResult> = {}
): IssueResult {
  return {
    ...platformResult(status),
    task: { id: taskId, issueNumber },
    issue: null,
    ...overrides
  };
}

async function resolvedContext(taskRef: string, options: SharedOptions) {
  const resolved = resolveTaskRef(taskRef, options.cwd ? { repoRoot: options.cwd } : {});
  if (!resolved.ok) return { ok: false as const, output: result('failed', resolved.taskId, null, {
    error: { code: resolved.code, message: resolved.message, retryable: false }
  }) };
  const content = fs.readFileSync(resolved.taskMdPath, 'utf8');
  const frontmatter = parseTaskFrontmatter(content);
  let issueIdentity: ResourceIdentity | null;
  try { issueIdentity = taskIssueIdentity(frontmatter); }
  catch (error) {
    return { ok: false as const, output: result('failed', resolved.taskId, null, { error: { ...taskIssueIdentityError(error), retryable: false } }) };
  }
  const issueNumber = resourceIdentityNumber(issueIdentity);
  const loaded = await resolvePlatformProviderContext({ cwd: resolved.repoRoot, client: options.client });
  const context = loaded.ok ? loaded.value.context : loaded.context;
  const usable = (context.status === 'no-op' || context.status === 'degraded') && context.platform.repository;
  if (!usable || !loaded.ok) return { ok: false as const, output: result(context.status, resolved.taskId, issueNumber, {
    platform: context.platform, capabilities: context.capabilities, operations: context.operations, error: context.error
  }) };
  return { ok: true as const, resolved, content, frontmatter, issueIdentity, issueNumber, client: options.client, context, provider: loaded.value.provider, providerType: loaded.value.providerType, loadedContext: loaded.value };
}

type ResolvedPlatformContext = Extract<Awaited<ReturnType<typeof resolvedContext>>, { ok: true }>;

function normalizeProviderIssue(remote: ProviderIssueSnapshot, repository: string, fallbackNumber: number | null): IssueSnapshot {
  const identity = remote.identity || (remote.number ? { kind: 'number' as const, value: remote.number } : { kind: 'id' as const, value: remote.id });
  const snapshot: IssueSnapshot = {
    repository,
    number: remote.number ?? resourceIdentityNumber(identity) ?? fallbackNumber ?? 0,
    identity,
    databaseId: null,
    nodeId: remote.id,
    url: remote.displayUrl || '',
    state: remote.state,
    title: remote.title,
    body: remote.body,
    labels: [...remote.labels].sort(),
    assignees: [...remote.assignees].sort(),
    milestone: remote.milestone,
    issueType: remote.issueType?.name || null,
    fields: { ...remote.fields }
  };
  Object.defineProperty(snapshot, 'identity', { value: identity, enumerable: false, configurable: true });
  if (remote.issueType) Object.defineProperty(snapshot, 'issueTypeSnapshot', { value: remote.issueType, enumerable: false, configurable: true });
  return snapshot;
}

function planProviderMetadata(
  remote: ProviderIssueSnapshot,
  metadata: RepositoryMetadataSnapshot,
  frontmatter: Record<string, string>,
  options: Pick<SyncOptions, 'issueType' | 'fields'>,
  capabilities: PlatformResult['capabilities']
): PlannedOperation[] {
  if (!options.issueType && !options.fields) return [];
  if (!capabilities.push) return [
    ...(options.issueType ? [{ name: 'issue-type', status: 'skipped' as const, reasonCode: 'PUSH_REQUIRED' }] : []),
    ...(options.fields ? [{ name: 'fields', status: 'skipped' as const, reasonCode: 'PUSH_REQUIRED' }] : [])
  ];
  const target = metadata.issueTypes.find((candidate) => candidate.name === desiredIssueType(frontmatter.type || ''));
  if (!target) return [
    ...(options.issueType ? [{ name: 'issue-type', status: 'skipped' as const, reasonCode: 'ISSUE_TYPES_UNSUPPORTED' }] : []),
    ...(options.fields ? [{ name: 'fields', status: 'skipped' as const, reasonCode: 'ISSUE_TYPES_UNSUPPORTED' }] : [])
  ];
  const operations: PlannedOperation[] = [];
  if (options.issueType) {
    operations.push(remote.issueType && resourceIdentityEquals(remote.issueType.identity, target.identity)
      ? { name: 'issue-type', status: 'no-op', reasonCode: null }
      : { name: 'issue-type', status: 'planned', reasonCode: null, value: target.name });
  }
  if (options.fields) {
    const fields = target.fields.map((field) => ({
      id: resourceIdentityString(field.identity) || '',
      name: field.name,
      kind: field.kind,
      options: field.options.map((option) => ({ id: resourceIdentityString(option.identity) || '', name: option.name }))
    }));
    const desired = desiredFieldValues(frontmatter, fields);
    const values = Object.fromEntries(desired.map((field) => [field.name, field.value]));
    const changed = Object.entries(values).some(([name, value]) => remote.fields[name] !== value);
    operations.push(changed
      ? { name: 'fields', status: 'planned', reasonCode: null, value: values }
      : { name: 'fields', status: 'no-op', reasonCode: null });
  }
  return operations;
}

function providerIssueError(base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true }, error: { code: string; message: string; retryable: boolean }, issueIdentity: ResourceIdentity | null): IssueResult {
  const issueNumber = resourceIdentityNumber(issueIdentity);
  return result(error.code.startsWith('IN_LABEL_SYNC') ? 'blocked' : providerStatus(error), base.resolved.taskId, issueNumber, {
    changed: error.code === 'IN_LABEL_SYNC_PARTIAL',
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: issueNumber, ...(issueIdentity ? { identity: issueIdentity } : {}) },
    error: providerError(error, 'PLATFORM_PROVIDER_OPERATION_FAILED')
  });
}

async function inspectExternalIssue(
  base: Awaited<ReturnType<typeof resolvedContext>> & { ok: true },
  issueIdentity: ResourceIdentity
): Promise<IssueResult> {
  const operation = base.provider.issues?.inspect
    ? await base.provider.issues.inspect({ context: providerOperationContext(base.loadedContext), target: issueIdentity })
    : unsupportedProviderOperation(base.provider, 'issues.inspect');
  if (!operation.ok) return providerIssueError(base, operation.error, issueIdentity);
  const issue = normalizeProviderIssue(operation.value, base.context.platform.repository!, resourceIdentityNumber(issueIdentity));
  return result('no-op', base.resolved.taskId, resourceIdentityNumber(issueIdentity), {
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: resourceIdentityNumber(issueIdentity), identity: issueIdentity },
    issue,
    error: null
  });
}

function bindCreatedPlatformIssue(
  base: ResolvedPlatformContext,
  createdIdentity: ResourceIdentity,
  inspected: ProviderIssueSnapshot
): IssueResult {
  const issueIdentity = inspected.identity || createdIdentity;
  const issueNumber = resourceIdentityNumber(issueIdentity);
  const written = writeTask({
    taskRef: base.resolved.taskId, expectedState: 'active', mutations: [{ kind: 'frontmatter', set: { platform_issue_identity: serializeResourceIdentity(issueIdentity) } }]
  }, { repoRoot: base.resolved.repoRoot });
  if (written.status === 'failed') return result('failed', base.resolved.taskId, null, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: issueNumber, identity: issueIdentity },
    error: { code: 'ISSUE_CREATED_BIND_FAILED', message: written.error.message, retryable: true }
  });
  return result('applied', base.resolved.taskId, issueNumber, {
    changed: true,
    platform: base.context.platform,
    capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: issueNumber, identity: issueIdentity },
    operations: [{ name: 'issue:create', status: 'applied', reasonCode: null }, { name: 'task:bind', status: 'applied', reasonCode: null }],
    issue: normalizeProviderIssue(inspected, base.context.platform.repository!, issueNumber),
    error: null
  });
}

async function inspectPlatformIssue(taskRef: string, options: SharedOptions = {}): Promise<IssueResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (!base.issueIdentity) return result('no-op', base.resolved.taskId, null, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    error: { code: 'ISSUE_NOT_LINKED', message: 'Task has no valid platform issue identity', retryable: false }
  });
  return inspectExternalIssue(base, base.issueIdentity);
}

function taskTitle(content: string): string {
  return extractTitle(content).replace(/^(?:任务：|Task:\s*)/i, '');
}

function configuredScope(repoRoot: string, content: string): string | null {
  try {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, '.agents', '.airc.json'), 'utf8'));
    const labels = config && typeof config === 'object' && 'labels' in config ? config.labels : undefined;
    const mapping = labels && typeof labels === 'object' && 'in' in labels ? labels.in : undefined;
    const names = typeof mapping === 'string' || (mapping !== null && typeof mapping === 'object') ? Object.keys(mapping) : [];
    const candidates = names.filter((name) =>
      new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(content)
    );
    return candidates.length === 1 ? candidates[0]! : null;
  } catch {
    return null;
  }
}

function conventionalTitle(content: string, taskType: string, repoRoot: string): string {
  const type = ({ feature: 'feat', bug: 'fix', bugfix: 'fix', refactor: 'refactor', refactoring: 'refactor', docs: 'docs', documentation: 'docs' } as Record<string, string>)[taskType] || 'chore';
  const scope = configuredScope(repoRoot, content);
  return `${type}${scope ? `(${scope})` : ''}: ${taskTitle(content)}`;
}

function selectedIssueForm(repoRoot: string, taskType: string): string | null {
  const formDir = path.join(repoRoot, '.github', 'ISSUE_TEMPLATE');
  try {
    const files = fs.readdirSync(formDir).filter((file) => file.endsWith('.yml') && file !== 'config.yml').sort();
    const tokens = taskType === 'bugfix' ? ['bug'] : taskType === 'feature' ? ['feature'] : [taskType];
    const selected = files.find((file) => tokens.some((token) => file.toLowerCase().includes(token)))
      || files.find((file) => file.toLowerCase().includes('other'))
      || files[0];
    return selected ? path.join(formDir, selected) : null;
  } catch {
    return null;
  }
}

function requirementSectionAnchors(repoRoot: string, taskType: string): RequirementSectionAnchor[] {
  const anchors = [...DEFAULT_REQUIREMENT_SECTION_ANCHORS];
  const selected = selectedIssueForm(repoRoot, taskType);
  if (!selected) return anchors;
  try {
    for (const heading of requirementFieldLabels(fs.readFileSync(selected, 'utf8'))) {
      if (!anchors.some((anchor) => anchor.level === 3 && anchor.heading === heading)) {
        anchors.push({ level: 3, heading });
      }
    }
  } catch {
    // Invalid forms use the same default-body fallback as Issue creation.
  }
  return anchors;
}

function deterministicIssueBody(repoRoot: string, content: string, taskType: string): string {
  const selected = selectedIssueForm(repoRoot, taskType);
  if (selected) {
    try {
      return renderTemplateBody(fs.readFileSync(selected, 'utf8'), {
        title: taskTitle(content),
        description: extractSection(content, ['描述', 'Description']),
        requirements: extractSection(content, ['需求', 'Requirements']),
        taskInput: extractSection(content, ['任务输入', 'Task Input']),
        taskInputHeading: findSectionHeading(content, ['任务输入', 'Task Input'])
      });
    } catch {
      // Invalid or unavailable forms fall back to the deterministic default body.
    }
  }
  return buildDefaultBody(content);
}

type CreateIssuePayload = {
  title: string;
  body: string;
  assignees: string[];
  labels?: string[];
  milestone?: string;
};

async function createIssuePayload(base: ResolvedPlatformContext): Promise<CreateIssuePayload | IssueResult> {
  let repositoryLabels: string[] = [];
  let milestones: string[] = [];
  if (base.context.capabilities.triage) {
    const metadata = base.provider.issues?.describeRepository
      ? await base.provider.issues.describeRepository({ context: providerOperationContext(base.loadedContext) })
      : unsupportedProviderOperation(base.provider, 'issues.describeRepository');
    if (!metadata.ok) return providerIssueError(base, metadata.error, null);
    repositoryLabels = metadata.value.labels.map((label) => label.name);
    milestones = metadata.value.milestones.map((milestone) => milestone.title);
  }
  const typeLabel = ({
    bug: 'type: bug', bugfix: 'type: bug', feature: 'type: feature', enhancement: 'type: enhancement',
    refactor: 'type: enhancement', refactoring: 'type: enhancement', documentation: 'type: documentation',
    docs: 'type: documentation', 'dependency-upgrade': 'type: dependency-upgrade', task: 'type: task', chore: 'type: task'
  } as Record<string, string>)[base.frontmatter.type || ''];
  const explicitMilestone = base.frontmatter.milestone && milestones.some((item) => item === base.frontmatter.milestone)
    ? base.frontmatter.milestone
    : chooseMilestone('initial', milestones);
  return {
    title: conventionalTitle(base.content, base.frontmatter.type || 'task', base.resolved.repoRoot),
    body: deterministicIssueBody(base.resolved.repoRoot, base.content, base.frontmatter.type || 'task'),
    assignees: base.context.platform.currentUser ? [base.context.platform.currentUser] : [],
    ...(typeLabel && repositoryLabels.includes(typeLabel) ? { labels: [typeLabel] } : {}),
    ...(explicitMilestone ? { milestone: explicitMilestone } : {})
  };
}

async function executePlatformIssueCreate(base: ResolvedPlatformContext, payload: CreateIssuePayload, options: CreateOptions): Promise<IssueResult> {
  const execute = async (): Promise<IssueResult> => {
    const created = base.provider.issues?.create
      ? await base.provider.issues.create({
        context: providerOperationContext(base.loadedContext),
        desired: {
          title: payload.title,
          body: payload.body,
          labels: payload.labels || [],
          assignees: payload.assignees,
          milestone: typeof payload.milestone === 'string' ? payload.milestone : null,
          fields: {}
        },
        mutation: { idempotencyKey: `issue:create:${base.resolved.taskId}` }
      })
      : unsupportedProviderOperation(base.provider, 'issues.create');
    if (!created.ok) return providerIssueError(base, created.error, null);
    let createdIdentity: ResourceIdentity;
    try {
      createdIdentity = providerResourceIdentity(base.provider, 'issue', created.value.remoteId);
    } catch (error) {
      return result('failed', base.resolved.taskId, null, {
        platform: base.context.platform, capabilities: base.context.capabilities,
        error: { code: 'ISSUE_CREATE_RESPONSE_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false }
      });
    }
    const inspected = base.provider.issues?.inspect
      ? await base.provider.issues.inspect({
        context: providerOperationContext(base.loadedContext),
        target: createdIdentity
      })
      : unsupportedProviderOperation(base.provider, 'issues.inspect');
    if (!inspected.ok) return providerIssueError(base, inspected.error, createdIdentity);
    return bindCreatedPlatformIssue(base, createdIdentity, inspected.value);
  };
  const issueCreate = { title: payload.title, bodyDigest: createHash('sha256').update(payload.body).digest('hex') };
  const operation = {
    kind: 'issue-create' as const,
    target: `task:${base.resolved.taskId}`,
    expectedDigest: createHash('sha256').update(JSON.stringify({
      taskId: base.resolved.taskId,
      title: payload.title,
      body: createHash('sha256').update(payload.body).digest('hex'),
      labels: payload.labels || [], assignees: payload.assignees,
      milestone: typeof payload.milestone === 'string' ? payload.milestone : null
    })).digest('hex')
  };
  if (typeof options.coordinate !== 'function') return result('failed', base.resolved.taskId, null, {
    error: { code: 'PLATFORM_COORDINATOR_REQUIRED', message: 'Platform write coordinator is required', retryable: false }
  });
  return options.coordinate({
    operation: { taskRef: base.resolved.taskId, cwd: base.resolved.repoRoot, ...operation, issueCreate, dependency: 'required' },
    agent: options.agent,
    execute,
    block: (error) => result('blocked', base.resolved.taskId, null, { platform: base.context.platform, capabilities: base.context.capabilities, error }),
    persistenceFailure: (error) => result('failed', base.resolved.taskId, null, { error })
  });
}

async function createPlatformIssue(taskRef: string, options: CreateOptions & (CoordinatedWrite | DryRunWrite)): Promise<IssueResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (base.issueIdentity) return inspectPlatformIssue(taskRef, options);
  const payload = await createIssuePayload(base);
  if ('status' in payload) return payload;
  if (options.dryRun) return result('planned', base.resolved.taskId, null, {
    platform: base.context.platform, capabilities: base.context.capabilities,
    operations: [{ name: 'issue:create', status: 'planned', reasonCode: null }], error: null
  });
  return executePlatformIssueCreate(base, payload, options);
}

async function bindPlatformIssue(taskRef: string, options: BindOptions): Promise<IssueResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  let identity: ResourceIdentity;
  try { identity = providerResourceToken(base.provider, 'issue', String(options.issue)); }
  catch (error) { return result('failed', base.resolved.taskId, base.issueNumber, { error: { code: 'PLATFORM_IDENTITY_TOKEN_INVALID', message: error instanceof Error ? error.message : String(error), retryable: false } }); }
  if (base.issueIdentity && !resourceIdentityEquals(base.issueIdentity, identity)) return result('failed', base.resolved.taskId, base.issueNumber, {
    error: { code: 'ISSUE_BIND_CONFLICT', message: 'Task is already bound to a different Issue identity', retryable: false }
  });
  const fetched = base.provider.issues?.inspect
    ? await base.provider.issues.inspect({ context: providerOperationContext(base.loadedContext), target: identity })
    : unsupportedProviderOperation(base.provider, 'issues.inspect');
  if (!fetched.ok) return providerIssueError(base, fetched.error, identity);
  const issue = normalizeProviderIssue(fetched.value, base.context.platform.repository!, resourceIdentityNumber(identity));
  if (base.issueIdentity && resourceIdentityEquals(base.issueIdentity, identity)) return result('no-op', base.resolved.taskId, resourceIdentityNumber(identity), { issue, error: null });
  const written = writeTask({ taskRef: base.resolved.taskId, expectedState: 'active', dryRun: options.dryRun, mutations: [{ kind: 'frontmatter', set: { platform_issue_identity: serializeResourceIdentity(identity) } }] }, { repoRoot: base.resolved.repoRoot });
  if (written.status === 'failed') return result('failed', base.resolved.taskId, null, { issue, error: { code: written.error.code, message: written.error.message, retryable: false } });
  return result(options.dryRun ? 'planned' : 'applied', base.resolved.taskId, options.dryRun ? null : resourceIdentityNumber(identity), {
    changed: !options.dryRun, issue, resource: { kind: 'issue', number: resourceIdentityNumber(identity), identity }, operations: [{ name: 'task:bind', status: options.dryRun ? 'planned' : 'applied', reasonCode: null }], error: null
  });
}

function requirementsFromTask(content: string): Requirement[] {
  const section = extractSection(content, ['需求', 'Requirements']);
  return [...section.matchAll(/^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/gm)].map((match) => ({
    checked: match[1]!.toLowerCase() === 'x', text: match[2]!
  }));
}

function milestoneBasis(repoRoot: string, current: string | null): string | null {
  if (!current || !/^\d+\.\d+\.x$/.test(current)) return current;
  try {
    const refs = execNoInput('git', ['branch', '-r'], { cwd: repoRoot, encoding: 'utf8' });
    const releaseRefs = refs.split('\n').map((line) => line.trim()).filter((line) => /^origin\/\d+\.\d+\.x$/.test(line));
    if (releaseRefs.length === 0) return current;
    const currentRef = `origin/${current}`;
    if (releaseRefs.includes(currentRef)) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', currentRef, 'HEAD'], { cwd: repoRoot, stdio: 'ignore' });
        return current;
      } catch {
        // Continue with the main-branch ancestry check.
      }
    }
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { cwd: repoRoot, stdio: 'ignore' });
      return null;
    } catch {
      return current;
    }
  } catch {
    return current;
  }
}

function applyRestOperations(snapshot: IssueSnapshot, operations: PlannedOperation[]) {
  const payload: Record<string, unknown> = {};
  let labels = [...snapshot.labels];
  let labelsChanged = false;
  for (const operation of operations) {
    if (operation.status !== 'planned') continue;
    if (operation.name === 'assignees') payload.assignees = operation.value;
    if (operation.name === 'requirements') payload.body = operation.value;
    if (operation.name === 'state') payload.state = operation.value;
    if (operation.name === 'milestone') payload.milestone = operation.value;
    if (operation.name === 'labels:status') {
      labels = applyLabelDeltaToSnapshot(labels, operation.value as string[], 'status:');
      labelsChanged = true;
    }
    if (operation.name === 'labels:in') {
      labels = applyLabelDeltaToSnapshot(labels, operation.value as string[], 'in:');
      labelsChanged = true;
    }
    if (operation.name === 'issue-type') payload.issueType = operation.value;
    if (operation.name === 'fields') payload.fields = operation.value;
  }
  if (labelsChanged) payload.labels = labels;
  return payload;
}

function applyLabelDeltaToSnapshot(current: string[], target: readonly string[], prefix: string): string[] {
  const delta = labelDelta(current, target, prefix);
  const targetLabels = [...new Set(target.filter((label) => label.startsWith(prefix)))];
  return [...new Set([
    ...current.filter((label) => !delta.remove.includes(label)),
    ...targetLabels
  ])].sort();
}

type DesiredFieldValue = {
  fieldId: string;
  name: string;
  kind: IssueFieldSchema['kind'];
  value: string | number;
  input: Record<string, string | number | boolean>;
};

function desiredFieldValues(frontmatter: Record<string, string>, fields: IssueFieldSchema[]): DesiredFieldValue[] {
  const mapping: Array<[string, string]> = [
    ['priority', 'Priority'], ['effort', 'Effort'], ['start_date', 'Start date'], ['target_date', 'Target date']
  ];
  const desired: DesiredFieldValue[] = [];
  for (const [key, name] of mapping) {
    const raw = frontmatter[key];
    const field = fields.find((candidate) => candidate.name === name);
    if (!raw || !field) continue;
    if (field.kind === 'single-select') {
      const option = field.options.find((candidate) => candidate.name === normalizeOption(raw));
      if (option) desired.push({ fieldId: field.id, name, kind: field.kind, value: option.name, input: { fieldId: field.id, singleSelectOptionId: option.id } });
      continue;
    }
    if (field.kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) continue;
    if (field.kind === 'number' && !Number.isFinite(Number(raw))) continue;
    const value = field.kind === 'number' ? Number(raw) : raw;
    const keyName = field.kind === 'date' ? 'dateValue' : field.kind === 'number' ? 'numberValue' : 'textValue';
    desired.push({ fieldId: field.id, name, kind: field.kind, value, input: { fieldId: field.id, [keyName]: value } });
  }
  return desired;
}

function planInLabelsFromDiff(
  base: ResolvedPlatformContext,
  options: SyncOptions,
  snapshot: IssueSnapshot,
  repositoryLabels: string[]
): PlannedOperation {
  const taskBase = typeof base.frontmatter.delivery_base_ref === 'string' ? base.frontmatter.delivery_base_ref.trim() : '';
  if (!taskBase) return { name: 'labels:in', status: 'failed', reasonCode: 'IN_LABEL_SYNC_BASE_MISSING' };
  if (options.base && options.base !== taskBase) return { name: 'labels:in', status: 'failed', reasonCode: 'IN_LABEL_SYNC_BASE_MISMATCH' };
  try {
    const changed = execNoInput('git', ['diff', `${taskBase}...HEAD`, '--name-only'], {
      cwd: base.resolved.repoRoot, encoding: 'utf8'
    }).trim().split(/\r?\n/).filter(Boolean);
    const config = JSON.parse(fs.readFileSync(`${base.resolved.repoRoot}/.agents/.airc.json`, 'utf8')) as {
      labels?: { in?: Record<string, unknown> };
    };
    const mapping = validateInLabelMapping(config.labels?.in);
    if (!mapping.ok) return { name: 'labels:in', status: 'failed', reasonCode: mapping.error.code };
    const planned = planInLabelUpdate({ changedFiles: changed, currentLabels: snapshot.labels, mapping: mapping.value, repositoryLabels: new Set(repositoryLabels) });
    if (planned.error) return { name: 'labels:in', status: 'failed', reasonCode: planned.error.code };
    return planned.changed
      ? { name: 'labels:in', status: 'planned', reasonCode: null, value: planned.labels }
      : { name: 'labels:in', status: 'no-op', reasonCode: null };
  } catch {
    return { name: 'labels:in', status: 'failed', reasonCode: 'IN_LABEL_SYNC_EVIDENCE_UNAVAILABLE' };
  }
}

function appendInLabelOperation(
  plan: ReturnType<typeof planIssueMetadata>,
  base: ResolvedPlatformContext,
  options: SyncOptions,
  snapshot: IssueSnapshot,
  repositoryLabels: string[]
): void {
  if (options.inLabels === 'none') {
    const labels = snapshot.labels.filter((label) => !label.startsWith('in:')).sort();
    plan.operations.splice(plan.operations.findIndex((operation) => operation.name === 'assignees') >= 0 ? 1 : plan.operations.length, 0,
      base.context.capabilities.triage
        ? labels.join('\0') === snapshot.labels.join('\0')
          ? { name: 'labels:in', status: 'no-op', reasonCode: null }
          : { name: 'labels:in', status: 'planned', reasonCode: null, value: labels }
        : { name: 'labels:in', status: 'skipped', reasonCode: 'TRIAGE_REQUIRED' });
  }
  if (options.inLabels === 'from-diff') plan.operations.push(planInLabelsFromDiff(base, options, snapshot, repositoryLabels));
}

function appendProviderMetadataOperations(
  plan: ReturnType<typeof planIssueMetadata>,
  base: ResolvedPlatformContext,
  options: SyncOptions,
  inspected: ProviderIssueSnapshot,
  providerMetadata: RepositoryMetadataSnapshot | null
): void {
  if (!options.issueType && !options.fields) return;
  plan.operations.push(...(!base.context.capabilities.push
    ? [
      ...(options.issueType ? [{ name: 'issue-type', status: 'skipped' as const, reasonCode: 'PUSH_REQUIRED' }] : []),
      ...(options.fields ? [{ name: 'fields', status: 'skipped' as const, reasonCode: 'PUSH_REQUIRED' }] : [])
    ]
    : providerMetadata
      ? planProviderMetadata(inspected, providerMetadata, base.frontmatter, options, base.context.capabilities)
      : [{ name: 'issue-type', status: 'skipped' as const, reasonCode: 'ISSUE_TYPES_UNSUPPORTED' }]));
}

function buildIssueSyncOperations(
  base: ResolvedPlatformContext,
  options: SyncOptions,
  snapshot: IssueSnapshot,
  inspected: ProviderIssueSnapshot,
  providerMetadata: RepositoryMetadataSnapshot | null,
  repositoryLabels: string[],
  milestones: string[]
): PlannedOperation[] {
  const desired: IssueDesiredState = {
    status: options.status, assignees: options.assignees, milestone: options.milestone,
    requirements: options.requirements ? requirementsFromTask(base.content) : undefined, state: options.state
  };
  const plan = planIssueMetadata({
    snapshot: options.milestone === 'specific' ? { ...snapshot, milestone: milestoneBasis(base.resolved.repoRoot, snapshot.milestone) } : snapshot,
    desired, repositoryLabels: new Set(repositoryLabels), milestones,
    currentUser: base.context.platform.currentUser,
    requirementAnchors: requirementSectionAnchors(base.resolved.repoRoot, base.frontmatter.type || 'task'),
    capabilities: base.context.capabilities
  });
  appendInLabelOperation(plan, base, options, snapshot, repositoryLabels);
  appendProviderMetadataOperations(plan, base, options, inspected, providerMetadata);
  return plan.operations;
}

async function loadSyncRepositoryMetadata(
  base: ResolvedPlatformContext,
  options: SyncOptions
): Promise<{ metadata: RepositoryMetadataSnapshot | null; labels: string[]; milestones: string[] } | IssueResult> {
  const shouldLoad = base.context.capabilities.triage && (options.status !== undefined || options.inLabels !== undefined || options.milestone !== undefined
    || (base.context.capabilities.push && (options.issueType || options.fields)));
  if (!shouldLoad) return { metadata: null, labels: [], milestones: [] };
  const loaded = base.provider.issues?.describeRepository
    ? await base.provider.issues.describeRepository({ context: providerOperationContext(base.loadedContext) })
    : unsupportedProviderOperation(base.provider, 'issues.describeRepository');
  if (!loaded.ok) return providerIssueError(base, loaded.error, base.issueIdentity);
  return {
    metadata: loaded.value,
    labels: loaded.value.labels.map((label) => label.name),
    milestones: loaded.value.milestones.map((milestone) => milestone.title)
  };
}

async function settleIssueSyncPlan(
  base: ResolvedPlatformContext,
  repository: string,
  snapshot: IssueSnapshot,
  operations: PlannedOperation[],
  planned: PlannedOperation[],
  changed: boolean
): Promise<IssueResult> {
  const labelOperations = planned.filter((operation) => operation.name === 'labels:status' || operation.name === 'labels:in');
  if (labelOperations.length === 0) return result('applied', base.resolved.taskId, base.issueNumber, {
    changed, platform: base.context.platform, capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: base.issueNumber, identity: base.issueIdentity! }, issue: snapshot,
    operations: operations.map((operation) => operation.status === 'planned' ? { ...operation, status: 'applied' } : operation), error: null
  });
  return rereadIssueLabels(base, repository, snapshot, operations, labelOperations, changed);
}

async function rereadIssueLabels(
  base: ResolvedPlatformContext,
  repository: string,
  snapshot: IssueSnapshot,
  operations: PlannedOperation[],
  labelOperations: PlannedOperation[],
  changed: boolean
): Promise<IssueResult> {
  const reread = base.provider.issues?.inspect
    ? await base.provider.issues.inspect({ context: providerOperationContext(base.loadedContext), target: base.issueIdentity! })
    : unsupportedProviderOperation(base.provider, 'issues.inspect');
  if (!reread.ok) return result('blocked', base.resolved.taskId, base.issueNumber, {
    changed, issue: snapshot, operations,
    error: { ...reread.error, code: 'IN_LABEL_SYNC_PARTIAL', message: `In-label synchronization is partial or unknown: ${reread.error.message}` }
  });
  const finalIssue = normalizeProviderIssue(reread.value, repository, resourceIdentityNumber(base.issueIdentity));
  let expectedLabels = [...snapshot.labels];
  for (const operation of labelOperations) {
    expectedLabels = applyLabelDeltaToSnapshot(expectedLabels, operation.value as string[], operation.name === 'labels:status' ? 'status:' : 'in:');
  }
  const expected = expectedLabels.filter((label) => label.startsWith('status:') || label.startsWith('in:')).sort();
  const actual = finalIssue.labels.filter((label) => label.startsWith('status:') || label.startsWith('in:')).sort();
  if (expected.join('\0') !== actual.join('\0')) return result('blocked', base.resolved.taskId, base.issueNumber, {
    changed, issue: finalIssue, operations,
    error: { code: 'IN_LABEL_SYNC_PARTIAL', message: 'Issue labels did not converge after update', retryable: true }
  });
  return result('applied', base.resolved.taskId, base.issueNumber, {
    changed, platform: base.context.platform, capabilities: base.context.capabilities,
    resource: { kind: 'issue', number: base.issueNumber, identity: base.issueIdentity! }, issue: finalIssue,
    operations: operations.map((operation) => operation.status === 'planned' ? { ...operation, status: 'applied' } : operation), error: null
  });
}

async function executeIssueSyncPlan(
  base: ResolvedPlatformContext,
  options: SyncOptions,
  repository: string,
  snapshot: IssueSnapshot,
  operations: PlannedOperation[]
): Promise<IssueResult> {
  const failure = operations.find((operation) => operation.status === 'failed');
  if (failure) return result('failed', base.resolved.taskId, base.issueNumber, { issue: snapshot, operations, error: { code: failure.reasonCode || 'ISSUE_SYNC_FAILED', message: `Operation ${failure.name} failed`, retryable: false } });
  const planned = operations.filter((operation) => operation.status === 'planned');
  if (options.dryRun || planned.length === 0) return result(planned.length && options.dryRun ? 'planned' : 'no-op', base.resolved.taskId, base.issueNumber, {
    platform: base.context.platform, capabilities: base.context.capabilities, issue: snapshot, operations, error: null
  });
  const payload = applyRestOperations(snapshot, planned) as Partial<{
    title: string; body: string; labels: string[]; assignees: string[];
    milestone: string | null; state: 'open' | 'closed'; fields: Record<string, string | number | null>;
  }>;
  const updated = base.provider.issues?.update
    ? await base.provider.issues.update({ context: providerOperationContext(base.loadedContext), target: base.issueIdentity!, currentLabels: snapshot.labels, patch: payload, mutation: { idempotencyKey: `issue:update:${base.resolved.taskId}` } })
    : unsupportedProviderOperation(base.provider, 'issues.update');
  if (!updated.ok) return providerIssueError(base, updated.error, base.issueIdentity);
  return settleIssueSyncPlan(base, repository, snapshot, operations, planned, updated.value.changed);
}

async function syncPlatformIssueImpl(taskRef: string, options: SyncOptions): Promise<IssueResult> {
  const base = await resolvedContext(taskRef, options);
  if (!base.ok) return base.output;
  if (!base.issueIdentity) return result('failed', base.resolved.taskId, null, { error: { code: 'ISSUE_NOT_LINKED', message: 'Task has no valid platform issue identity', retryable: false } });
  const repository = base.context.platform.repository!;
  const inspected = base.provider.issues?.inspect
    ? await base.provider.issues.inspect({ context: providerOperationContext(base.loadedContext), target: base.issueIdentity })
    : unsupportedProviderOperation(base.provider, 'issues.inspect');
  if (!inspected.ok) return providerIssueError(base, inspected.error, base.issueIdentity);
  const snapshot = normalizeProviderIssue(inspected.value, repository, resourceIdentityNumber(base.issueIdentity));
  const metadata = await loadSyncRepositoryMetadata(base, options);
  if ('status' in metadata) return metadata;
  const operations = buildIssueSyncOperations(base, options, snapshot, inspected.value, metadata.metadata, metadata.labels, metadata.milestones);
  return executeIssueSyncPlan(base, options, repository, snapshot, operations);
}

type SyncTaskEvidence = {
  taskContent: string;
  frontmatter: Record<string, string>;
  identity: ResourceIdentity;
  fromDiffFiles?: string[];
  mappingDigest?: string;
};

function syncHasDesiredState(options: SyncOptions): boolean {
  return [options.requirements, options.issueType, options.fields, options.status !== undefined,
    options.assignees !== undefined, options.milestone !== undefined,
    options.inLabels !== undefined, options.state !== undefined].some(Boolean);
}

function deriveSyncTaskEvidence(
  resolved: Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>,
  options: SyncOptions
): SyncTaskEvidence | null | IssueResult {
  let taskContent: string;
  let frontmatter: Record<string, string>;
  try {
    taskContent = fs.readFileSync(resolved.taskMdPath, 'utf8');
    frontmatter = parseTaskFrontmatter(taskContent);
  } catch {
    return null;
  }
  const identity = taskIssueIdentity(frontmatter);
  if (!identity || !syncHasDesiredState(options)) return null;
  let fromDiffFiles: string[] | undefined;
  let mappingDigest: string | undefined;
  if (options.inLabels === 'from-diff') {
    const taskBase = typeof frontmatter.delivery_base_ref === 'string' ? frontmatter.delivery_base_ref.trim() : '';
    if (taskBase && (!options.base || options.base === taskBase)) {
      try {
        fromDiffFiles = execNoInput('git', ['diff', `${taskBase}...HEAD`, '--name-only'], {
          cwd: resolved.repoRoot, encoding: 'utf8'
        }).trim().split(/\r?\n/).filter(Boolean).sort();
        const config = JSON.parse(fs.readFileSync(path.join(resolved.repoRoot, '.agents', '.airc.json'), 'utf8')) as { labels?: { in?: unknown } };
        const mapping = inLabelMappingDigest(config.labels?.in);
        if (!mapping.ok) return result('failed', resolved.taskId, resourceIdentityNumber(identity), {
          error: { code: mapping.error.code, message: mapping.error.message, retryable: false }
        });
        mappingDigest = mapping.digest;
      } catch {
        return result('failed', resolved.taskId, resourceIdentityNumber(identity), {
          error: { code: 'IN_LABEL_SYNC_EVIDENCE_UNAVAILABLE', message: 'Unable to derive the current changed-file set for Issue metadata recovery', retryable: false }
        });
      }
    }
  }
  return { taskContent, frontmatter, identity, ...(fromDiffFiles ? { fromDiffFiles } : {}), ...(mappingDigest ? { mappingDigest } : {}) };
}

function syncIssueMetadata(options: SyncOptions, evidence: SyncTaskEvidence) {
  const issueMetadata = {
    requirements: options.requirements === true,
    issueType: options.issueType === true,
    fields: options.fields === true,
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.assignees !== undefined ? { assignees: options.assignees } : {}),
    ...(options.milestone !== undefined ? { milestone: options.milestone } : {}),
    ...(options.inLabels ? { inLabels: options.inLabels } : {}),
    ...(options.base ? { base: options.base } : {}),
    ...(evidence.fromDiffFiles ? { fromDiffFiles: evidence.fromDiffFiles } : {}),
    ...(evidence.mappingDigest ? { inLabelMappingDigest: evidence.mappingDigest } : {}),
    ...(options.state ? { state: options.state } : {}),
    ...(options.closeReason ? { closeReason: options.closeReason } : {})
  };
  return issueMetadata;
}

async function coordinateIssueSync(
  resolved: Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>,
  taskContent: string,
  issueMetadata: ReturnType<typeof syncIssueMetadata>,
  identity: ResourceIdentity,
  taskRef: string,
  options: SyncOptions
): Promise<IssueResult> {
  const operation = {
    kind: 'issue-metadata' as const,
    target: JSON.stringify(identity),
    expectedDigest: createHash('sha256').update(JSON.stringify({
      ...issueMetadata,
      task: resolved.taskId,
      taskContent: createHash('sha256').update(taskContent).digest('hex')
    })).digest('hex')
  };
  const dependency = options.dependency ?? (options.state === 'closed' && options.closeReason === 'not_planned' ? 'required' : 'deferred');
  const execute = () => syncPlatformIssueImpl(taskRef, options);
  if (options.skipQueue) return execute();
  if (typeof options.coordinate !== 'function') return result('failed', resolved.taskId, resourceIdentityNumber(identity), {
    error: { code: 'PLATFORM_COORDINATOR_REQUIRED', message: 'Platform write coordinator is required', retryable: false }
  });
  return options.coordinate({
    operation: { taskRef: resolved.taskId, cwd: resolved.repoRoot, ...operation, issueMetadata, dependency },
    agent: options.agent,
    execute,
    block: (error) => result('blocked', resolved.taskId, resourceIdentityNumber(identity), { error }),
    persistenceFailure: (error) => result('failed', resolved.taskId, resourceIdentityNumber(identity), { error })
  });
}

async function syncPlatformIssue(taskRef: string, options: SyncOptions & (CoordinatedWrite | DryRunWrite | ReplayWrite)): Promise<IssueResult> {
  const resolved = resolveTaskRef(taskRef, options.cwd ? { repoRoot: options.cwd } : {});
  if (!resolved.ok || options.dryRun) return syncPlatformIssueImpl(taskRef, options);
  const evidence = deriveSyncTaskEvidence(resolved, options);
  if (!evidence) return syncPlatformIssueImpl(taskRef, options);
  if ('status' in evidence) return evidence;
  const metadata = syncIssueMetadata(options, evidence);
  return coordinateIssueSync(resolved, evidence.taskContent, metadata, evidence.identity, taskRef, options);
}

export { bindPlatformIssue, createPlatformIssue, inspectPlatformIssue, requirementSectionAnchors, syncPlatformIssue };
export type { BindOptions, CreateOptions, IssueResult, SyncOptions };
