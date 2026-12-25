import { parse as parseYaml } from 'yaml';

import { parseTaskFrontmatter } from '../task/frontmatter.ts';
import { decodePrDeliveryFact } from '../task/pr-delivery-fact.ts';
import type { PrDeliveryFact } from '../task/pr-delivery-fact.ts';
import { resourceIdentityEquals } from './resource-identity.ts';
import type { ResourceIdentity } from './resource-identity.ts';
import { taskIssueIdentity } from './task-identities.ts';

type TaskComment = { id: number | string; body: string; user?: { login?: string }; createdSequence?: number | null };
type Selection<T> = { ok: true; comment: T | null } | { ok: false; code: string; message: string };

function decodeRendered(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function conflictingDelivery(previous: PrDeliveryFact | null, next: PrDeliveryFact | null): boolean {
  if (!previous || previous.state === 'unbound') return false;
  if (!next || previous.state !== next.state) return true;
  return previous.state === 'bound' && next.state === 'bound'
    && (!resourceIdentityEquals(previous.identity.resource, next.identity.resource)
      || previous.identity.repository !== next.identity.repository
      || Boolean(previous.binding.mergedAt) && !next.binding.mergedAt);
}

type Candidate<T> = { comment: T; sequence: number; author: string; delivery: PrDeliveryFact | null };
type CandidateResult<T> = { ok: true; value: Candidate<T> } | { ok: false; code: string; message: string };

function parseCandidate<T extends TaskComment>(comment: T, taskId: string, issue: ResourceIdentity): CandidateResult<T> {
  const sequence = Number(comment.id);
  const author = comment.user?.login?.trim();
  const yaml = comment.body.match(/<details><summary>[^<]*<\/summary>\r?\n\r?\n```yaml\r?\n---\r?\n([\s\S]*?)\r?\n---\r?\n```/);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !author || !yaml) {
    return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment identity, author, or snapshot is unavailable' };
  }
  const metadata = parseTaskFrontmatter(`---\n${decodeRendered(yaml[1]!)}\n---\n`);
  const identity = taskIssueIdentity(metadata);
  if (metadata.id !== taskId || (Object.hasOwn(metadata, 'platform_issue_identity') && (!identity || !resourceIdentityEquals(identity, issue)))) {
    return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment does not match the task and Issue identity' };
  }
  let delivery: PrDeliveryFact | null = null;
  if (metadata.pr_delivery_fact) {
    try { delivery = decodePrDeliveryFact(parseYaml(metadata.pr_delivery_fact)); }
    catch { return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment delivery fact is invalid' }; }
  }
  return { ok: true, value: { comment, sequence, author, delivery } };
}

function selectTaskComment<T extends TaskComment>(comments: readonly T[], taskId: string, issue: ResourceIdentity): Selection<T> {
  const marker = `<!-- sync-issue:${taskId}:task -->`;
  const matches = comments.filter((comment) => comment.body.replace(/\r\n/g, '\n').split('\n', 1)[0] === marker);
  if (!matches.length) return { ok: true, comment: null };
  const candidates: Candidate<T>[] = [];
  for (const comment of matches) {
    const candidate = parseCandidate(comment, taskId, issue);
    if (!candidate.ok) return candidate;
    candidates.push(candidate.value);
  }
  candidates.sort((a, b) => a.sequence - b.sequence);
  for (let index = 1; index < candidates.length; index += 1) {
    const previous = candidates[index - 1]!;
    const next = candidates[index]!;
    if (previous.sequence === next.sequence || previous.author.toLowerCase() === next.author.toLowerCase()
      || conflictingDelivery(previous.delivery, next.delivery)) {
      return { ok: false, code: 'COMMENT_MARKER_CONFLICT', message: 'Task comment snapshots are ambiguous or contain conflicting delivery facts' };
    }
  }
  return { ok: true, comment: candidates.at(-1)!.comment };
}

export { selectTaskComment };
export type { TaskComment };
