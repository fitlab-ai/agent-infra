import { execNoInput } from '../exec-no-input.ts';
import fs from "node:fs";
import path from "node:path";


import { inspectRequiredChecks } from "./pr-checks.ts";
import { resolvePlatformProviderContext } from "./context.ts";
import { resolveMaterializedReviewedHeadRelation } from "./change-request-git-evidence.ts";
import { readPrDeliveryFact } from "../task/pr-delivery-fact.ts";

const CHECK_TYPE = "required-checks";
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

type CheckResult = { type: string; status: string; message: string };
type RequiredInspection = {
  status: string;
  pullRequest: { number?: number; head?: { sha: string }; headSha?: string } | null;
  checks: { state: string; required?: unknown[] };
  error: { message: string } | null;
};
type RequiredRelation = { status: string; message?: string };
type RequiredContext = {
  metadata: Record<string, string>;
  prFlow?: unknown;
  gitRoot?: string;
  localHead: string | null;
  inspection: RequiredInspection | null;
  relation?: RequiredRelation | null;
};
type ResultFactory<T extends CheckResult> = {
  passResult: (type: string, message: string) => T;
  failResult: (type: string, message: string, failType?: string) => T;
  blockedResult: (type: string, message: string, failType?: string) => T;
};
type RequiredShared<T extends CheckResult> = ResultFactory<T> & {
  repoRoot: string;
  loadTask: (taskDir: string) => { ok: true; metadata: Record<string, string> } | { ok: false; message: string };
};


function readPrFlow(repoRoot: string): unknown {
  try {
    const config: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, ".agents", ".airc.json"), "utf8"));
    return config && typeof config === "object" && "prFlow" in config ? config.prFlow : undefined;
  } catch {
    return undefined;
  }
}

function readHead(repoRoot: string): string | null {
  try {
    return execNoInput("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function requiredChecksApplicabilityResult<T extends CheckResult>(context: RequiredContext, shared: ResultFactory<T>): T | null {
  const { metadata, prFlow } = context;
  const factRead = readPrDeliveryFact(metadata);
  if (factRead.status === "invalid") {
    return shared.failResult(CHECK_TYPE, factRead.error.message, "check_failed");
  }
  const fact = factRead.status === "valid" ? factRead.fact : null;
  const prIdentity = fact?.state === "bound" ? fact.identity.resource : null;
  if (prFlow === "disabled" || fact?.state === "skipped" || !prIdentity) {
    return shared.passResult(CHECK_TYPE, "Skipped: required checks are not applicable to this task");
  }
  return null;
}

function requiredChecksHeadResult<T extends CheckResult>(context: RequiredContext, shared: ResultFactory<T>): T | null {
  const { metadata, localHead } = context;
  const reviewedHead = String(metadata.last_reviewed_commit || "");
  if (!localHead || !SHA_PATTERN.test(localHead)) {
    return shared.blockedResult(CHECK_TYPE, "Unable to resolve the local HEAD", "dependency_error");
  }
  if (!SHA_PATTERN.test(reviewedHead)) {
    return shared.failResult(CHECK_TYPE, "Task has no valid last_reviewed_commit", "check_failed");
  }
  return null;
}

function requiredChecksInspectionResult<T extends CheckResult>(inspection: RequiredInspection | null, shared: ResultFactory<T>): T | null {
  if (!inspection || inspection.status === "blocked") {
    return shared.blockedResult(CHECK_TYPE, inspection?.error?.message || "Required checks are unavailable", "network_error");
  }
  if (inspection.status === "failed") {
    return shared.failResult(CHECK_TYPE, inspection.error?.message || "Required checks are unavailable", "check_failed");
  }
  return null;
}

function resolveRequiredChecksHeadRelation(context: RequiredContext): { prHead: string | undefined; relation: RequiredRelation } {
  const { metadata, localHead, inspection } = context;
  const reviewedHead = String(metadata.last_reviewed_commit || "");
  const prHead = inspection?.pullRequest?.head?.sha || inspection?.pullRequest?.headSha;
  const relation = context.relation || (localHead === reviewedHead && localHead === prHead ? { status: "strict" } : { status: "failed" });
  return { prHead, relation };
}

function requiredChecksRelationResult<T extends CheckResult>(relation: RequiredRelation, shared: ResultFactory<T>): T | null {
  if (relation.status !== "strict" && relation.status !== "merged-equivalent") {
    const message = relation.message || "Local HEAD, last reviewed commit, and PR head must match";
    return relation.status === "blocked"
      ? shared.blockedResult(CHECK_TYPE, message, "dependency_error")
      : shared.failResult(CHECK_TYPE, message, "check_failed");
  }
  return null;
}

function requiredChecksSnapshotResult<T extends CheckResult>(inspection: RequiredInspection, relation: RequiredRelation, prHead: string | undefined, shared: ResultFactory<T>): T {
  const state = inspection.checks?.state;
  if (state === "passed" || state === "no-required") {
    const suffix = relation.status === "merged-equivalent" ? " via verified merged-range equivalence" : "";
    return shared.passResult(CHECK_TYPE, `Required checks are ${state} for PR head ${prHead}${suffix}`);
  }
  if (state === "pending") {
    return shared.blockedResult(CHECK_TYPE, inspection.error?.message || "Required checks are pending", "check_pending");
  }
  return shared.failResult(CHECK_TYPE, inspection.error?.message || `Required checks are ${state || "unavailable"}`, "check_failed");
}

export function evaluateRequiredChecks<T extends CheckResult>(context: RequiredContext, shared: ResultFactory<T>): T {
  const applicability = requiredChecksApplicabilityResult(context, shared);
  if (applicability) return applicability;

  const headError = requiredChecksHeadResult(context, shared);
  if (headError) return headError;

  const inspectionError = requiredChecksInspectionResult(context.inspection, shared);
  if (inspectionError) return inspectionError;

  const { prHead, relation } = resolveRequiredChecksHeadRelation(context);
  const relationError = requiredChecksRelationResult(relation, shared);
  if (relationError) return relationError;

  return requiredChecksSnapshotResult(context.inspection!, relation, prHead, shared);
}

async function evaluateBoundRequiredChecks<T extends CheckResult>(task: { metadata: Record<string, string> }, prFlow: unknown, shared: RequiredShared<T>): Promise<T> {
  const repoRoot = shared.repoRoot;
  const localHead = readHead(repoRoot);
  if (!localHead) return evaluateRequiredChecks({ metadata: task.metadata, localHead, inspection: null, prFlow }, shared);
  const inspection = await inspectRequiredChecks(String(task.metadata.id), { cwd: repoRoot });
  const reviewedHead = String(task.metadata.last_reviewed_commit || "");
  const prHead = inspection.pullRequest?.head?.sha;
  const relation = localHead === reviewedHead && localHead === prHead
    ? { status: "strict" }
    : inspection.pullRequest?.head
      ? await resolveMaterializedReviewedHeadRelation({ cwd: repoRoot, platformType: inspection.platform?.type || null, lastReviewedCommit: reviewedHead, pullRequest: inspection.pullRequest })
      : { status: "failed" };
  return evaluateRequiredChecks({ metadata: task.metadata, localHead, inspection, prFlow, gitRoot: repoRoot, relation }, shared);
}

async function checkBoundRequiredChecks<T extends CheckResult>(task: { metadata: Record<string, string> }, prFlow: unknown, shared: RequiredShared<T>): Promise<T> {
  const loaded = await resolvePlatformProviderContext({ cwd: shared.repoRoot });
  const platform = loaded.ok ? loaded.value.context : loaded.context;
  const supportsChecks = loaded.ok && Boolean(loaded.value.provider.checks?.inspectRequired);
  if (!supportsChecks) {
    return shared.blockedResult(
      CHECK_TYPE,
      `Platform '${platform.platform.type || "none"}' does not provide required-checks inspection`,
      "dependency_error"
    );
  }
  return evaluateBoundRequiredChecks(task, prFlow, shared);
}

export async function check<T extends CheckResult>({ taskDir }: { taskDir: string }, shared: RequiredShared<T>): Promise<T> {
  const task = shared.loadTask(taskDir);
  if (!task.ok) return shared.failResult(CHECK_TYPE, task.message);
  const prFlow = readPrFlow(shared.repoRoot);
  const factRead = readPrDeliveryFact(task.metadata);
  if (factRead.status === "invalid") return shared.failResult(CHECK_TYPE, factRead.error.message, "check_failed");
  const bound = factRead.status === "valid" && factRead.fact.state === "bound";
  const skipped = factRead.status === "valid" && factRead.fact.state === "skipped";
  if (prFlow === "disabled" || skipped || !bound) {
    return evaluateRequiredChecks({ metadata: task.metadata, localHead: null, inspection: null, prFlow }, shared);
  }
  return checkBoundRequiredChecks(task, prFlow, shared);
}
