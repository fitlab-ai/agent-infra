import { parseTaskFrontmatter } from '../task/frontmatter.ts';
import { resourceIdentityEquals } from './resource-identity.ts';
import type { ResourceIdentity } from './resource-identity.ts';
import { taskIssueIdentity } from './task-identities.ts';

type TaskComment = { id: number | string; body: string; user?: { login?: string }; createdSequence?: number | null };
type Selection<T> = { ok: true; comment: T | null } | { ok: false; code: string; message: string };

function decodeRendered(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function selectTaskComment<T extends TaskComment>(comments: readonly T[], taskId: string, issue: ResourceIdentity): Selection<T> {
  const marker = `<!-- sync-issue:${taskId}:task -->`;
  const matches = comments.filter((comment) => comment.body.replace(/\r\n/g, '\n').split('\n', 1)[0] === marker);
  if (!matches.length) return { ok: true, comment: null };
  if (matches.some((comment) => comment.id == null || !String(comment.id).trim() || !comment.user?.login?.trim()
    || !Number.isSafeInteger(comment.createdSequence) || comment.createdSequence! < 1)) {
    return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment identity, author, or creation order is unavailable' };
  }
  matches.sort((a, b) => a.createdSequence! - b.createdSequence!);
  for (let index = 1; index < matches.length; index += 1) {
    const previous = matches[index - 1]!;
    const next = matches[index]!;
    if (previous.createdSequence === next.createdSequence || previous.user!.login!.toLowerCase() === next.user!.login!.toLowerCase()) {
      return { ok: false, code: 'COMMENT_MARKER_CONFLICT', message: 'Task comment snapshots are ambiguous' };
    }
  }
  const comment = matches.at(-1)!;
  const yaml = comment.body.match(/<details><summary>[^<]*<\/summary>\r?\n\r?\n```yaml\r?\n---\r?\n([\s\S]*?)\r?\n---\r?\n```/);
  if (!yaml) return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment snapshot is unavailable' };
  const metadata = parseTaskFrontmatter(`---\n${decodeRendered(yaml[1]!)}\n---\n`);
  const identity = taskIssueIdentity(metadata);
  if (metadata.id !== taskId || (Object.hasOwn(metadata, 'platform_issue_identity') && (!identity || !resourceIdentityEquals(identity, issue)))) {
    return { ok: false, code: 'COMMENT_IDENTITY_UNVERIFIED', message: 'Task comment does not match the task and Issue identity' };
  }
  return { ok: true, comment };
}

export { selectTaskComment };
export type { TaskComment };
