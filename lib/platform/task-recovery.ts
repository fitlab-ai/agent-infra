import { parseActivityRecoveryMetadata } from './activity-recovery.ts';
import { selectTaskComment } from './task-comment-selection.ts';
import type { ResourceIdentity } from './resource-identity.ts';
import { parseTaskFrontmatter, updateTaskFrontmatter } from '../task/frontmatter.ts';
import { parseArtifactName } from '../task/artifact-name.ts';
import { validateRelatedMarkerSet } from './issue-comments.ts';

type RecoveryRemoteComment = { id: number | string; body: string; user?: { login?: string }; authorAssociation?: string };

function normalized(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/\n+$/, '\n');
}

function decodeRenderedText(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function taskSnapshot(taskId: string, body: string): string {
  const marker = `<!-- sync-issue:${taskId}:task -->`;
  if (normalized(body).split('\n', 1)[0] !== marker) throw new Error('RECOVERY_EVIDENCE_MISSING: task snapshot marker is invalid');
  const frontmatter = body.match(/<details><summary>[^<]*<\/summary>\n\n```yaml\n---\n([\s\S]*?)\n---\n```\n\n<\/details>/);
  if (!frontmatter) throw new Error('RECOVERY_EVIDENCE_MISSING: task snapshot frontmatter is invalid');
  const afterDetails = (frontmatter.index ?? 0) + frontmatter[0].length;
  const footer = body.lastIndexOf('\n\n---\n*由 ');
  if (footer <= afterDetails) throw new Error('RECOVERY_EVIDENCE_MISSING: task snapshot envelope is invalid');
  const projectedBody = body.slice(afterDetails, footer).replace(/^\n+|\n+$/g, '');
  return `---\n${decodeRenderedText(frontmatter[1]!)}\n---\n\n${decodeRenderedText(projectedBody)}\n`;
}

function activityLine(entry: { time: string; step: string; agent: string; note: string }): string {
  return `- ${entry.time} — **${entry.step}** by ${entry.agent} — ${entry.note}`;
}

function validateActivityArtifact(artifact: string, taskId: string, identity: string, author: string, comments: readonly RecoveryRemoteComment[]): void {
  if (!parseArtifactName(artifact)) throw new Error('RECOVERY_EVIDENCE_MISSING: activity artifact name is invalid');
  const stem = artifact.slice(0, -3);
  if (identity !== stem && !new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1/[1-9]\\d*$`).test(identity)) {
    throw new Error('RECOVERY_EVIDENCE_MISSING: activity artifact marker is invalid');
  }
  const prefix = `<!-- sync-issue:${taskId}:${stem}`;
  const related = comments.filter((comment) => {
    const first = normalized(comment.body).split('\n', 1)[0] ?? '';
    return first === `${prefix} -->` || (first.startsWith(`${prefix}:`) && first.endsWith(' -->'));
  });
  if (!validateRelatedMarkerSet(related, prefix).ok || related.some((comment) => comment.user?.login?.toLowerCase() !== author.toLowerCase())) {
    throw new Error('RECOVERY_EVIDENCE_MISSING: activity artifact chunks are incomplete or inconsistent');
  }
}

function validateActivitySource(comment: RecoveryRemoteComment, trustedAuthor: string, platform: string): void {
  if (comment.user?.login?.toLowerCase() !== trustedAuthor.toLowerCase()
    && (platform !== 'github' || !['MEMBER', 'OWNER', 'COLLABORATOR'].includes(comment.authorAssociation ?? ''))) {
    throw new Error('RECOVERY_EVIDENCE_MISSING: activity author association is unavailable');
  }
}

function collectActivity(comment: RecoveryRemoteComment, taskId: string, comments: readonly RecoveryRemoteComment[], entries: Map<string, { time: string; step: string; agent: string; note: string }>, trustedAuthor: string, platform: string): void {
  const firstLine = normalized(comment.body).split('\n', 1)[0] ?? '';
  const prefix = `<!-- sync-issue:${taskId}:`;
  if (!firstLine.startsWith(prefix) || !firstLine.endsWith(' -->')) return;
  const record = parseActivityRecoveryMetadata(comment.body);
  if (!record) return;
  validateActivitySource(comment, trustedAuthor, platform);
  if (!comment.user?.login || !Number.isSafeInteger(Number(comment.id)) || Number(comment.id) < 1 || record.taskId !== taskId) {
    throw new Error('RECOVERY_EVIDENCE_MISSING: activity metadata identity is invalid');
  }
  const identity = firstLine.slice(prefix.length, -4);
  if (record.artifact) validateActivityArtifact(record.artifact, taskId, identity, comment.user.login, comments);
  else if (!['task', 'summary', 'cancel'].includes(identity)) throw new Error('RECOVERY_EVIDENCE_MISSING: activity marker is invalid');
  for (const entry of record.entries) entries.set(JSON.stringify(entry), entry);
}

function recoverTaskFromComments(input: { taskId: string; issue: ResourceIdentity; comments: readonly RecoveryRemoteComment[]; platform?: string }): string {
  const selected = selectTaskComment(input.comments, input.taskId, input.issue);
  if (!selected.ok) throw new Error(`RECOVERY_EVIDENCE_MISSING: ${selected.message}`);
  if (!selected.comment) throw new Error('RECOVERY_EVIDENCE_MISSING: task snapshot comment is unavailable');
  let content = taskSnapshot(input.taskId, normalized(selected.comment.body));
  if (!Object.hasOwn(parseTaskFrontmatter(content), 'platform_issue_identity')) {
    content = updateTaskFrontmatter(content, { platform_issue_identity: JSON.stringify(input.issue) });
  }
  const entries = new Map<string, { time: string; step: string; agent: string; note: string }>();
  const marker = `<!-- sync-issue:${input.taskId}:task -->`;
  const first = input.comments.filter((comment) => normalized(comment.body).split('\n', 1)[0] === marker)
    .sort((a, b) => Number(a.id) - Number(b.id))[0]!;
  for (const comment of input.comments) collectActivity(comment, input.taskId, input.comments, entries, first.user!.login!, input.platform ?? 'github');
  const restored = [...entries.values()].sort((left, right) => left.time.localeCompare(right.time));
  return `${content.replace(/\n+$/, '')}\n\n## 活动日志\n\n${restored.map(activityLine).join('\n')}\n`;
}

export { recoverTaskFromComments };
export type { RecoveryRemoteComment };
