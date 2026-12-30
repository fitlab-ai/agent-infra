import { execNoInput } from '../exec-no-input.ts';
import fs from 'node:fs';
import path from 'node:path';


import { resolveBranchWorktree } from '../git/branch-worktree.ts';

import { appendActivityEntry, inspectActivityLog } from './activity-log.ts';
import { lifecycleExecutions, codeReviewTerminals, serializeLifecycleExecution } from './lifecycle-execution.ts';
import type { CodeReviewTerminal, LifecycleExecution } from './lifecycle-execution.ts';
import {
  buildArtifactLinkSection,
  inspectArtifactDirectory,
  resolveArtifactContext,
  validateCompletedArtifact
} from './artifact-lifecycle.ts';
import { artifactName, parseArtifactName } from './artifact-name.ts';
import type { ArtifactContextResult, ArtifactErrorCode, ArtifactFamily, ArtifactIdentity } from './artifact-lifecycle.ts';
import { ArtifactReceiptError, parseArtifactReceipts, sha256File, upsertArtifactReceipts } from './artifact-receipts.ts';
import type { ArtifactReceipt } from './artifact-receipts.ts';
import { parseTypedTaskFrontmatter } from './frontmatter.ts';
import {
  consumeImplementationInput,
  IMPLEMENTATION_INPUT_ALIASES,
  parseImplementationInputs,
  renderImplementationInputs
} from './implementation-inputs.ts';
import { LEDGER_SECTION_MISSING_CODE, LEDGER_SECTION_MISSING_MESSAGE, parseLedgerDocument, summarizeLedgerStage, validateLedgerRows } from './ledger.ts';
import type { ReviewStage } from './ledger.ts';
import { parseReviewSummary, resolveCanonicalVerdict } from './review-artifacts.ts';
import { extractReviewBaseline, extractReviewedHead, extractReviewedSnapshotTree } from './review-fingerprint.ts';
import { resolveTaskRef } from './resolve-ref.ts';
import { findSectionHeading } from './sections.ts';
import { captureTaskWriteMetadata, writeTask } from './write.ts';
import type { TaskOperationSummary, TaskWriteErrorCode, TaskWriteOptions } from './write.ts';
import { validateLocalArtifact } from './local-artifact-finalization.ts';
import { buildLifecycleFacts, canStart, effectiveReworkTarget } from './capabilities.ts';
import type { ExplicitTrigger, LifecycleAction, TriggerInitiator, TriggerReason } from './capabilities.ts';
import { consumeReworkIntents, parseReworkIntentDocument, reworkIntentMutation, supersedeReworkIntents } from './rework-intent.ts';
import type { ReworkTarget } from './rework-intent.ts';
import { parseTaskQualification } from './qualification-audit.ts';
import { getArtifactSchema } from './artifact-schema.ts';
import { canonicalSemanticDigest, inspectArtifactContract } from './artifact-operations.ts';
import { inspectReviewIdentity } from './review-identity.ts';
import { hasArtifactCompletionRecord, hasValidArtifactCompletion, parseCompletionFacts, type CompletionFact } from './completion-facts.ts';
import { readManualValidationCompletion } from './manual-validation-completion.ts';
import { parseLifecyclePathDecision } from './lifecycle-path.ts';

const eventCatalog = [
  'analyze.started', 'analyze.awaiting-input', 'analyze.completed',
  'review-analysis.started', 'review-analysis.completed',
  'plan.started', 'plan.completed',
  'review-plan.started', 'review-plan.completed',
  'code.started', 'code.completed',
  'review-code.started', 'review-code.completed', 'review-code.superseded',
  'manual-validation.started', 'manual-validation.completed',
  'validation-run.started', 'validation-run.completed'
] as const;
type TaskEventName = (typeof eventCatalog)[number];
type Verdict = 'approved' | 'changes-requested' | 'rejected';
type TaskEventErrorCode =
  | 'EVENT_UNKNOWN' | 'EVENT_PAYLOAD_INVALID' | 'EVENT_TRANSITION_INVALID'
  | 'EVENT_TRIGGER_REQUIRED'
  | 'EVENT_LOG_MISSING' | 'EVENT_START_MISSING' | 'EVENT_ALREADY_COMPLETED'
  | 'EVENT_LOG_CONFLICT' | 'EVENT_ARTIFACT_CONFLICT' | 'EVENT_FINDING_COUNT_MISMATCH'
  | 'EVENT_VERDICT_INVALID'
  | 'MANUAL_VALIDATION_RECEIPT_MISSING' | 'MANUAL_VALIDATION_RECEIPT_INVALID'
  | 'MANUAL_VALIDATION_RECEIPT_IDENTITY_MISMATCH'
  | 'MANUAL_VALIDATION_TRANSACTION_MISSING' | 'MANUAL_VALIDATION_TRANSACTION_INVALID'
  | 'MANUAL_VALIDATION_TRANSACTION_IDENTITY_MISMATCH' | 'MANUAL_VALIDATION_TRANSACTION_PHASE_INVALID'
  | ArtifactErrorCode | TaskWriteErrorCode;
type TaskEventRequest = {
  taskRef: string; event: string; agent: string; dryRun?: boolean;
  initiator?: TriggerInitiator; requestId?: string; reasonCode?: TriggerReason;
  sourceFinding?: string; sourceArtifact?: string; sourceSha256?: string;
  round?: number; question?: number; artifact?: string; fixFor?: string; implementationInput?: string;
  artifactSha256?: string; semanticDigest?: string; reviewedHead?: string;
  verdict?: Verdict; blockers?: number; major?: number; minor?: number;
  manualValidation?: number; filesModified?: number; testsPassed?: number;
  summaryResult?: string;
  transactionId?: string; receiptDigest?: string; prHeadSha?: string;
};
type TaskEventError = { code: TaskEventErrorCode; message: string };
type TaskEventOptions = TaskWriteOptions;
type TaskEventResult = {
  status: 'planned' | 'applied' | 'no-op' | 'failed'; changed: boolean;
  event: string; requestRef: string; taskId: string | null; taskMdPath: string | null;
  fromStep: string | null; toStep: string | null; action: string | null;
  phase: 'started' | 'waiting' | 'completed' | 'terminated' | null; round: number | null;
  artifact: string | null; fixFor: string | null; implementationInput: string | null;
  artifactContext: ArtifactContextResult | null;
  timestamp: string | null; agentInfraVersion: string | null;
  operations: readonly TaskOperationSummary[]; error: TaskEventError | null;
  warnings?: readonly { code: string; message: string }[];
};

function branchWorktree(repoRoot: string, branch: string): string | null {
  if (!branch) return repoRoot;
  return resolveBranchWorktree(repoRoot, branch);
}

function approvedCleanReviewedCommit(reviewContent: string, verdict: Verdict | undefined, repoRoot: string, branch: string): string | null {
  if (verdict !== 'approved') return null;
  const reviewedHead = extractReviewedHead(reviewContent) || extractReviewBaseline(reviewContent);
  const reviewedTree = extractReviewedSnapshotTree(reviewContent);
  if (!/^[a-f0-9]{40}$/.test(reviewedHead) || !/^[a-f0-9]{40}$/.test(reviewedTree)) return null;
  const worktree = branchWorktree(repoRoot, branch);
  if (!worktree) return null;
  try {
    const currentHead = execNoInput('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (currentHead !== reviewedHead) return null;
    const currentTree = execNoInput('git', ['-C', worktree, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    if (currentTree !== reviewedTree) return null;
    execNoInput('git', ['-C', worktree, 'diff-index', '--quiet', 'HEAD', '--']);
    return reviewedHead;
  } catch {
    return null;
  }
}

const BASE_FIELDS = new Set(['taskRef', 'event', 'agent', 'dryRun', 'initiator', 'requestId', 'reasonCode', 'sourceFinding', 'sourceArtifact', 'sourceSha256']);
const SCHEMAS: Record<TaskEventName, { required?: string[]; optional?: string[] }> = {
  'analyze.started': { optional: ['round'] },
  'analyze.awaiting-input': { required: ['question'] },
  'analyze.completed': { required: ['artifact', 'artifactSha256', 'semanticDigest'], optional: ['round'] },
  'review-analysis.started': { optional: ['round'] },
  'review-analysis.completed': { required: ['artifact', 'verdict', 'blockers', 'major', 'minor', 'manualValidation'], optional: ['round'] },
  'plan.started': { optional: ['round'] },
  'plan.completed': { required: ['artifact', 'artifactSha256', 'semanticDigest'], optional: ['round'] },
  'review-plan.started': { optional: ['round'] },
  'review-plan.completed': { required: ['artifact', 'verdict', 'blockers', 'major', 'minor', 'manualValidation'], optional: ['round'] },
  'code.started': { optional: ['round', 'fixFor', 'implementationInput'] },
  'code.completed': { required: ['artifact', 'artifactSha256', 'semanticDigest'], optional: ['round', 'fixFor', 'implementationInput', 'filesModified', 'testsPassed', 'blockers', 'major', 'minor', 'manualValidation'] },
  'review-code.started': { optional: ['round'] },
  'review-code.completed': { required: ['artifact', 'verdict', 'blockers', 'major', 'minor', 'manualValidation'], optional: ['round'] },
  'review-code.superseded': { required: ['artifact', 'artifactSha256', 'reviewedHead'] },
  'manual-validation.started': { optional: ['round', 'transactionId'] },
  'manual-validation.completed': { required: ['artifact', 'summaryResult', 'transactionId', 'receiptDigest', 'prHeadSha'], optional: ['round'] },
  'validation-run.started': { optional: ['round'] },
  'validation-run.completed': { required: ['artifact'], optional: ['round'] }
};

function validateEventSchema(request: TaskEventRequest): TaskEventError | null {
  const schema = SCHEMAS[request.event as TaskEventName];
  const required = schema.required ?? [];
  const allowed = new Set([...BASE_FIELDS, ...required, ...(schema.optional ?? [])]);
  for (const [key, value] of Object.entries(request)) {
    if (value !== undefined && !allowed.has(key)) return { code: 'EVENT_PAYLOAD_INVALID', message: `${request.event} does not accept '${key}'` };
  }
  for (const key of required) if (request[key as keyof TaskEventRequest] === undefined) return { code: 'EVENT_PAYLOAD_INVALID', message: `${request.event} requires '${key}'` };
  return null;
}

function validateEventCounts(request: TaskEventRequest): TaskEventError | null {
  for (const key of ['round', 'question', 'blockers', 'major', 'minor', 'manualValidation', 'filesModified', 'testsPassed'] as const) {
    const value = request[key];
    if (value !== undefined && (!Number.isInteger(value) || value < (key === 'round' || key === 'question' ? 1 : 0))) return { code: 'EVENT_PAYLOAD_INVALID', message: `'${key}' must be a ${key === 'round' || key === 'question' ? 'positive' : 'non-negative'} integer` };
  }
  return null;
}

function validateEventCommonFields(request: TaskEventRequest): TaskEventError | null {
  if (request.verdict && !['approved', 'changes-requested', 'rejected'].includes(request.verdict)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'verdict is invalid' };
  if (request.initiator && !['human', 'model'].includes(request.initiator)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'initiator is invalid' };
  if (request.requestId !== undefined && (!request.requestId.trim() || /[\r\n]/.test(request.requestId))) return { code: 'EVENT_PAYLOAD_INVALID', message: 'requestId must be a non-empty single line' };
  if (request.reasonCode && !['user-request', 'new-requirement', 'upstream-fact-doubt', 'review-finding', 'manual-review-supplement', 'retry', 'validation-rerun'].includes(request.reasonCode)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'reasonCode is invalid' };
  return null;
}

function validateEventSources(request: TaskEventRequest): TaskEventError | null {
  for (const [name, value] of [['sourceFinding', request.sourceFinding], ['sourceArtifact', request.sourceArtifact], ['sourceSha256', request.sourceSha256]] as const) {
    if (value !== undefined && (!value.trim() || /[\r\n]/.test(value))) return { code: 'EVENT_PAYLOAD_INVALID', message: `${name} must be a non-empty single line` };
  }
  if (request.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(request.sourceSha256)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'sourceSha256 must be a sha256 digest' };
  return null;
}

function validateCodeCompletionPayload(request: TaskEventRequest): TaskEventError | null {
  if (request.event === 'code.completed') {
    const fix = request.fixFor !== undefined || ['blockers', 'major', 'minor', 'manualValidation'].some((key) => request[key as keyof TaskEventRequest] !== undefined);
    const modeRequired = fix ? ['fixFor', 'blockers', 'major', 'minor', 'manualValidation'] : ['filesModified', 'testsPassed'];
    const forbidden = fix ? ['filesModified', 'testsPassed'] : ['fixFor', 'blockers', 'major', 'minor', 'manualValidation'];
    if (modeRequired.some((key) => request[key as keyof TaskEventRequest] === undefined) || forbidden.some((key) => request[key as keyof TaskEventRequest] !== undefined)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'code.completed requires either initial or fix completion payload' };
  }
  return null;
}

function validateSupersededReviewFields(request: TaskEventRequest): TaskEventError | null {
  if (request.event === 'review-code.superseded' && (request.sourceFinding !== undefined || request.sourceArtifact !== undefined || request.sourceSha256 !== undefined)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'superseded review does not accept source fields' };
  if (request.event === 'review-code.superseded' && (!request.initiator || !request.requestId || !request.reasonCode || !/^[a-f0-9]{40}$/.test(request.reviewedHead ?? '') || !/^[a-f0-9]{64}$/.test(request.artifactSha256 ?? ''))) return { code: 'EVENT_PAYLOAD_INVALID', message: 'superseded review requires trigger, full reviewed head and artifact SHA-256' };
  return null;
}

function validateCompletionFields(request: TaskEventRequest): TaskEventError | null {
  if (request.fixFor && parseArtifactName(request.fixFor)?.family !== 'review-code') return { code: 'EVENT_PAYLOAD_INVALID', message: 'fixFor must reference a canonical review-code artifact' };
  if (request.implementationInput && !/^II-[1-9]\d*$/.test(request.implementationInput)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'implementationInput must be a canonical II-N id' };
  if (request.artifactSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(request.artifactSha256)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'artifactSha256 must be a 64-character hexadecimal digest' };
  if (request.semanticDigest !== undefined && !/^[0-9a-f]{64}$/i.test(request.semanticDigest)) return { code: 'EVENT_PAYLOAD_INVALID', message: 'semanticDigest must be a 64-character hexadecimal digest' };
  if (request.fixFor && request.implementationInput) return { code: 'EVENT_PAYLOAD_INVALID', message: 'fixFor and implementationInput are mutually exclusive' };
  if (request.summaryResult !== undefined && (!request.summaryResult.trim() || /[\r\n]/.test(request.summaryResult))) return { code: 'EVENT_PAYLOAD_INVALID', message: 'summaryResult must be a non-empty single line' };
  return null;
}

function validateManualEventFields(request: TaskEventRequest): TaskEventError | null {
  if (request.event === 'manual-validation.completed') {
    for (const [name, value, pattern] of [
      ['transactionId', request.transactionId, /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u],
      ['receiptDigest', request.receiptDigest, /^[a-f0-9]{64}$/u],
      ['prHeadSha', request.prHeadSha, /^[a-f0-9]{40}$/u]
    ] as const) if (!value || !pattern.test(value)) return { code: 'EVENT_PAYLOAD_INVALID', message: `manual-validation.completed requires a valid ${name}` };
  }
  if (request.event === 'manual-validation.started' && request.transactionId !== undefined
    && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(request.transactionId)) {
    return { code: 'EVENT_PAYLOAD_INVALID', message: 'manual-validation.started requires a valid transactionId' };
  }
  return null;
}

function validateEventTrigger(request: TaskEventRequest): TaskEventError | null {
  if (request.event !== 'analyze.awaiting-input' && /\.(?:started|completed)$/.test(request.event)) {
    if (!request.initiator || !request.requestId || !request.reasonCode) {
      return { code: 'EVENT_TRIGGER_REQUIRED', message: `${request.event} requires --initiator, --request-id, and --reason-code` };
    }
  }
  return null;
}

function validateTaskEventRequest(request: TaskEventRequest): TaskEventError | null {
  if (!eventCatalog.includes(request.event as TaskEventName)) return { code: 'EVENT_UNKNOWN', message: `unknown task event '${request.event}'` };
  if (!request.taskRef || !request.agent) return { code: 'EVENT_PAYLOAD_INVALID', message: 'taskRef and agent are required' };
  const error0 = validateEventSchema(request);
  if (error0) return error0;
  const error1 = validateEventCounts(request);
  if (error1) return error1;
  const error2 = validateEventCommonFields(request);
  if (error2) return error2;
  const error3 = validateEventSources(request);
  if (error3) return error3;
  const error4 = validateCodeCompletionPayload(request);
  if (error4) return error4;
  const supersededError = validateSupersededReviewFields(request);
  if (supersededError) return supersededError;
  const error5 = validateCompletionFields(request);
  if (error5) return error5;
  const error6 = validateManualEventFields(request);
  if (error6) return error6;
  const error7 = validateEventTrigger(request);
  if (error7) return error7;
  return null;
}

const FAMILY = {
  analyze: { artifact: 'analysis', target: 'requirement-analysis', label: 'Analyze Task' },
  'review-analysis': { artifact: 'review-analysis', target: 'requirement-analysis-review', label: 'Review Analysis' },
  plan: { artifact: 'plan', target: 'technical-design', label: 'Plan Task' },
  'review-plan': { artifact: 'review-plan', target: 'technical-design-review', label: 'Review Plan' },
  code: { artifact: 'code', target: 'code', label: 'Code Task' },
  'review-code': { artifact: 'review-code', target: 'code-review', label: 'Review Code' },
  'manual-validation': { artifact: 'manual-validation', target: null, label: 'Complete Manual Validation' },
  'validation-run': { artifact: 'validation-run', target: null, label: 'Run Manual Validation' }
} as const;
type EventFamily = keyof typeof FAMILY;

const REVIEW_LEDGER_STAGES: Partial<Record<EventFamily, ReviewStage>> = {
  'review-analysis': 'analysis',
  'review-plan': 'plan',
  'review-code': 'code'
};

function validateReviewFindingCounts(
  request: TaskEventRequest,
  content: string,
  family: EventFamily,
  artifactPath: string | null
): TaskEventError | null {
  const stage = REVIEW_LEDGER_STAGES[family];
  if (!stage || !artifactPath) return null;
  const ledger = parseLedgerDocument(content);
  if (!ledger.present) return { code: 'EVENT_FINDING_COUNT_MISMATCH', message: `${LEDGER_SECTION_MISSING_CODE}: ${LEDGER_SECTION_MISSING_MESSAGE}` };
  const rows = ledger.rows;
  const invalid = validateLedgerRows(rows);
  if (invalid) return { code: 'TASK_DOCUMENT_INVALID', message: `${invalid.code}: ${invalid.message}` };
  const expected = summarizeLedgerStage(rows, stage).unresolvedFindingCounts;
  const payload = {
    blocker: request.blockers!,
    major: request.major!,
    minor: request.minor!
  };
  let reportContent: string;
  try {
    reportContent = fs.readFileSync(artifactPath, 'utf8');
  } catch (error) {
    return { code: 'EVENT_FINDING_COUNT_MISMATCH', message: String(error) };
  }
  const parsed = parseReviewSummary(reportContent);
  if (!parsed.ok || !parsed.summary.counts) {
    return {
      code: 'EVENT_FINDING_COUNT_MISMATCH',
      message: parsed.ok ? 'review summary finding counts are not finalized' : parsed.message
    };
  }
  const canonical = resolveCanonicalVerdict(parsed.summary);
  if (!canonical.ok) return { code: 'EVENT_VERDICT_INVALID', message: `${canonical.code}: ${canonical.message}` };
  const report = parsed.summary.counts;
  const reportVerdict = parsed.summary.verdict === 'Approved'
    ? 'approved'
    : parsed.summary.verdict === 'Changes Requested' ? 'changes-requested' : 'rejected';
  const fields = [
    ['blocker', 'blockers'],
    ['major', 'major'],
    ['minor', 'minor']
  ] as const;
  const differences = fields.flatMap(([severity, cliField]) => {
    const values = [
      expected[severity] === payload[severity]
        ? null
        : `${cliField} ledger ${expected[severity]}, payload ${payload[severity]}`,
      expected[severity] === report[severity]
        ? null
        : `${cliField} ledger ${expected[severity]}, report ${report[severity]}`
    ];
    return values.filter((value): value is string => value !== null);
  });
  if (request.verdict !== reportVerdict) {
    differences.push(`verdict report ${reportVerdict}, payload ${request.verdict}`);
  }
  if (differences.length === 0) return null;
  return {
    code: 'EVENT_FINDING_COUNT_MISMATCH',
    message: `review summary, payload, and ${stage} ledger do not match: ${differences.join('; ')}`
  };
}

function eventParts(event: string): { family: EventFamily; phase: 'started' | 'waiting' | 'completed' } {
  const [family, suffix] = event.split('.') as [EventFamily, string];
  return { family, phase: suffix === 'started' ? 'started' : suffix === 'awaiting-input' ? 'waiting' : 'completed' };
}

function completionNote(request: TaskEventRequest, family: EventFamily): string {
  if (family === 'analyze') return `Analysis completed → ${request.artifact}`;
  if (family === 'plan') return `Plan completed, awaiting human review → ${request.artifact}`;
  if (family === 'code' && request.fixFor) return `Fixed ${request.blockers} blockers, ${request.major} major, ${request.minor} minor issues${request.manualValidation ? `, skipped ${request.manualValidation} manual-validation` : ''} → ${request.artifact}`;
  if (family === 'code') return `Code implemented, ${request.filesModified} files modified, ${request.testsPassed} tests passed → ${request.artifact}`;
  if (family === 'validation-run') return `Validation evidence recorded → ${request.artifact}`;
  const verdict = request.verdict === 'approved' ? 'Approved' : request.verdict === 'changes-requested' ? 'Changes Requested' : 'Rejected';
  return `Verdict: ${verdict}, blockers: ${request.blockers}, major: ${request.major}, minor: ${request.minor}, Manual-validation: ${request.manualValidation} → ${request.artifact}`;
}

function identity(request: TaskEventRequest) {
  const { family, phase } = eventParts(request.event);
  if (phase === 'waiting') return { family, phase, action: 'Analyze Task (Brainstorming)', note: `Asked Q${request.question}, awaiting answer`, target: FAMILY.analyze.target } as const;
  const spec = FAMILY[family];
  if (family === 'manual-validation') {
    return {
      family, phase, action: spec.label,
      note: phase === 'started'
        ? `started${request.transactionId ? `; transaction=${request.transactionId}` : ''}`
        : `Manual validation passed → ${request.artifact}; ${request.summaryResult}; transaction=${request.transactionId}; receipt=${request.receiptDigest}; head=${request.prHeadSha}`,
      target: null
    } as const;
  }
  const qualifier = request.fixFor
    ? `, fix for ${request.fixFor}`
    : request.implementationInput ? `, decision ${request.implementationInput}` : '';
  const action = `${spec.label} (Round ${request.round}${qualifier})`;
  return {
    family, phase, action,
    note: phase === 'started' ? 'started' : completionNote(request, family),
    target: phase === 'started' ? null : spec.target
  } as const;
}

function failed(request: TaskEventRequest, error: TaskEventError, extra: Partial<TaskEventResult> = {}): TaskEventResult {
  return {
    status: 'failed', changed: false, event: request.event, requestRef: request.taskRef,
    taskId: null, taskMdPath: null, fromStep: null, toStep: null, action: null,
    phase: null, round: request.round ?? null, artifact: request.artifact ?? null,
    fixFor: request.fixFor ?? null, implementationInput: request.implementationInput ?? null,
    artifactContext: null, timestamp: null,
    agentInfraVersion: null, operations: [], error, ...extra
  };
}

function normalizeStarted(request: TaskEventRequest, repoRoot: string): { request: TaskEventRequest; context: ArtifactContextResult } | { error: TaskEventError; context: ArtifactContextResult } {
  const family = eventParts(request.event).family;
  const context = resolveArtifactContext(request.taskRef, FAMILY[family].artifact, {
    repoRoot,
    reasonCode: request.reasonCode,
    sourceFinding: request.sourceFinding,
    sourceArtifact: request.sourceArtifact,
    sourceSha256: request.sourceSha256
  });
  if (context.status !== 'ready' || !context.next) {
    return { error: { code: context.error?.code ?? 'EVENT_ARTIFACT_CONFLICT', message: context.error?.message ?? context.codeMode?.message ?? 'artifact context is not writable' }, context };
  }
  return normalizeStartedIdentity(request, family, context, context.next);
}

function normalizeStartedIdentity(
  request: TaskEventRequest,
  family: EventFamily,
  context: ArtifactContextResult,
  next: NonNullable<ArtifactContextResult['next']>
): { request: TaskEventRequest; context: ArtifactContextResult } | { error: TaskEventError; context: ArtifactContextResult } {
  const round = next.round;
  if (request.round !== undefined && request.round !== round) return { error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `round ${request.round} conflicts with expected round ${round}` }, context };
  const expectedFix = family === 'code' && context.codeMode?.mode === 'fix' ? context.codeMode.reviewArtifact ?? undefined : undefined;
  const expectedImplementation = family === 'code' && context.codeMode?.mode === 'decision'
    ? context.codeMode.implementationInput ?? undefined : undefined;
  if (request.fixFor !== undefined && request.fixFor !== expectedFix) return { error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `fixFor '${request.fixFor}' conflicts with artifact context` }, context };
  if (request.implementationInput !== expectedImplementation) return { error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `implementationInput '${request.implementationInput ?? ''}' conflicts with artifact context` }, context };
  return { request: { ...request, round, artifact: next.name, fixFor: expectedFix, implementationInput: expectedImplementation }, context };
}

function validateManualValidationCompletion(
  taskDir: string,
  taskId: string,
  request: TaskEventRequest,
  artifactPath: string
): TaskEventError | null {
  const completion = readManualValidationCompletion(taskDir, {
    transactionId: request.transactionId,
    taskId,
    prHeadSha: request.prHeadSha,
    artifact: request.artifact,
    receiptDigest: request.receiptDigest
  });
  if (!completion.ok) return completion.error;
  const { receipt, transaction } = completion.value;
  if (!['receipt-committed', 'final-promotion-in-progress', 'committed'].includes(transaction.phase)) {
    return { code: 'MANUAL_VALIDATION_TRANSACTION_PHASE_INVALID', message: 'manual validation completion requires the receipt-backed transaction phase' };
  }
  if (sha256File(artifactPath) !== receipt.artifactSha256) return { code: 'MANUAL_VALIDATION_RECEIPT_INVALID', message: 'manual-validation artifact digest does not match the receipt' };
  return null;
}

function openStartedIdentity(rows: LifecycleExecution[], family: EventFamily) {
  const matches = rows.filter((item) => item.family === family);
  if (family === 'manual-validation') {
    const row = matches.at(-1);
    return row ? { row, round: row.round!, fixFor: undefined, implementationInput: undefined } : null;
  }
  return matches.length === 1 ? { row: matches[0]!, round: matches[0]!.round!, fixFor: matches[0]!.fixFor, implementationInput: matches[0]!.implementationInput } : matches.length > 1 ? { conflict: true as const } : null;
}

function repairMissingCodeFixQualifier(
  request: TaskEventRequest,
  family: EventFamily,
  open: { row: LifecycleExecution; round: number; fixFor?: string; implementationInput?: string },
  repoRoot: string
) {
  if (family !== 'code' || open.fixFor !== undefined || !request.fixFor || request.implementationInput !== undefined) {
    return {
      error: {
        code: 'EVENT_ARTIFACT_CONFLICT',
        message: `open code start cannot be repaired (family=${family}, openFixFor=${open.fixFor ?? 'none'}, requestedFixFor=${request.fixFor ?? 'none'}, implementationInput=${request.implementationInput ?? 'none'})`
      } as TaskEventError,
      context: null
    };
  }
  const repair = normalizeStarted(request, repoRoot);
  if ('error' in repair) return { error: repair.error, context: repair.context };
  if (repair.request.round !== open.round || repair.request.fixFor !== request.fixFor || repair.request.implementationInput !== undefined) {
    return { error: { code: 'EVENT_ARTIFACT_CONFLICT', message: 'current code artifact context does not match the open round and requested fix input' } as TaskEventError, context: repair.context };
  }
  return repair;
}

function resolveOpenStartedEvent(
  request: TaskEventRequest,
  family: EventFamily,
  open: { row: LifecycleExecution; round: number; fixFor?: string; implementationInput?: string },
  repoRoot: string
) {
  if (open.row.agent !== request.agent) return { status: 'error' as const, error: { code: 'EVENT_LOG_CONFLICT', message: 'open started event has a different agent' } as TaskEventError };
  if (family === 'manual-validation' && request.transactionId !== undefined) {
    const existingTransactionId = open.row.transactionId;
    if (existingTransactionId !== undefined && existingTransactionId !== request.transactionId) {
      return { status: 'error' as const, error: { code: 'EVENT_LOG_CONFLICT', message: 'open manual-validation started event has a different transactionId' } as TaskEventError };
    }
  }
  if (request.round !== undefined && request.round !== open.round) {
    return { status: 'error' as const, error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `round ${request.round} conflicts with open round ${open.round}` } as TaskEventError };
  }
  if (request.fixFor !== undefined && request.fixFor !== open.fixFor) {
    const repair = repairMissingCodeFixQualifier(request, family, open, repoRoot);
    if (!repair) return { status: 'error' as const, error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `fixFor '${request.fixFor}' conflicts with open event` } as TaskEventError };
    if ('error' in repair) return { status: 'error' as const, error: repair.error, context: repair.context };
    return { status: 'repair' as const, repair: repair.request, context: repair.context, superseded: { action: `${FAMILY[family].label} (Round ${open.round})`, family: open.row.family, round: open.row.round } };
  }
  if (request.implementationInput !== open.implementationInput) {
    return { status: 'error' as const, error: { code: 'EVENT_ARTIFACT_CONFLICT', message: `implementationInput '${request.implementationInput ?? ''}' conflicts with open event` } as TaskEventError };
  }
  return {
    status: 'replay' as const,
    replay: {
      ...request,
      round: open.round,
      artifact: artifactName(FAMILY[family].artifact, open.round),
      fixFor: open.fixFor,
      implementationInput: open.implementationInput
    },
    startedAt: open.row.startedAt
  };
}

function hasConflictingOpenStarted(rows: LifecycleExecution[], recovery: { family: string; round?: number } | null): boolean {
  return rows.some((row) => !recovery || row.family !== recovery.family || row.round !== recovery.round);
}

function reviewInputFamily(family: EventFamily): ArtifactFamily {
  return family === 'review-analysis' ? 'analysis' : family === 'review-plan' ? 'plan' : 'code';
}

function lifecycleAction(family: EventFamily): LifecycleAction {
  return family === 'analyze' ? 'analysis' : family;
}

function eventTrigger(request: TaskEventRequest, family: EventFamily): ExplicitTrigger {
  return {
    initiator: request.initiator ?? (request.agent === 'human' ? 'human' : 'model'),
    requestId: request.requestId ?? `${request.taskRef}:${request.event}:${request.round ?? 1}`,
    requestedAction: lifecycleAction(family),
    reasonCode: request.reasonCode ?? (request.fixFor || request.implementationInput ? 'review-finding' : 'user-request'),
    ...(request.sourceFinding ? { sourceFinding: request.sourceFinding } : {}),
    ...(request.sourceArtifact ? { sourceArtifact: request.sourceArtifact } : {}),
    ...(request.sourceSha256 ? { sourceSha256: request.sourceSha256 } : {}),
    ...(request.implementationInput ? { implementationInput: request.implementationInput } : {}),
    explicitRequest: request.requestId !== undefined || request.reasonCode !== undefined || request.initiator !== undefined
  };
}

function reworkIntentMutationForCompletion(
  content: string,
  taskDir: string,
  family: EventFamily,
  artifact: ArtifactIdentity,
  timestamp: string
): { mutation: ReturnType<typeof reworkIntentMutation> | null } | { error: string } {
  const parsed = parseReworkIntentDocument(content);
  if (!parsed.ok) return { error: parsed.message };
  const hash = sha256File(artifact.path);
  let next = parsed.intents;
  if (family === 'analyze' || family === 'plan' || family === 'code') {
    const hashes = Object.fromEntries(['review-analysis', 'review-plan', 'review-code'].flatMap((reviewFamily) => {
      const inventory = inspectArtifactDirectory(taskDir, reviewFamily as ArtifactFamily);
      return inventory.status === 'ready' ? inventory.completed.map((review) => [review.name, sha256File(review.path)]) : [];
    }));
    const action = family === 'analyze' ? 'analysis' : family;
    let target: ReworkTarget = action;
    if (family === 'analyze') {
      const previousAnalysis = inspectArtifactDirectory(taskDir, 'analysis').completed
        .filter((identity) => identity.name !== artifact.name).at(-1);
      const pathState = previousAnalysis
        ? parseLifecyclePathDecision(fs.readFileSync(path.join(taskDir, previousAnalysis.name), 'utf8'))
        : undefined;
      const pending = next.find((intent) => intent.status === 'pending');
      if (pending && effectiveReworkTarget(pending.target, pathState) === action) target = pending.target;
    }
    next = consumeReworkIntents(next, target, hashes, timestamp).intents;
  }
  if (family === 'review-analysis' || family === 'review-plan' || family === 'review-code') {
    next = supersedeReworkIntents(next, artifact.name, hash, timestamp).intents;
  }
  return { mutation: JSON.stringify(next) === JSON.stringify(parsed.intents) ? null : reworkIntentMutation(content, next) };
}

function replayCompletionReceipts(
  request: TaskEventRequest,
  artifact: ArtifactIdentity,
  frontmatter: Record<string, unknown>,
  existingReceipts: readonly ArtifactReceipt[],
  taskDir: string
): { ok: true; receipts: readonly ArtifactReceipt[] } | { ok: false; message: string } {
  const replayFact = currentCompletionFact(request, artifact);
  const recordedFact = parseCompletionFacts(frontmatter.completion_facts).find((fact) => sameCompletionFact(fact, replayFact));
  if (!recordedFact) {
    return { ok: false, message: 'started lifecycle input context is missing and no matching completion fact exists for replay' };
  }
  const expected: unknown = recordedFact.lifecycleInputs;
  if (!Array.isArray(expected)
    || (expected as unknown[]).some((input) => {
      const row = input as { name?: unknown; sha256?: unknown } | null | undefined;
      return !row || typeof row.name !== 'string' || !parseArtifactName(row.name)
        || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256);
    })) {
    return { ok: false, message: 'matching completion fact does not record a valid lifecycle input set for replay' };
  }
  const verified = expected as Array<{ name: string; sha256: string }>;
  const actual = existingReceipts.map((receipt) => ({ name: receipt.input, sha256: receipt.inputSha256 }));
  if (verified.length !== actual.length || verified.some((input) => !actual.some((receipt) => receipt.name === input.name && receipt.sha256 === input.sha256))) {
    return { ok: false, message: 'existing input receipts do not match the complete input receipt set recorded at completion' };
  }
  for (const receipt of existingReceipts) {
    const identity = parseArtifactName(receipt.input);
    if (!identity) return { ok: false, message: `lifecycle input '${receipt.input}' has an invalid artifact identity` };
    const inventory = inspectArtifactDirectory(taskDir, identity.family);
    const current = inventory.status === 'ready' && inventory.latest?.name === receipt.input
      ? inventory.artifacts.find((item) => item.name === receipt.input) : null;
    if (!current || sha256File(current.path) !== receipt.inputSha256) return { ok: false, message: `lifecycle input '${receipt.input}' changed after completion` };
  }
  return { ok: true, receipts: existingReceipts };
}

function validReceiptInput(input: unknown): input is { name: string; sha256: string } {
  const row = input as { name?: unknown; sha256?: unknown } | null | undefined;
  return typeof row?.name === 'string' && typeof row?.sha256 === 'string';
}

function buildInputReceipts(
  inputs: unknown[], taskDir: string, content: string,
  artifact: ArtifactIdentity, completedAt: string, event: string
): { ok: true; receipts: readonly ArtifactReceipt[] } | { ok: false; message: string } {
  const receipts: ArtifactReceipt[] = [];
  for (const input of inputs) {
    if (!validReceiptInput(input)) return { ok: false, message: 'lifecycle input context has an invalid row' };
    const identity = parseArtifactName(input.name);
    if (!identity) return { ok: false, message: `lifecycle input '${input.name}' has an invalid artifact identity` };
    const inventory = inspectArtifactDirectory(taskDir, identity.family);
    const current = inventory.status === 'ready' && inventory.latest?.name === input.name
      ? inventory.artifacts.find((item) => item.name === input.name) : null;
    if (!current) return { ok: false, message: `lifecycle input '${input.name}' is missing, invalidated, or no longer latest` };
    try {
      const actualSha256 = sha256File(current.path);
      if (actualSha256 !== input.sha256) return { ok: false, message: `lifecycle input '${input.name}' changed after stage start` };
      const previous = parseArtifactReceipts(content).rows.find((row) => row.output === artifact.name && row.input === input.name);
      receipts.push({ event: event as ArtifactReceipt['event'], output: artifact.name, input: input.name, inputSha256: actualSha256, completedAt: previous?.completedAt ?? completedAt });
    } catch (error) { return { ok: false, message: `cannot verify lifecycle input '${input.name}': ${error instanceof Error ? error.message : String(error)}` }; }
  }
  return { ok: true, receipts };
}

function buildCompletionReceipt(
  content: string,
  taskDir: string,
  repositoryRoot: string | undefined,
  family: EventFamily,
  artifact: ArtifactIdentity,
  completedAt: string,
  frontmatter: Record<string, unknown>,
  request: TaskEventRequest
): { ok: true; receipts: readonly ArtifactReceipt[] } | { ok: false; message: string } | null {
  if (!['analyze', 'plan', 'code'].includes(family) && !family.startsWith('review-')) return null;
  if (family === 'review-code') {
    const identity = inspectReviewIdentity(taskDir, fs.readFileSync(artifact.path, 'utf8'), repositoryRoot);
    if (identity.status !== 'matched') return { ok: false, message: `review-code identity is ${identity.status}: ${identity.message}` };
  }
  const event = family === 'analyze' ? 'analysis.completed'
    : family === 'plan' ? 'plan.completed'
      : family === 'code' ? 'code.completed'
        : `${family}.completed`;
  const existingReceipts = parseArtifactReceipts(content).rows.filter((row) => row.output === artifact.name);
  let inputs: unknown[];
  try {
    const raw = frontmatter.lifecycle_input_relations;
    if (typeof raw !== 'string') {
      return replayCompletionReceipts(request, artifact, frontmatter, existingReceipts, taskDir);
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('started lifecycle input context is invalid');
    inputs = parsed;
  } catch (error) { return { ok: false, message: `invalid lifecycle input context: ${error instanceof Error ? error.message : String(error)}` }; }
  return buildInputReceipts(inputs, taskDir, content, artifact, completedAt, event);

}

function currentCompletionFact(
  request: TaskEventRequest,
  artifact: ArtifactIdentity,
  lifecycleInputs?: readonly Readonly<{ name: string; sha256: string }>[]
): CompletionFact {
  const content = fs.readFileSync(artifact.path, 'utf8');
  return {
    event: request.event,
    output: artifact.name,
    outputSha256: sha256File(artifact.path),
    semanticDigest: canonicalSemanticDigest(content),
    requestId: request.requestId ?? '',
    result: JSON.stringify({
      filesModified: request.filesModified,
      testsPassed: request.testsPassed,
      blockers: request.blockers,
      major: request.major,
      minor: request.minor,
      manualValidation: request.manualValidation ?? 0,
      verdict: request.verdict,
      fixFor: request.fixFor,
      implementationInput: request.implementationInput
    }),
    ...(lifecycleInputs ? { lifecycleInputs } : {})
  };
}

function sameCompletionFact(left: CompletionFact, right: CompletionFact): boolean {
  return left.event === right.event
    && left.output === right.output
    && left.outputSha256 === right.outputSha256
    && left.semanticDigest === right.semanticDigest
    && left.requestId === right.requestId
    && left.result === right.result;
}

function replaceCompletionFact(facts: readonly CompletionFact[], next: CompletionFact): CompletionFact[] {
  return [...facts.filter((fact) => !(fact.event === next.event && fact.output === next.output)), next];
}

type ResolvedActiveTask = Extract<ReturnType<typeof resolveTaskRef>, { ok: true }>;
type EventPreparation =
  | { result: TaskEventResult }
  | { normalized: TaskEventRequest; artifactContext: ArtifactContextResult | null; supersededOpenStart: { action: string; family: string; round?: number } | null };

function prepareEventIdentity(
  request: TaskEventRequest, resolved: ResolvedActiveTask, rows: LifecycleExecution[],
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, initialParts: ReturnType<typeof eventParts>
): EventPreparation {
  let normalized = request;
  let artifactContext: ArtifactContextResult | null = null;
  let supersededOpenStart: { action: string; family: string; round?: number } | null = null;
  if (initialParts.phase === 'started') {
    const openIdentity = openStartedIdentity(rows, initialParts.family);
    if (openIdentity && 'conflict' in openIdentity) return { result: failed(request, { code: 'EVENT_LOG_CONFLICT', message: 'artifact family has more than one open started event' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
    if (openIdentity) {
      const resolvedStart = resolveOpenStartedEvent(request, initialParts.family, openIdentity, resolved.repoRoot);
      if (resolvedStart.status === 'error') return { result: failed(request, resolvedStart.error, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
      if (resolvedStart.status === 'replay') return { result: successNoOp(resolvedStart.replay, resolved.taskId, resolved.taskMdPath, typeof frontmatter.current_step === 'string' ? frontmatter.current_step : '', identity(resolvedStart.replay), resolvedStart.startedAt, frontmatter, null) };
      normalized = resolvedStart.repair;
      artifactContext = resolvedStart.context;
      supersededOpenStart = resolvedStart.superseded;
    }
    if (hasConflictingOpenStarted(rows, supersededOpenStart)) {
      return { result: failed(request, {
        code: 'EVENT_TRANSITION_INVALID',
        message: 'EXECUTION_BUSY: another lifecycle execution is open'
      }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
    }
    if (!supersededOpenStart) {
      const result = normalizeStarted(request, resolved.repoRoot);
      artifactContext = result.context;
      if ('error' in result) return { result: failed(request, result.error, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, artifactContext }) };
      normalized = result.request;
    }
  } else if (initialParts.phase === 'completed') {
    const identity = request.artifact ? parseArtifactName(request.artifact) : null;
    if (identity?.family === FAMILY[initialParts.family].artifact) normalized = { ...request, round: identity.round };
  }
  return { normalized, artifactContext, supersededOpenStart };
}

function validateLocalCompletion(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, completedArtifact: ArtifactIdentity
): { result: TaskEventResult } | null {
  if (eventIdentity.family === 'analyze' || eventIdentity.family === 'plan' || eventIdentity.family === 'code') {
    const localFamily = eventIdentity.family === 'analyze'
      ? 'analysis'
      : eventIdentity.family === 'plan' ? 'plan' : 'code';
    let artifactContent: string;
    try { artifactContent = fs.readFileSync(completedArtifact.path, 'utf8'); }
    catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot read ${completedArtifact.name}: ${String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    const local = validateLocalArtifact(artifactContent, {
      family: localFamily
    });
    if (!local.ok) {
      return { result: failed(normalized, {
        code: 'EVENT_ARTIFACT_CONFLICT',
        message: `LOCAL_ARTIFACT_INVALID: ${local.diagnostics.map((item) => `${item.code}: ${item.message}`).join('; ')}`
      }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    const actualSha256 = sha256File(completedArtifact.path);
    if (actualSha256 !== normalized.artifactSha256) {
      return { result: failed(normalized, {
        code: 'EVENT_ARTIFACT_CONFLICT',
        message: `artifact SHA-256 does not match finalizer result for ${completedArtifact.name}`
      }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    if (local.semanticDigest !== normalized.semanticDigest) {
      return { result: failed(normalized, {
        code: 'EVENT_ARTIFACT_CONFLICT',
        message: `semantic digest does not match finalizer result for ${completedArtifact.name}`
      }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
  }
  return null;
}

function validateCompletionEvent(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask,
  eventIdentity: ReturnType<typeof identity>, currentStep: string
): { result: TaskEventResult } | { completedArtifact: ArtifactIdentity; reviewContent: string | null } {
  const validated = validateCompletedArtifact(resolved.taskDir, FAMILY[eventIdentity.family].artifact, normalized.artifact!, normalized.round);
  if (!validated.ok) return { result: failed(normalized, validated.error, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
  const completedArtifact = validated.artifact;
  let reviewContent: string | null = null;
  if (eventIdentity.family === 'manual-validation') {
    const validationError = validateManualValidationCompletion(
      resolved.taskDir,
      resolved.taskId,
      normalized,
      completedArtifact.path
    );
    if (validationError) return { result: failed(normalized, validationError, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
  }
  if (eventIdentity.family.startsWith('review-')) {
    try { reviewContent = fs.readFileSync(completedArtifact.path, 'utf8'); }
    catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot read ${completedArtifact.name}: ${error instanceof Error ? error.message : String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    const schema = getArtifactSchema(eventIdentity.family);
    const structure = schema ? inspectArtifactContract(reviewContent, schema) : null;
    if (structure && !structure.ok) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `shared artifact structure invalid: ${structure.diagnostics.map((item) => `${item.code}: ${item.message}`).join('; ')}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
  }
  const localError = validateLocalCompletion(normalized, resolved, eventIdentity, currentStep, completedArtifact);
  if (localError) return localError;
  return { completedArtifact, reviewContent };
}

function hasValidReplay(
  normalized: TaskEventRequest, eventIdentity: ReturnType<typeof identity>,
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, content: string, resolved: ResolvedActiveTask
): boolean {
  const replayFact = eventIdentity.phase === 'completed' && normalized.artifact && normalized.requestId
    ? parseCompletionFacts(frontmatter.completion_facts).find((fact) => fact.event === normalized.event
      && fact.output === normalized.artifact && fact.requestId === normalized.requestId)
    : undefined;
  const validReplayFact = Boolean(replayFact && normalized.artifact
    && hasValidArtifactCompletion(content, resolved.taskDir, normalized.artifact, normalized.event));
  return validReplayFact;
}

function replayStartedAttempt(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>,
  openRows: LifecycleExecution[], artifactContext: ArtifactContextResult | null, manual: boolean
): { result: TaskEventResult } | null {
  const row = openRows.at(-1);
  if (eventIdentity.phase === 'started' && row) {
    if (row.agent !== normalized.agent) return { result: failed(normalized, { code: 'EVENT_LOG_CONFLICT', message: 'open started event has a different agent' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
    if (manual && normalized.transactionId !== undefined) {
      const existingTransactionId = row.transactionId;
      if (existingTransactionId !== undefined && existingTransactionId !== normalized.transactionId) {
        return { result: failed(normalized, { code: 'EVENT_LOG_CONFLICT', message: 'open manual-validation started event has a different transactionId' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
      }
    }
    return { result: successNoOp(normalized, resolved.taskId, resolved.taskMdPath, currentStep, eventIdentity, row.startedAt, frontmatter, artifactContext) };
  }
  return null;
}

function inspectEventAttempt(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, rows: LifecycleExecution[],
  artifactContext: ArtifactContextResult | null
): { result: TaskEventResult } | { eventIdentity: ReturnType<typeof identity>; currentStep: string; openRows: LifecycleExecution[]; hasStartedIdentity: boolean; completedHistoryReplay: boolean } {
  const eventIdentity = identity(normalized);
  const currentStep = typeof frontmatter.current_step === 'string' ? frontmatter.current_step : '';
  const manual = eventIdentity.family === 'manual-validation';
  const openRows = rows.filter((item) => item.family === eventIdentity.family && (manual || (item.round === normalized.round && item.fixFor === normalized.fixFor && item.implementationInput === normalized.implementationInput)));
  const completionRecorded = normalized.artifact !== undefined && parseCompletionFacts(frontmatter.completion_facts)
    .some((fact) => fact.event === normalized.event && fact.output === normalized.artifact);
  const hasStartedIdentity = openRows.length > 0;
  if (!manual && openRows.length > 1) return { result: failed(normalized, { code: 'EVENT_LOG_CONFLICT', message: 'event identity has more than one open attempt' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
  const startedReplay = replayStartedAttempt(normalized, resolved, eventIdentity, currentStep, frontmatter, openRows, artifactContext, manual);
  if (startedReplay) return startedReplay;
  const validReplayFact = hasValidReplay(normalized, eventIdentity, frontmatter, content, resolved);
  const completedByHistory = manual || eventIdentity.family === 'validation-run';
  const completedHistoryReplay = completedByHistory && completionRecorded;
  if (eventIdentity.phase === 'completed' && !hasStartedIdentity && !completedHistoryReplay && !validReplayFact) return { result: failed(normalized, { code: 'EVENT_START_MISSING', message: 'completion requires a started event or an earlier completed attempt' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
  return { eventIdentity, currentStep, openRows, hasStartedIdentity, completedHistoryReplay };
}

function hasMatchingCompletionFact(raw: unknown, currentFact: CompletionFact): boolean {
  return parseCompletionFacts(raw).some((fact) => sameCompletionFact(fact, currentFact));
}

function prepareCompletionRework(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  eventIdentity: ReturnType<typeof identity>, currentStep: string, completedArtifact: ArtifactIdentity,
  metadata: ReturnType<typeof captureTaskWriteMetadata>
): { result: TaskEventResult } | { mutation: ReturnType<typeof reworkIntentMutation> | null } {
try {
  const rework = reworkIntentMutationForCompletion(content, resolved.taskDir, eventIdentity.family, completedArtifact, metadata.timestamp);
  if ('error' in rework) return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: rework.error }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
  return { mutation: rework.mutation };
} catch (error) {
  return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: error instanceof Error ? error.message : String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
}
}

function prepareCompletionFact(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, completedArtifact: ArtifactIdentity | null, metadata: ReturnType<typeof captureTaskWriteMetadata>,
  hasStartedIdentity: boolean, completedHistoryReplay: boolean, artifactContext: ArtifactContextResult | null
): { result: TaskEventResult } | { completionReceipts: readonly ArtifactReceipt[]; currentFact: CompletionFact | null; completionRework: ReturnType<typeof reworkIntentMutation> | null } {
  let completionReceipts: readonly ArtifactReceipt[] = [];
  let currentFact: CompletionFact | null = null;
  let completionRework: ReturnType<typeof reworkIntentMutation> | null = null;
  if (eventIdentity.phase === 'completed' && completedArtifact) {
    const receipt = buildCompletionReceipt(content, resolved.taskDir, resolved.repoRoot, eventIdentity.family, completedArtifact, metadata.timestamp, frontmatter, normalized);
    if (receipt && !receipt.ok) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: receipt.message }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    completionReceipts = receipt?.receipts ?? [];
    try {
      currentFact = currentCompletionFact(normalized, completedArtifact, completionReceipts.map((receipt) => ({
        name: receipt.input,
        sha256: receipt.inputSha256
      })));
    } catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot inspect current completion result: ${error instanceof Error ? error.message : String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
    }
    if (hasMatchingCompletionFact(frontmatter.completion_facts, currentFact)) {
      return { result: successNoOp(
        normalized,
        resolved.taskId,
        resolved.taskMdPath,
        currentStep,
        eventIdentity,
        completionReceipts[0]?.completedAt ?? metadata.timestamp,
        frontmatter,
        artifactContext
      ) };
    }
    if (!hasStartedIdentity && !completedHistoryReplay) {
      return { result: failed(normalized, { code: 'EVENT_START_MISSING', message: 'completion replay does not match the existing completion fact' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    const rework = prepareCompletionRework(normalized, resolved, content, eventIdentity, currentStep, completedArtifact, metadata);
    if ('result' in rework) return rework;
    completionRework = rework.mutation;
  }
  return { completionReceipts, currentFact, completionRework };
}

function validateStartCapability(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  eventIdentity: ReturnType<typeof identity>, currentStep: string,
  supersededOpenStart: { action: string; family: string; round?: number } | null
): { result: TaskEventResult } | null {
  if (eventIdentity.phase === 'started') {
    const trigger = eventTrigger(normalized, eventIdentity.family);
    const facts = buildLifecycleFacts(resolved.taskDir, content, resolved.state, false, resolved.repoRoot);
    if (!facts.ok) return { result: failed(normalized, { code: 'EVENT_TRANSITION_INVALID', message: `${facts.code}: ${facts.message}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    const capability = canStart(lifecycleAction(eventIdentity.family), facts.facts, trigger);
    const safetyFailure = capability.reasonCode === 'TASK_NOT_ACTIVE'
      || capability.reasonCode === 'LIFECYCLE_EXECUTION_OPEN';
    if (!capability.allowed && safetyFailure
      && !(supersededOpenStart && capability.reasonCode === 'LIFECYCLE_EXECUTION_OPEN')) {
      return { result: failed(normalized, { code: 'EVENT_TRANSITION_INVALID', message: `${capability.reasonCode}: ${capability.evidence.join(', ')}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
  }
  return null;
}

function prepareReviewInput(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, step: string, artifactContext: ArtifactContextResult | null, frontmatterSet: Record<string, string>
): { result: TaskEventResult } | null {
  const expectedFamily = reviewInputFamily(eventIdentity.family);
  const input = artifactContext?.inputs.find((candidate) => candidate.family === expectedFamily);
  if (!input && eventIdentity.family !== 'review-code') {
    return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `review.started ${expectedFamily} input context is unavailable` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
  }
  if (input) {
    try {
      frontmatterSet.review_input_artifact = input.name;
      frontmatterSet.review_input_sha256 = sha256File(input.path);
    } catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot hash review.started input: ${error instanceof Error ? error.message : String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
    }
  }
  return null;
}

function prepareCodeInput(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, step: string, artifactContext: ArtifactContextResult | null, frontmatterSet: Record<string, string>
): { result: TaskEventResult } | null {
  const planInput = artifactContext?.inputs.find((input) => input.family === 'plan' || input.family === 'analysis');
  if (!planInput) return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: 'code.started lifecycle input context is unavailable' }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
  try {
    frontmatterSet.code_input_artifact = planInput.name;
    frontmatterSet.code_input_sha256 = sha256File(planInput.path);
  } catch (error) {
    return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot hash code.started plan input: ${error instanceof Error ? error.message : String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
  }
  return null;
}

function prepareSpecificInputFields(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, step: string, artifactContext: ArtifactContextResult | null, frontmatterSet: Record<string, string>,
  frontmatterRemove: string[] | undefined
): { result: TaskEventResult } | { frontmatterRemove: string[] | undefined } {
  if (eventIdentity.phase === 'started' && eventIdentity.family === 'code') {
    const codeInput = prepareCodeInput(normalized, resolved, eventIdentity, currentStep, step, artifactContext, frontmatterSet);
    if (codeInput) return codeInput;
  } else if (eventIdentity.phase === 'completed' && eventIdentity.family === 'code') {
    frontmatterRemove = [...(frontmatterRemove ?? []), 'code_input_artifact', 'code_input_sha256'];
  } else if (eventIdentity.phase === 'started' && eventIdentity.family.startsWith('review-')) {
    const reviewInput = prepareReviewInput(normalized, resolved, eventIdentity, currentStep, step, artifactContext, frontmatterSet);
    if (reviewInput) return reviewInput;
  } else if (eventIdentity.phase === 'completed' && eventIdentity.family.startsWith('review-')) {
    frontmatterRemove = [...(frontmatterRemove ?? []), 'review_input_artifact', 'review_input_sha256'];
  }
  return { frontmatterRemove };
}

function prepareLifecycleInputFields(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, eventIdentity: ReturnType<typeof identity>,
  currentStep: string, step: string, artifactContext: ArtifactContextResult | null, frontmatterSet: Record<string, string>
): { result: TaskEventResult } | { frontmatterRemove: string[] | undefined } {
  let frontmatterRemove: string[] | undefined;
  if (eventIdentity.phase === 'started' && artifactContext && ['analyze', 'plan', 'code', 'review-analysis', 'review-plan', 'review-code'].includes(eventIdentity.family)) {
    try {
      const inputs = artifactContext.inputs.map((input) => ({ name: input.name, sha256: sha256File(input.path) }));
      frontmatterSet.lifecycle_input_relations = JSON.stringify(inputs);
    } catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: `cannot freeze lifecycle inputs: ${error instanceof Error ? error.message : String(error)}` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, artifactContext }) };
    }
  }
  if (eventIdentity.phase === 'completed' && ['analyze', 'plan', 'code', 'review-analysis', 'review-plan', 'review-code'].includes(eventIdentity.family)) {
    frontmatterRemove = ['lifecycle_input_relations'];
  }
  return prepareSpecificInputFields(normalized, resolved, eventIdentity, currentStep, step, artifactContext, frontmatterSet, frontmatterRemove);
}

function prepareActivityBody(
  section: ReturnType<typeof inspectActivityLog>['section'], normalized: TaskEventRequest,
  eventIdentity: ReturnType<typeof identity>, metadata: ReturnType<typeof captureTaskWriteMetadata>,
  supersededOpenStart: { action: string; family: string; round?: number } | null
): string | null {
  const logStep = eventIdentity.phase === 'started' ? `${eventIdentity.action} [started]` : eventIdentity.action;
  let body: string | null = null;
  if (section) {
    const supersededBody = supersededOpenStart
      ? appendActivityEntry(section, {
        time: metadata.timestamp, step: `${supersededOpenStart.action} [aborted]`,
        agent: normalized.agent, note: `superseded by ${eventIdentity.action}`
      }) : section.body;
    body = appendActivityEntry({ ...section, body: supersededBody },
      { time: metadata.timestamp, step: logStep, agent: normalized.agent, note: eventIdentity.note });
  }
  return body;
}

function prepareEventFields(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string, step: string,
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, eventIdentity: ReturnType<typeof identity>, rows: LifecycleExecution[], openRows: LifecycleExecution[],
  metadata: ReturnType<typeof captureTaskWriteMetadata>, completedArtifact: ArtifactIdentity | null, currentFact: CompletionFact | null,
  supersededOpenStart: { action: string; family: string; round?: number } | null
): { result: TaskEventResult } | { frontmatterSet: Record<string, string> } {
  const frontmatterSet: Record<string, string> = { current_step: step, assigned_to: normalized.agent };
  if (eventIdentity.phase === 'started' || eventIdentity.phase === 'completed') {
    const open = rows.filter((item) => !openRows.includes(item) && (!supersededOpenStart || item.family !== supersededOpenStart.family || item.round !== supersededOpenStart.round));
    if (eventIdentity.phase === 'started') open.push({ family: eventIdentity.family, agent: normalized.agent, startedAt: metadata.timestamp, round: normalized.round, fixFor: normalized.fixFor, implementationInput: normalized.implementationInput, transactionId: normalized.transactionId });
    frontmatterSet.lifecycle_execution = serializeLifecycleExecution(open, content);
  }
  if (currentFact) frontmatterSet.completion_facts = JSON.stringify(replaceCompletionFact(parseCompletionFacts(frontmatter.completion_facts), currentFact));
  if (completedArtifact && ['analyze', 'plan', 'code'].includes(eventIdentity.family)) {
    const task = parseTaskQualification(content);
    if (!task.ok) return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: task.message }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
    frontmatterSet.qualification_input_digest = task.qualification.taskInputDigest;
  }
  return { frontmatterSet };
}

function prepareTaskMutations(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  eventIdentity: ReturnType<typeof identity>, currentStep: string, frontmatterSet: Record<string, string>,
  frontmatterRemove: string[] | undefined, completedArtifact: ArtifactIdentity | null,
  completionReceipts: readonly ArtifactReceipt[], completionRework: ReturnType<typeof reworkIntentMutation> | null,
  section: ReturnType<typeof inspectActivityLog>['section'], body: string | null
): { result: TaskEventResult } | { mutations: Parameters<typeof writeTask>[0]['mutations'][number][] } {
  const mutations: Parameters<typeof writeTask>[0]['mutations'][number][] = [
    { kind: 'frontmatter', set: frontmatterSet, remove: frontmatterRemove, ...(frontmatterSet.lifecycle_execution ? { lifecycleExecutionDomain: 'ordinary' as const } : {}) }
  ];
  if (completedArtifact) {
    const link = buildArtifactLinkSection(content, completedArtifact);
    mutations.push({ kind: 'section', aliases: link.aliases, heading: link.heading, body: link.body });
  }
  if (completionReceipts.length > 0) {
    try {
      const receiptSection = upsertArtifactReceipts(content, completionReceipts);
      mutations.push({ kind: 'section', aliases: receiptSection.aliases, heading: receiptSection.heading, body: receiptSection.body });
    } catch (error) {
      const message = error instanceof ArtifactReceiptError ? error.message : String(error);
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
  }
  if (completionRework) mutations.push(completionRework);
  if (eventIdentity.phase === 'completed' && normalized.implementationInput) {
    let implementationRows;
    try {
      implementationRows = consumeImplementationInput(
        parseImplementationInputs(content).rows,
        normalized.implementationInput,
        normalized.artifact!
      );
    } catch (error) {
      return { result: failed(normalized, { code: 'EVENT_ARTIFACT_CONFLICT', message: error instanceof Error ? error.message : String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
    }
    mutations.push({
      kind: 'section', aliases: IMPLEMENTATION_INPUT_ALIASES,
      heading: findSectionHeading(content, [...IMPLEMENTATION_INPUT_ALIASES]),
      body: renderImplementationInputs(implementationRows)
    });
  }
  if (section && body !== null) mutations.push({ kind: 'section', aliases: ['活动日志', 'Activity Log'], heading: section.heading, body });
  return { mutations };
}

function readEventTask(
  request: TaskEventRequest, options: TaskEventOptions
): { result: TaskEventResult } | { resolved: ResolvedActiveTask; content: string; initialParts: ReturnType<typeof eventParts>; frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>; section: ReturnType<typeof inspectActivityLog>['section']; rows: LifecycleExecution[] } {
  const invalid = validateTaskEventRequest(request);
  if (invalid) return { result: failed(request, invalid) };
  const resolved = resolveTaskRef(request.taskRef, { repoRoot: options.repoRoot });
  if (!resolved.ok) return { result: failed(request, { code: resolved.code, message: resolved.message }, { taskId: resolved.taskId }) };
  if (resolved.state !== 'active' && !(resolved.state === 'completed' && (request.event === 'manual-validation.started' || request.event === 'manual-validation.completed'))) return { result: failed(request, { code: 'TASK_STATE_MISMATCH', message: `task ${resolved.taskId} is ${resolved.state}, expected active` }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
  let content: string;
  try { content = fs.readFileSync(resolved.taskMdPath, 'utf8'); }
  catch (error) { return { result: failed(request, { code: 'TASK_READ_FAILED', message: String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) }; }
  const initialParts = eventParts(request.event);
  let frontmatter;
  try { frontmatter = parseTypedTaskFrontmatter(content); }
  catch (error) { return { result: failed(request, { code: 'TASK_DOCUMENT_INVALID', message: error instanceof Error ? error.message : String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) }; }
  const section = inspectActivityLog(content).section;
  let rows: LifecycleExecution[];
  try {
    rows = lifecycleExecutions(content);
  } catch (error) {
    return { result: failed(request, { code: 'EVENT_TRANSITION_INVALID', message: error instanceof Error ? error.message : String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }) };
  }
  return { resolved, content, initialParts, frontmatter, section, rows };
}

function updateReviewedCommitField(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>,
  eventIdentity: ReturnType<typeof identity>, reviewContent: string | null, frontmatterSet: Record<string, string>
): void {
  if (eventIdentity.phase === 'completed' && eventIdentity.family === 'review-code' && reviewContent !== null) {
    const reviewedCommit = approvedCleanReviewedCommit(
      reviewContent,
      normalized.verdict,
      resolved.repoRoot,
      typeof frontmatter.branch === 'string' ? frontmatter.branch : ''
    );
    if (reviewedCommit) frontmatterSet.last_reviewed_commit = reviewedCommit;
    else if (normalized.verdict === 'approved') frontmatterSet.last_reviewed_commit = '';
  }
  if (eventIdentity.phase === 'started' && normalized.implementationInput) frontmatterSet.last_reviewed_commit = '';
}

function writeEventTask(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, options: TaskEventOptions, metadata: ReturnType<typeof captureTaskWriteMetadata>,
  mutations: Parameters<typeof writeTask>[0]['mutations'], currentStep: string, step: string,
  eventIdentity: ReturnType<typeof identity>, artifactContext: ArtifactContextResult | null
): TaskEventResult {
  const result = writeTask({ taskRef: normalized.taskRef, expectedState: resolved.state, dryRun: normalized.dryRun, mutations }, { ...options, metadataProvider: () => metadata });
  if (result.status === 'failed') return failed(normalized, result.error, { taskId: result.taskId, taskMdPath: result.taskMdPath, fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase, timestamp: result.timestamp, agentInfraVersion: result.agentInfraVersion, operations: result.operations, artifactContext });
  return {
    status: result.status, changed: result.changed, event: normalized.event,
    requestRef: normalized.taskRef, taskId: result.taskId, taskMdPath: result.taskMdPath,
    fromStep: currentStep, toStep: step, action: eventIdentity.action, phase: eventIdentity.phase,
    round: normalized.round ?? null, artifact: normalized.artifact ?? null,
    fixFor: normalized.fixFor ?? null, implementationInput: normalized.implementationInput ?? null,
    artifactContext, timestamp: result.timestamp,
    agentInfraVersion: result.agentInfraVersion, operations: result.operations, error: null
  };
}

function validateEventTransition(
  normalized: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  eventIdentity: ReturnType<typeof identity>, currentStep: string,
  supersededOpenStart: { action: string; family: string; round?: number } | null
): { result: TaskEventResult } | { completedArtifact: ArtifactIdentity | null; reviewContent: string | null } {
  let completedArtifact: ArtifactIdentity | null = null;
  let reviewContent: string | null = null;
  if (eventIdentity.phase === 'completed') {
    const completion = validateCompletionEvent(normalized, resolved, eventIdentity, currentStep);
    if ('result' in completion) return completion;
    completedArtifact = completion.completedArtifact;
    reviewContent = completion.reviewContent;
  }
  const capabilityError = validateStartCapability(normalized, resolved, content, eventIdentity, currentStep, supersededOpenStart);
  if (capabilityError) return capabilityError;
  const findingCountError = validateReviewFindingCounts(
    normalized,
    content,
    eventIdentity.family,
    completedArtifact?.path ?? null
  );
  if (findingCountError) return { result: failed(normalized, findingCountError, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, fromStep: currentStep, toStep: currentStep, action: eventIdentity.action, phase: eventIdentity.phase }) };
  return { completedArtifact, reviewContent };
}

function validateSupersededReviewReport(
  reportPath: string, taskId: string, round: number, content: string, identity: CodeReviewTerminal
): string | null {
  const reportContent = fs.readFileSync(reportPath, 'utf8');
  const marker = `<!-- artifact-context:${taskId}:review-code:${round} -->`;
  if (!reportContent.includes(marker) || !inspectArtifactContract(reportContent, getArtifactSchema('review-code')!).ok) return 'report identity or structure is invalid';
  const summary = parseReviewSummary(reportContent);
  if (!summary.ok || !summary.summary.counts) return 'review summary finding counts are not finalized';
  if (sha256File(reportPath) !== identity.artifactSha256 || extractReviewedHead(reportContent) !== identity.head) return 'report head or observed SHA-256 differs';
  if (hasArtifactCompletionRecord(content, identity.artifact, 'review-code.completed')) return 'review completion already recorded';
  return null;
}

function validateSupersededReviewHead(repoRoot: string, frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, reviewedHead: string): string | null {
  const branch = typeof frontmatter.branch === 'string' ? frontmatter.branch : '';
  const worktree = branchWorktree(repoRoot, branch);
  if (!worktree) return 'task branch worktree is unavailable';
  const currentHead = execNoInput('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const commit = execNoInput('git', ['-C', worktree, 'rev-parse', '--verify', `${reviewedHead}^{commit}`], { encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/.test(currentHead) || commit !== reviewedHead || currentHead === reviewedHead) return 'current head must differ from the valid reviewed commit';
  return null;
}

function commitSupersededCodeReview(
  request: TaskEventRequest, frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>,
  section: ReturnType<typeof inspectActivityLog>['section'], rows: LifecycleExecution[],
  content: string, terminals: CodeReviewTerminal[], identity: CodeReviewTerminal,
  round: number, open: LifecycleExecution, options: TaskEventOptions
): TaskEventResult {
  const metadata = (options.metadataProvider ?? captureTaskWriteMetadata)();
  const mutations: Parameters<typeof writeTask>[0]['mutations'][number][] = [{ kind: 'frontmatter', lifecycleExecutionDomain: 'ordinary', set: { lifecycle_execution: serializeLifecycleExecution(rows.filter((row) => row !== open), content, undefined, [...terminals, identity]) }, remove: ['review_input_artifact', 'review_input_sha256', 'lifecycle_input_relations'] }];
  if (section) mutations.push({ kind: 'section', aliases: ['活动日志', 'Activity Log'], heading: section.heading, body: appendActivityEntry(section, { time: metadata.timestamp, step: `Review Code (Round ${round})`, agent: request.agent, note: `Outcome: Superseded → ${identity.artifact}; head=${identity.head}; sha256=${identity.artifactSha256}` }) });
  const result = writeTask({ taskRef: request.taskRef, expectedState: 'active', dryRun: request.dryRun, mutations }, { ...options, metadataProvider: () => metadata });
  if (result.status === 'failed') throw new Error(result.error.message);
  return { ...failed(request, { code: 'EVENT_ARTIFACT_CONFLICT', message: '' }), status: result.status, changed: result.changed, error: null, taskId: result.taskId, taskMdPath: result.taskMdPath, fromStep: String(frontmatter.current_step ?? ''), toStep: String(frontmatter.current_step ?? ''), action: `Review Code (Round ${round})`, phase: 'terminated', round, timestamp: result.timestamp, agentInfraVersion: result.agentInfraVersion, operations: result.operations };
}

function supersedeCodeReview(
  request: TaskEventRequest, resolved: ResolvedActiveTask, content: string,
  frontmatter: ReturnType<typeof parseTypedTaskFrontmatter>, section: ReturnType<typeof inspectActivityLog>['section'],
  rows: LifecycleExecution[], options: TaskEventOptions
): TaskEventResult {
  const artifact = parseArtifactName(request.artifact!);
  const reject = (message: string) => failed(request, { code: 'EVENT_ARTIFACT_CONFLICT', message }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath });
  if (!artifact || artifact.family !== 'review-code') return reject('artifact must be a canonical code review');
  const identity = { artifact: request.artifact!, head: request.reviewedHead!, artifactSha256: request.artifactSha256!, agent: request.agent, requestId: request.requestId!, initiator: request.initiator!, reasonCode: request.reasonCode! };
  let terminals;
  try { terminals = codeReviewTerminals(content); } catch (error) { return reject(String(error)); }
  const prior = terminals.find((item) => item.artifact === identity.artifact || item.requestId === identity.requestId);
  const report = validateCompletedArtifact(resolved.taskDir, 'review-code', identity.artifact, artifact.round);
  if (!report.ok) return reject(report.error.message);
  try {
    const reportError = validateSupersededReviewReport(report.artifact.path, resolved.taskId, artifact.round, content, identity);
    if (reportError) return reject(reportError);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(identity)) return reject('terminal identity conflicts');
      return { ...failed(request, { code: 'EVENT_ARTIFACT_CONFLICT', message: '' }), status: 'no-op', error: null, taskId: resolved.taskId, taskMdPath: resolved.taskMdPath, round: artifact.round, phase: 'terminated' };
    }
    const open = rows.filter((row) => row.family === 'review-code');
    if (rows.length !== 1 || open.length !== 1 || open[0]!.round !== artifact.round || open[0]!.agent !== request.agent) return reject('matching open review is required');
    const headError = validateSupersededReviewHead(resolved.repoRoot, frontmatter, identity.head);
    if (headError) return reject(headError);
    return commitSupersededCodeReview(request, frontmatter, section, rows, content, terminals, identity, artifact.round, open[0]!, options);
  } catch (error) { return reject(error instanceof Error ? error.message : String(error)); }
}

function applyTaskEvent(request: TaskEventRequest, options: TaskEventOptions = {}): TaskEventResult {
  const task = readEventTask(request, options);
  if ('result' in task) return task.result;
  const { resolved, content, initialParts, frontmatter, section, rows } = task;
  if (request.event === 'review-code.superseded') return supersedeCodeReview(request, resolved, content, frontmatter, section, rows, options);
  const prepared = prepareEventIdentity(request, resolved, rows, frontmatter, initialParts);
  if ('result' in prepared) return prepared.result;
  const { normalized, artifactContext, supersededOpenStart } = prepared;
  const attempt = inspectEventAttempt(normalized, resolved, content, frontmatter, rows, artifactContext);
  if ('result' in attempt) return attempt.result;
  const { eventIdentity, currentStep, openRows, hasStartedIdentity, completedHistoryReplay } = attempt;
  const transition = validateEventTransition(normalized, resolved, content, eventIdentity, currentStep, supersededOpenStart);
  if ('result' in transition) return transition.result;
  const { completedArtifact, reviewContent } = transition;
  let metadata;
  try { metadata = (options.metadataProvider ?? captureTaskWriteMetadata)(); }
  catch (error) { return failed(normalized, { code: 'METADATA_CAPTURE_FAILED', message: String(error) }, { taskId: resolved.taskId, taskMdPath: resolved.taskMdPath }); }
  const completionFact = prepareCompletionFact(normalized, resolved, content, frontmatter, eventIdentity, currentStep, completedArtifact, metadata, hasStartedIdentity, completedHistoryReplay, artifactContext);
  if ('result' in completionFact) return completionFact.result;
  const { completionReceipts, currentFact, completionRework } = completionFact;
  const step = eventIdentity.phase === 'started' || eventIdentity.target === null ? currentStep : eventIdentity.target;
  const body = prepareActivityBody(section, normalized, eventIdentity, metadata, supersededOpenStart);
  const fields = prepareEventFields(normalized, resolved, content, step, frontmatter, eventIdentity, rows, openRows, metadata, completedArtifact, currentFact, supersededOpenStart);
  if ('result' in fields) return fields.result;
  const { frontmatterSet } = fields;
  const inputFields = prepareLifecycleInputFields(normalized, resolved, eventIdentity, currentStep, step, artifactContext, frontmatterSet);
  if ('result' in inputFields) return inputFields.result;
  const { frontmatterRemove } = inputFields;
  updateReviewedCommitField(normalized, resolved, frontmatter, eventIdentity, reviewContent, frontmatterSet);
  const preparedMutations = prepareTaskMutations(normalized, resolved, content, eventIdentity, currentStep, frontmatterSet, frontmatterRemove, completedArtifact, completionReceipts, completionRework, section, body);
  if ('result' in preparedMutations) return preparedMutations.result;
  const { mutations } = preparedMutations;
  return writeEventTask(normalized, resolved, options, metadata, mutations, currentStep, step, eventIdentity, artifactContext);
}

function successNoOp(
  request: TaskEventRequest, taskId: string, taskMdPath: string, currentStep: string,
  eventIdentity: ReturnType<typeof identity>, timestamp: string,
  frontmatter: Record<string, unknown>, artifactContext: ArtifactContextResult | null
): TaskEventResult {
  return {
    ...failed(request, { code: 'EVENT_LOG_CONFLICT', message: '' }), status: 'no-op', error: null,
    taskId, taskMdPath, fromStep: currentStep, toStep: currentStep,
    action: eventIdentity.action, phase: eventIdentity.phase, timestamp,
    agentInfraVersion: typeof frontmatter.agent_infra_version === 'string' ? frontmatter.agent_infra_version : null,
    artifactContext
  };
}

function applyTaskEventWithWarnings(request: TaskEventRequest, options: TaskEventOptions = {}): TaskEventResult {
  const resolved = resolveTaskRef(request.taskRef, { repoRoot: options.repoRoot });
  let warnings: { code: string; message: string }[] = [];
  if (resolved.ok) {
    try {
      const inspected = inspectActivityLog(fs.readFileSync(resolved.taskMdPath, 'utf8'));
      if (!inspected.section) warnings = [{ code: 'ACTIVITY_LOG_UNAVAILABLE', message: 'Activity Log is missing or ambiguous; no entry was appended' }];
      else if (inspected.invalidEntries.length) warnings = [{ code: 'ACTIVITY_LOG_INVALID_ENTRIES', message: 'Activity Log contains malformed entries' }];
    } catch { /* The core reports task read errors. */ }
  }
  const result = applyTaskEvent(request, options);
  return result.status === 'failed' || warnings.length === 0 ? result : { ...result, warnings };
}

export { eventCatalog, validateTaskEventRequest, applyTaskEventWithWarnings as applyTaskEvent };
export type { TaskEventName, TaskEventRequest, TaskEventResult, TaskEventError, TaskEventErrorCode, TaskEventOptions, Verdict };
