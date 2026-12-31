import { taskWorkspaceRoot } from '../../../helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
  COMMENT_BYTE_LIMIT,
  MARKERS,
  chunkArtifactComment,
  findMarkerComments,
  renderTaskComment,
  renderTaskCommentResult,
  normalizeCommentContent,
  inspectPlatformCommentOperation,
  validateRelatedMarkerSet
} from '../../../../lib/platform/issue-comments.ts';
import type { RemoteComment } from '../../../../lib/platform/issue-comments.ts';
import { syncPlatformComment } from '../../../../lib/platform/coordinated-writes.ts';
import type { GitHubClient } from '../../../../lib/platform/providers/github-client.ts';
import { sanitizeMarkdownDocument } from '../../../../lib/platform/comment-safety.ts';
import { createTempDir } from '../../../helpers.ts';
import { recoverPlatformOperations } from '../../../../lib/task/platform-operation-recovery.ts';
import { publishPrReview } from '../../../../lib/platform/coordinated-writes.ts';
import { createGitHubClient } from '../../../../lib/platform/providers/github-client.ts';
import { readPlatformOperationJournal, recordPlatformOperation } from '../../../../lib/task/platform-operation-journal.ts';
import { parseDeliverySummaryContent, renderDeliverySummaryContent } from '../../../../lib/platform/issue-summary-content.ts';
import { parseActivityRecoveryMetadata } from '../../../../lib/platform/activity-recovery.ts';

void test('task comments preserve frontmatter and body in reversible details format', () => {
  const task = '---\nid: TASK-20260101-000001\ntype: feature\n---\n\n# Task\n\nBody | `code`\n';
  const rendered = renderTaskComment(task, 'TASK-20260101-000001', 'codex');
  assert.equal(rendered.startsWith('<!-- sync-issue:TASK-20260101-000001:task -->\n'), true);
  assert.match(rendered, /<details><summary>元数据 \(frontmatter\)<\/summary>/);
  assert.match(rendered, /```yaml\n---\nid: TASK-20260101-000001\ntype: feature\n---\n```/);
  assert.match(rendered, /# Task\n\nBody \| `code`/);
});

void test('task comments publish only the current snapshot', () => {
  const task = [
    '---', 'id: TASK-20260101-000001', 'type: feature', '---', '',
    '# Task', '', '## Requirements', '', '- [ ] current', '',
    '## Activity Log', '', '- historic event'
  ].join('\n');
  const rendered = renderTaskComment(task, 'TASK-20260101-000001', 'codex');
  assert.match(rendered, /## Requirements/);
  assert.equal(rendered.includes('## Activity Log'), false);
});

void test('task comments exclude the canonical lifecycle receipt section', () => {
  const task = [
    '---', 'id: TASK-20260101-000001', 'type: feature', '---', '',
    '# Task', '', '## Requirements', '', '- [ ] current', '',
    '## 产物生命周期收据', '', '| event | output |', '| --- | --- |', '| code.completed | code.md |'
  ].join('\n');
  const rendered = renderTaskComment(task, 'TASK-20260101-000001', 'codex');
  assert.match(rendered, /## Requirements/);
  assert.equal(rendered.includes('## 产物生命周期收据'), false);
});

void test('task comment rendering and byte preflight are independent of the syncing agent', () => {
  const task = `---\nid: TASK-20260101-000001\n---\n\n${'x'.repeat(59_600)}`;
  const codex = renderTaskComment(task, 'TASK-20260101-000001', 'codex');
  const antigravity = renderTaskComment(task, 'TASK-20260101-000001', 'antigravity');
  assert.equal(codex, antigravity);
  assert.ok(Buffer.byteLength(codex, 'utf8') < COMMENT_BYTE_LIMIT);
});

void test('task comment renderer exposes the final body byte length and digest', () => {
  const task = '---\nid: TASK-20260101-000001\n---\n\n# Task\n';
  const rendered = renderTaskCommentResult(task, 'TASK-20260101-000001', 'en');
  assert.equal(rendered.byteLength, Buffer.byteLength(rendered.body, 'utf8'));
  assert.equal(rendered.sha256, createHash('sha256').update(rendered.body, 'utf8').digest('hex'));
  assert.match(rendered.body, /<summary>Metadata \(frontmatter\)<\/summary>/);
});

void test('comment renderers encode mixed-case HTML while preserving fenced examples and markers', () => {
  const rendered = renderTaskComment([
    '# Task',
    '',
    '<DiV data-x="1">unsafe</DiV>',
    '',
    '```html',
    '<DiV>example</DiV>',
    '<!-- sync-pr:TASK-1:summary -->',
    '```'
  ].join('\n'), 'TASK-20260101-000001', 'codex');
  assert.match(rendered, /&lt;DiV data-x=&quot;1&quot;&gt;unsafe&lt;\/DiV&gt;/);
  assert.match(rendered, /<DiV>example<\/DiV>/);
  assert.match(rendered, /&lt;!-- sync-pr:TASK-1:summary --&gt;/);
});

void test('artifact chunking is UTF-8 safe, bounded and lossless', () => {
  const body = `${'中文🙂'.repeat(80)}\n${'x'.repeat(120)}`;
  const chunks = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex', body, byteLimit: 240
  });
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.body, 'utf8') <= 240));
  assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
  assert.equal(chunks[0]!.marker, MARKERS.artifactChunk('TASK-20260101-000001', 'code', 1, chunks.length));
});

void test('artifact chunking sanitizes dynamic content before applying the byte limit', () => {
  const [chunk] = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex',
    body: '<MiXeD>unsafe</MiXeD> <!-- sync-issue:TASK-1:task -->'
  });
  assert.match(chunk!.content, /&lt;MiXeD&gt;unsafe&lt;\/MiXeD&gt;/);
  assert.match(chunk!.content, /&lt;!-- sync-issue:TASK-1:task --&gt;/);
});

void test('artifact chunks preserve fenced HTML when each chunk is parsed independently', () => {
  const body = ['before', '```html', '<details>', 'x'.repeat(1200), '</details>', '```', 'after'].join('\n');
  const chunks = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex', body, byteLimit: 300
  });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
  assert.ok(chunks.some((chunk) => chunk.body.includes('<details>')));
  for (const chunk of chunks) {
    const parsed = sanitizeMarkdownDocument(chunk.body);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.value.includes('&lt;/details&gt;'), false);
  }
});

void test('artifact chunks bound oversized fence lines without losing source content', () => {
  const bodies = [
    ['```' + 'a'.repeat(60_000), '<details>unsafe</details>', '```', 'after'].join('\n'),
    ['~~~html', '<details>unsafe</details>', '~'.repeat(60_000), 'after'].join('\n')
  ];
  for (const body of bodies) {
    const chunks = chunkArtifactComment({
      taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex', body
    });
    assert.ok(chunks.length > 1);
    assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
    assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.body, 'utf8') <= 60_000));
    for (const chunk of chunks) assert.equal(sanitizeMarkdownDocument(chunk.body).ok, true);
  }
});

void test('artifact chunks keep adjacent fences independently parseable', () => {
  const body = [
    '```' + 'a'.repeat(60_000),
    '<details>oversized</details>',
    '```',
    '```html',
    '<details>ordinary</details>',
    'x'.repeat(120_000),
    '```',
    'after'
  ].join('\n');
  const chunks = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex', body
  });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.body, 'utf8') <= 60_000));
  for (const chunk of chunks) assert.equal(sanitizeMarkdownDocument(chunk.body).ok, true);
});

void test('artifact chunks keep oversized fence closers on their own line', () => {
  const body = [
    '```' + 'a'.repeat(60_000),
    'x'.repeat(120_000),
    '```',
    'after'
  ].join('\n');
  const chunks = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'code.md', agent: 'codex', body
  });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.body, 'utf8') <= 60_000));
  for (const chunk of chunks) assert.equal(sanitizeMarkdownDocument(chunk.body).ok, true);
});

void test('pr-review artifacts chunk under the pr-review stem with round titles', () => {
  const body = `${'# PR Review\n'.repeat(1)}${'内容 '.repeat(80)}`;
  const chunks = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'pr-review-r2.md', agent: 'codex', body, byteLimit: 300
  });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk) => chunk.content).join(''), body);
  assert.equal(chunks[0]!.marker, MARKERS.artifactChunk('TASK-20260101-000001', 'pr-review-r2', 1, chunks.length));
  assert.match(chunks[0]!.body, /## PR 审查报告（Round 2）/);
});

void test('pr-review.md resolves to the round-1 PR review report title', () => {
  const [chunk] = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'pr-review.md', agent: 'codex', body: '# PR Review\n'
  });
  assert.equal(chunk!.marker, MARKERS.artifact('TASK-20260101-000001', 'pr-review'));
  assert.match(chunk!.body, /## PR 审查报告（Round 1）/);
});

void test('artifact backfill adds a deterministic timeline hint without changing content', () => {
  const body = 'historical content\n';
  const [chunk] = chunkArtifactComment({
    taskId: 'TASK-20260101-000001', artifact: 'analysis.md', agent: 'codex', body, backfill: true
  });
  assert.match(chunk!.body, /## 需求分析（Round 1）\n\n> 历史产物补发\n/);
  assert.equal(chunk!.content, body);
});

void test('marker lookup only accepts a complete first-line marker and reports duplicates', () => {
  const marker = MARKERS.artifact('TASK-20260101-000001', 'code');
  const comments = [
    { id: 1, body: `${marker}\nbody`, user: { login: 'a' } },
    { id: 2, body: `example ${marker}`, user: { login: 'b' } }
  ];
  assert.deepEqual(findMarkerComments(comments, marker).map((comment) => comment.id), [1]);
  assert.equal(normalizeCommentContent('a\r\n'), normalizeCommentContent('a\n\n'));
});

void test('chunk marker validation rejects incomplete and contradictory sets', () => {
  const prefix = '<!-- sync-issue:TASK-20260101-000001:code';
  assert.equal(validateRelatedMarkerSet([
    { id: 1, body: `${prefix}:1/2 -->\na` },
    { id: 2, body: `${prefix}:2/2 -->\nb` }
  ], prefix).ok, true);
  assert.equal(validateRelatedMarkerSet([
    { id: 1, body: `${prefix}:1/2 -->\na` }
  ], prefix).code, 'COMMENT_MARKER_CONFLICT');
  assert.equal(validateRelatedMarkerSet([
    { id: 1, body: `${prefix} -->\na` },
    { id: 2, body: `${prefix}:1/1 -->\nb` }
  ], prefix).code, 'COMMENT_MARKER_CONFLICT');
  assert.equal(validateRelatedMarkerSet([
    { id: 1, body: `${prefix}:1/2 -->\na` },
    { id: 2, body: `${prefix}:1/2 -->\nb` }
  ], prefix).code, 'COMMENT_MARKER_CONFLICT');
  assert.equal(validateRelatedMarkerSet([
    { id: 1, body: `${prefix}:1/2 -->\na` },
    { id: 2, body: `${prefix}:2/3 -->\nb` }
  ], prefix).code, 'COMMENT_MARKER_CONFLICT');
});

function syncFixture() {
  const root = createTempDir('platform-comment-');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: root });
  fs.mkdirSync(path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), '{"platform":{"type":"github"}}');
  fs.writeFileSync(
    path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'task.md'),
    '---\nid: TASK-20260101-000001\ntype: feature\nplatform_issue_identity: \'{"kind":"number","value":7}\'\n---\n\n# Task\n'
  );
  fs.writeFileSync(
    path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'analysis.md'),
    '# Analysis\n'
  );
  return root;
}

void test('summary ordering with an unknown provider sequence preserves the existing comment', async () => {
  const root = syncFixture();
  const statePath = path.join(root, 'provider-comments.json');
  const providerSource = path.resolve('tests/fixtures/platform-providers/summary-reposition-provider.mjs');
  const fixtureProject = (JSON.parse(fs.readFileSync(path.join(root, '.agents', '.airc.json'), 'utf8')) as { project?: string }).project;
  fs.writeFileSync(statePath, JSON.stringify({ comments: [], nextId: 1, nextSequence: 1, writeCount: 0 }));
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    project: fixtureProject,
    platform: { type: 'trae', providers: { trae: { source: providerSource, config: { statePath } } } }
  }));
  const body = 'Delivery summary.';
  const options = {
    kind: 'summary' as const, agent: 'codex', cwd: root, body,
    summaryAuthorization: { sha256: createHash('sha256').update(body).digest('hex') }
  };
  try {
    assert.equal((await syncPlatformComment('TASK-20260101-000001', options)).status, 'applied');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { comments: Array<{ id: string; createdSequence: number | null }>; writeCount: number };
    const originalId = state.comments[0]!.id;
    state.comments[0]!.createdSequence = null;
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const result = await syncPlatformComment('TASK-20260101-000001', options);
    const after = JSON.parse(fs.readFileSync(statePath, 'utf8')) as typeof state;

    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'SUMMARY_POSITION_UNVERIFIED');
    assert.equal(after.comments.length, 1);
    assert.equal(after.comments[0]!.id, originalId);
    assert.equal(after.writeCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const laterComment of [true, false]) {
void test(`finalization preserves another author summary when it is ${laterComment ? 'not last' : 'last'}`, async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  let viewer = 'author-a';
  const client = {
    version: () => ({ ok: true, value: '2.72.0' }),
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: viewer } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const id = comments.length + 1;
        comments.push({ id, body: (JSON.parse(options!.input!) as Pick<RemoteComment, 'body'>).body, user: { login: viewer } });
        return { ok: true, value: { id } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('old summary must not be modified'); }
  } as unknown as GitHubClient;
  const body = 'Delivery summary.';
  const options = { kind: 'summary' as const, agent: 'codex', cwd: root, body, client,
    summaryAuthorization: { sha256: createHash('sha256').update(body).digest('hex') } };
  assert.equal((await syncPlatformComment(taskId, options)).status, 'applied');
  const old = structuredClone(comments[0]);
  if (laterComment) comments.push({ id: 2, body: `<!-- sync-issue:${taskId}:code -->\ncode`, user: { login: 'author-b' } });
  viewer = 'author-b';
  const changedBody = laterComment ? body : 'Updated delivery summary.';
  const result = await syncPlatformComment(taskId, { ...options, body: changedBody, summaryAuthorization: { sha256: createHash('sha256').update(changedBody).digest('hex') } });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(comments[0], old);
  assert.equal(comments.at(-1)?.user.login, 'author-b');
  assert.equal(comments.at(-1)?.body.split('\n', 1)[0], `<!-- sync-issue:${taskId}:summary -->`);
});
}

void test('cancellation no-op still verifies the final remote body', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const remote: Array<{ id: number; body: string; user: { login: string } }> = [];
  let reads = 0;
  let writes = 0;
  let alterSecondRead = false;
  const client = {
    version: () => ({ ok: true, value: '2.72.0' }),
    json: (args: string[], options?: { input?: string }) => {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (args.includes('POST')) {
        writes += 1;
        remote.push({ id: 1, body: (JSON.parse(options!.input!) as Pick<RemoteComment, 'body'>).body, user: { login: 'codex' } });
        return { ok: true, value: { id: 1 } };
      }
      if (endpoint.endsWith('/comments?per_page=100')) {
        reads += 1;
        return { ok: true, value: [remote.map((comment) => ({
          ...comment, body: alterSecondRead && reads >= 2 ? `${comment.body}\nthird-party` : comment.body
        }))] };
      }
      throw new Error(args.join(' '));
    },
    text: () => ({ ok: true, value: '' })
  } as unknown as GitHubClient;
  try {
    assert.equal((await syncPlatformComment(taskId, { kind: 'cancel', agent: 'codex', cwd: root, body: 'Cancellation summary.', client })).status, 'applied');
    reads = 0;
    alterSecondRead = true;

    const result = await syncPlatformComment(taskId, { kind: 'cancel', agent: 'codex', cwd: root, body: 'Cancellation summary.', client });

    assert.equal(result.status, 'blocked');
    assert.equal(result.error?.code, 'SUMMARY_BODY_READBACK_FAILED');
    assert.equal(reads, 2);
    assert.equal(writes, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('recovery replaces a summary operation when its authoritative staging digest changes', async () => {
  const root = syncFixture();
  const statePath = path.join(root, 'provider-comments.json');
  const providerSource = path.resolve('tests/fixtures/platform-providers/summary-reposition-provider.mjs');
  const fixtureProject = (JSON.parse(fs.readFileSync(path.join(root, '.agents', '.airc.json'), 'utf8')) as { project?: string }).project;
  fs.writeFileSync(statePath, JSON.stringify({ comments: [], nextId: 1, nextSequence: 1, writeCount: 0 }));
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    project: fixtureProject,
    platform: { type: 'trae', providers: { trae: { source: providerSource, config: { statePath } } } }
  }));
  const taskId = 'TASK-20260101-000001';
  try {
    const old = recordPlatformOperation({ taskRef: taskId, cwd: root, kind: 'summary-comment', target: 'summary',
      expectedDigest: 'a'.repeat(64), dependency: 'deferred', state: 'queued' });
    const content = parseDeliverySummaryContent({ taskId, title: 'Task', summary: 'Current source', artifacts: [],
      verification: { state: 'pending', detail: 'Not yet' } });
    fs.writeFileSync(path.join(taskWorkspaceRoot(root), 'active', taskId, '.delivery-summary.json'), JSON.stringify({
      taskId, content, contentSha256: createHash('sha256').update(JSON.stringify(content)).digest('hex')
    }));
    const expected = inspectPlatformCommentOperation(taskId, {
      kind: 'summary', agent: 'codex', cwd: root, body: renderDeliverySummaryContent(content)
    })!;

    const recovered = await recoverPlatformOperations(taskId, 'all', { agent: 'codex', cwd: root });
    const operations = readPlatformOperationJournal(taskId, root).operations;

    assert.equal(recovered.status, 'applied');
    assert.notEqual(expected.id, old.id);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.id, expected.id);
    assert.equal(operations[0]!.expectedDigest, expected.expectedDigest);
    assert.equal(operations[0]!.state, 'succeeded');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('comment sync preserves source @ content', async () => {
  const root = syncFixture();
  const taskPath = path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'task.md');
  fs.appendFileSync(taskPath, '\n@2x\n');
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({ id: 10, body, user: { login: 'codex' } });
        return { ok: true, value: { id: 10 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'task', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.changed, true);
  assert.equal(comments.length, 1);
});

void test('comment sync rejects malformed content before reading or writing remote comments', async () => {
  const root = syncFixture();
  fs.appendFileSync(path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'task.md'), '\n<DiV\n');
  let calls = 0;
  const client = {
    version() { calls += 1; return { ok: true, value: '2.72.0' }; },
    json() { calls += 1; throw new Error('remote read must not be attempted'); },
    text() { calls += 1; throw new Error('remote write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'task', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'COMMENT_PAYLOAD_INVALID');
  assert.equal(calls, 0);
});

void test('comment sync excludes oversized process history from the task snapshot', async () => {
  const root = syncFixture();
  fs.appendFileSync(
    path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'task.md'),
    `\n## 活动日志\n${'x'.repeat(COMMENT_BYTE_LIMIT + 1)}\n`
  );
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        comments.push({ id: 10, body: (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body, user: { login: 'codex' } });
        return { ok: true, value: { id: 10 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'task', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'applied');
  assert.equal(comments.length, 1);
  assert.ok(comments.every((comment) => Buffer.byteLength(comment.body, 'utf8') <= COMMENT_BYTE_LIMIT));
});

void test('comment sync transports safe artifact Markdown without changing its link syntax', async () => {
  const root = syncFixture();
  const artifactPath = path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'analysis.md');
  fs.writeFileSync(artifactPath, '# Analysis\n\n[local](/workspace/file.md)\n');
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({ id: 10, body, user: { login: 'codex' } });
        return { ok: true, value: { id: 10 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.changed, true);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body, /\[local\]\(\/workspace\/file\.md\)/);
});

void test('comment sync creates once and becomes a no-op on replay', async () => {
  const root = syncFixture();
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({ id: 10, body, user: { login: 'codex' } });
        return { ok: true, value: { id: 10 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { return { ok: true, value: '' }; }
  } as unknown as GitHubClient;

  const first = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(first.status, 'applied');
  assert.equal(first.changed, true);
  assert.equal(comments.length, 1);
  const second = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(second.status, 'no-op');
  assert.equal(second.changed, false);
  assert.equal(comments.length, 1);
});

void test('task sync preserves an unresolved same-digest operation when another author takes over', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  let viewer = 'author-a';
  let writes = 0;
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: viewer } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        writes += 1;
        const id = comments.length + 1;
        comments.push({ id, body: (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body, user: { login: viewer } });
        return { ok: true, value: { id } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('unexpected write'); }
  } as unknown as GitHubClient;
  const first = await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(first.status, 'applied');
  const old = readPlatformOperationJournal(taskId, root).operations[0]!;
  const originalOperation = recordPlatformOperation({ taskRef: taskId, cwd: root, kind: 'task-comment', target: 'task',
    expectedDigest: old.expectedDigest, dependency: 'deferred', state: 'unknown', lastCode: 'NETWORK_TIMEOUT' });
  const before = JSON.stringify(comments);
  viewer = 'author-b';
  const retry = await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(retry.status, 'blocked');
  assert.equal(JSON.stringify(comments), before);
  assert.equal(writes, 1);
  const pending = readPlatformOperationJournal(taskId, root).operations[0]!;
  assert.deepEqual(pending, originalOperation);
  const recovery = await recoverPlatformOperations(taskId, 'deferred', { agent: 'codex', cwd: root, client, attempts: 1 });
  assert.equal(recovery.status, 'blocked');
  assert.deepEqual(readPlatformOperationJournal(taskId, root).operations[0], pending);
  assert.equal(JSON.stringify(comments), before);
  assert.equal(writes, 1);
});

void test('recovery permits correction after a task payload is rejected before writing', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const taskPath = path.join(taskWorkspaceRoot(root), 'active', taskId, 'task.md');
  const original = fs.readFileSync(taskPath, 'utf8');
  fs.appendFileSync(taskPath, `\n${'x'.repeat(COMMENT_BYTE_LIMIT)}\n`);
  const operation = inspectPlatformCommentOperation(taskId, { kind: 'task', agent: 'codex', cwd: root })!;
  recordPlatformOperation({ taskRef: taskId, cwd: root, ...operation, dependency: 'deferred', state: 'queued' });
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version: () => ({ ok: true, value: '2.72.0' }),
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        comments.push({ id: 1, body: (JSON.parse(options!.input!) as Pick<RemoteComment, 'body'>).body, user: { login: 'codex' } });
        return { ok: true, value: { id: 1 } };
      }
      throw new Error('unexpected write');
    },
    text() { throw new Error('unexpected write'); }
  } as unknown as GitHubClient;
  await recoverPlatformOperations(taskId, 'deferred', { agent: 'codex', cwd: root, client, attempts: 1 });
  const failed = readPlatformOperationJournal(taskId, root).operations[0]!;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.lastCode, 'COMMENT_PAYLOAD_TOO_LARGE');
  assert.equal(comments.length, 0);
  fs.writeFileSync(taskPath, original);
  const resumed = await recoverPlatformOperations(taskId, 'deferred', { agent: 'codex', cwd: root, client, attempts: 1 });
  assert.equal(resumed.status, 'applied', JSON.stringify(resumed));
  assert.equal(comments.length, 1);
});

void test('task sync preserves each author snapshot through A to B to A handoffs', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  let viewer = 'author-a';
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: viewer } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const id = comments.length + 1;
        comments.push({ id, body: (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body, user: { login: viewer } });
        return { ok: true, value: { id } };
      }
      if (args.includes('PATCH')) {
        const id = Number(endpoint.split('/').at(-1));
        const comment = comments.find((item) => item.id === id)!;
        assert.equal(comment.user.login, viewer);
        comment.body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        return { ok: true, value: { id } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('unexpected write'); }
  } as unknown as GitHubClient;
  assert.equal((await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client })).status, 'applied');
  const original = structuredClone(comments[0]);
  viewer = 'author-b';
  assert.equal((await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client })).status, 'applied');
  assert.deepEqual(comments[0], original);
  const second = structuredClone(comments[1]);
  viewer = 'author-a';
  assert.equal((await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client })).status, 'applied');
  assert.deepEqual(comments.slice(0, 2), [original, second]);
  assert.deepEqual(comments.map((comment) => comment.user.login), ['author-a', 'author-b', 'author-a']);
  assert.equal((await syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client })).status, 'no-op');
  assert.equal(comments.length, 3);
});

void test('task sync blocks when its task snapshot readback differs', async () => {
  const root = syncFixture();
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({
          id: comments.length + 1,
          body: body.startsWith(MARKERS.task('TASK-20260101-000001')) ? `${body}provider rewrite\n` : body,
          user: { login: 'codex' }
        });
        return { ok: true, value: { id: comments.length } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(result.status, 'blocked');
  assert.equal(result.error?.code, 'COMMENT_READBACK_FAILED');
  assert.equal(comments.length, 1);
});

void test('task sync folds unrelated action records into the task comment', async () => {
  const root = syncFixture();
  const taskPath = path.join(taskWorkspaceRoot(root),  'active', 'TASK-20260101-000001', 'task.md');
  fs.appendFileSync(taskPath, [
    '', '## 活动日志', '',
    '- 2026-01-01 10:00:00+08:00 — **Create Task [started]** by codex — started',
    '- 2026-01-01 10:00:01+08:00 — **Create Task** by codex — Task created from structured candidate',
    '- 2026-01-01 10:02:00+08:00 — **Human Decision** by human — HD-1 decided → HDR-1'
  ].join('\n'));
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const id = comments.length + 1;
        comments.push({ id, body: (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body, user: { login: 'codex' } });
        return { ok: true, value: { id } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const first = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(first.status, 'applied');
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body, /记录：3 条/);
  assert.equal(comments[0]!.body.includes(':activity:'), false);

  const replay = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(replay.status, 'no-op');
  assert.equal(comments.length, 1);
});

void test('comment sync refuses duplicate registered markers without writing', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const content = fs.readFileSync(path.join(taskWorkspaceRoot(root), 'active', taskId, 'task.md'), 'utf8');
  const snapshot = renderTaskComment(content, taskId, 'codex');
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[]) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: {} } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [[
        { id: 1, body: snapshot, user: { login: 'codex' } },
        { id: 2, body: snapshot, user: { login: 'codex' } }
      ]] };
      throw new Error('write must not be attempted');
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;
  const result = await syncPlatformComment('TASK-20260101-000001', { kind: 'task', agent: 'codex', cwd: root, client });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'COMMENT_MARKER_CONFLICT');
});

void test('authorized summary reposition blocks when the final remote body readback is corrupted', async () => {
  const root = syncFixture();
  const statePath = path.join(root, 'provider-comments.json');
  const providerSource = path.resolve('tests/fixtures/platform-providers/summary-reposition-provider.mjs');
  const fixtureProject = (JSON.parse(fs.readFileSync(path.join(root, '.agents', '.airc.json'), 'utf8')) as { project?: string }).project;
  fs.writeFileSync(statePath, JSON.stringify({ comments: [], nextId: 1, nextSequence: 1, writeCount: 0 }));
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), JSON.stringify({
    project: fixtureProject,
    platform: { type: 'trae', providers: { trae: { source: providerSource, config: { statePath, corruptSecondWrite: true } } } }
  }));
  const body = 'Delivery summary for finalization.';
  const options = {
    kind: 'summary' as const, agent: 'codex', cwd: root, body,
    summaryAuthorization: { sha256: createHash('sha256').update(body).digest('hex') }
  };
  try {
    const first = await syncPlatformComment('TASK-20260101-000001', options);
    assert.equal(first.status, 'applied', JSON.stringify(first));

    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      comments: Array<{ id: string; author: { name: string }; body: string; createdAt: string; updatedAt: string; createdSequence: number }>;
      nextId: number; nextSequence: number; writeCount: number;
    };
    state.comments.push({
      id: 'later-task-comment', author: { name: 'codex' },
      body: `<!-- sync-issue:TASK-20260101-000001:task -->\nTask snapshot`,
      createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T00:00:00.000Z',
      createdSequence: state.nextSequence++
    });
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const repositioned = await syncPlatformComment('TASK-20260101-000001', options);
    assert.equal(repositioned.status, 'blocked');
    assert.equal(repositioned.error?.code, 'SUMMARY_BODY_READBACK_FAILED');
    const finalState = JSON.parse(fs.readFileSync(statePath, 'utf8')) as typeof state;
    const summaries = finalState.comments.filter((comment) => comment.body.startsWith(`<!-- sync-issue:TASK-20260101-000001:summary -->`));
    assert.equal(summaries.length, 1);
    assert.match(summaries[0]!.body, /corrupted$/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('artifact layout change checks all stale owners before writing', async () => {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const comments = [1, 2].map((part) => ({ id: part, body: `${MARKERS.artifactChunk(taskId, 'analysis', part, 2)}\nold`, user: { login: 'author-a' } }));
  const client = {
    version: () => ({ ok: true, value: '2.72.0' }),
    json(args: string[]) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'author-b' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      throw new Error('artifact layout must not be partially written');
    },
    text() { throw new Error('artifact layout must not be partially deleted'); }
  } as unknown as GitHubClient;
  const before = structuredClone(comments);
  const result = await syncPlatformComment(taskId, { kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client });
  assert.equal(result.status, 'blocked');
  assert.equal(result.error?.code, 'COMMENT_OWNER_CONFLICT');
  assert.deepEqual(comments, before);
});

void test('artifact sync isolates sibling stems and becomes a no-op on replay', async () => {
  const root = syncFixture();
  const siblingBody = `${MARKERS.artifact('TASK-20260101-000001', 'analysis-r2')}\nexisting sibling`;
  const comments = [{ id: 20, body: siblingBody, user: { login: 'codex' } }];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({ id: 21, body, user: { login: 'codex' } });
        return { ok: true, value: { id: 21 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('delete must not be attempted'); }
  } as unknown as GitHubClient;

  const options = { kind: 'artifact' as const, artifact: 'analysis.md', agent: 'codex', cwd: root, client };
  const first = await syncPlatformComment('TASK-20260101-000001', options);
  assert.equal(first.status, 'applied');
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[0], { id: 20, body: siblingBody, user: { login: 'codex' } });

  const second = await syncPlatformComment('TASK-20260101-000001', options);
  assert.equal(second.status, 'no-op');
  assert.equal(comments.length, 2);
  assert.deepEqual(comments[0], { id: 20, body: siblingBody, user: { login: 'codex' } });
});

void test('artifact backfill creates a missing comment with a timeline hint', async () => {
  const root = syncFixture();
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('POST')) {
        const body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        comments.push({ id: 30, body, user: { login: 'codex' } });
        return { ok: true, value: { id: 30 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('delete must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client, backfill: true
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.changed, true);
  assert.deepEqual(result.comment?.ids, [30]);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!.body, /## 需求分析（Round 1）\n\n> 历史产物补发\n/);
});

void test('artifact backfill preserves an existing normal comment without remote writes', async () => {
  const root = syncFixture();
  const marker = MARKERS.artifact('TASK-20260101-000001', 'analysis');
  const comments = [{ id: 31, body: `${marker}\nexisting normal-stage body`, user: { login: 'codex' } }];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[]) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      throw new Error('write must not be attempted');
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client, backfill: true
  });
  assert.equal(result.status, 'no-op');
  assert.equal(result.changed, false);
  assert.deepEqual(result.comment, { kind: 'artifact', marker, ids: [31], parts: 1 });
  assert.equal(result.operations?.every((operation) => operation.status === 'no-op'), true);
});

void test('artifact backfill preserves an existing valid chunk set without remote writes', async () => {
  const root = syncFixture();
  const comments = [
    { id: 32, body: `${MARKERS.artifactChunk('TASK-20260101-000001', 'analysis', 1, 2)}\nold part 1`, user: { login: 'codex' } },
    { id: 33, body: `${MARKERS.artifactChunk('TASK-20260101-000001', 'analysis', 2, 2)}\nold part 2`, user: { login: 'codex' } }
  ];
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[]) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      throw new Error('write must not be attempted');
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client, backfill: true
  });
  assert.equal(result.status, 'no-op');
  assert.equal(result.changed, false);
  assert.deepEqual(result.comment?.ids, [32, 33]);
  assert.equal(result.comment?.parts, 2);
});

void test('normal artifact sync still updates an existing comment when content changes', async () => {
  const root = syncFixture();
  const marker = MARKERS.artifact('TASK-20260101-000001', 'analysis');
  const comments = [{ id: 34, body: `${marker}\nstale body`, user: { login: 'codex' } }];
  let patchCount = 0;
  let viewer = 'codex';
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[], options?: { input?: string }) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: { triage: true } } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: viewer } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [comments] };
      if (args.includes('PATCH')) {
        patchCount += 1;
        comments[0]!.body = (JSON.parse(options?.input || '{}') as Pick<RemoteComment, 'body'>).body;
        return { ok: true, value: { id: 34 } };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    },
    text() { throw new Error('delete must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'applied');
  assert.equal(result.changed, true);
  assert.equal(patchCount, 1);
  assert.match(comments[0]!.body, /# Analysis/);
  fs.appendFileSync(path.join(taskWorkspaceRoot(root), 'active', 'TASK-20260101-000001', 'task.md'), '\n## Activity Log\n\n- 2026-01-01 10:01:00+08:00 — **Analyze Task** by codex — Analysis completed → analysis.md\n');
  const options = { kind: 'artifact' as const, artifact: 'analysis.md', agent: 'codex', cwd: root, client };
  assert.equal((await syncPlatformComment('TASK-20260101-000001', options)).status, 'applied');
  assert.equal(patchCount, 2);
  assert.equal(parseActivityRecoveryMetadata(comments[0]!.body)?.entries[0]?.note, 'Analysis completed → analysis.md');
  assert.equal((await syncPlatformComment('TASK-20260101-000001', options)).status, 'no-op');
  const old = structuredClone(comments[0]);
  viewer = 'author-b';
  const replay = await syncPlatformComment('TASK-20260101-000001', { ...options, agent: 'antigravity' });
  assert.equal(replay.status, 'blocked', JSON.stringify(replay));
  assert.equal(replay.error?.code, 'COMMENT_OWNER_CONFLICT');
  assert.equal(patchCount, 2);
  assert.deepEqual(comments, [old]);
});

void test('artifact sync refuses duplicate base markers without writing', async () => {
  const root = syncFixture();
  const marker = MARKERS.artifact('TASK-20260101-000001', 'analysis');
  const client = {
    version() { return { ok: true, value: '2.72.0' }; },
    json(args: string[]) {
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return { ok: true, value: { full_name: 'acme/widgets', permissions: {} } };
      if (args[1] === 'graphql') return { ok: true, value: { data: { viewer: { login: 'codex' } } } };
      if (endpoint.endsWith('/comments?per_page=100')) return { ok: true, value: [[
        { id: 1, body: `${marker}\na`, user: { login: 'codex' } },
        { id: 2, body: `${marker}\nb`, user: { login: 'codex' } }
      ]] };
      throw new Error('write must not be attempted');
    },
    text() { throw new Error('write must not be attempted'); }
  } as unknown as GitHubClient;

  const result = await syncPlatformComment('TASK-20260101-000001', {
    kind: 'artifact', artifact: 'analysis.md', agent: 'codex', cwd: root, client
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'COMMENT_MARKER_CONFLICT');
});

function taskRecoveryFixture() {
  const root = syncFixture();
  const taskId = 'TASK-20260101-000001';
  const taskDir = path.join(taskWorkspaceRoot(root), 'active', taskId);
  const taskPath = path.join(taskDir, 'task.md');
  const comments: Array<{ id: number; body: string; user: { login: string } }> = [];
  const reviews: Array<{ id: number; commit_id: string; body: string; html_url: string }> = [];
  const patchOutcomes: Array<'not-started' | 'lost' | 'eperm' | 'success' | 'rejected'> = [];
  let lostPost = false;
  let patchCalls = 0;
  let postCalls = 0;
  let listCalls = 0;
  let onList: (() => void) | undefined;
  let onVersion: (() => void) | undefined;
  const json = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: '' });
  const patchComment = (input: string | undefined) => {
    patchCalls += 1;
    const outcome = patchOutcomes.shift();
    if (outcome === 'not-started' || outcome === 'eperm') return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn failed'), { code: 'EPERM' }) };
    if (outcome === 'rejected') return { status: 1, stdout: '', stderr: 'HTTP 403' };
    if (outcome === 'lost') {
      comments[0]!.body = (JSON.parse(input!) as { body: string }).body;
      return { status: 1, stdout: '', stderr: 'ECONNRESET' };
    }
    if (outcome === 'success') { comments[0]!.body = (JSON.parse(input!) as { body: string }).body; return json({ id: 10 }); }
    throw new Error('unexpected PATCH');
  };
  const client = createGitHubClient({
    retryDelaysMs: [0, 0], sleep() {},
    runner(args, options) {
      if (args[0] === '--version') {
        onVersion?.();
        return { status: 0, stdout: 'gh version 2.72.0\n', stderr: '' };
      }
      const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';
      if (endpoint === 'repos/acme/widgets') return json({ full_name: 'acme/widgets', permissions: { triage: true, push: true } });
      if (args[1] === 'graphql') return json({ data: { viewer: { login: 'codex' } } });
      if (endpoint.endsWith('/comments?per_page=100')) {
        listCalls += 1;
        onList?.();
        return json([comments]);
      }
      if (endpoint.includes('/pulls/42/reviews') && !args.includes('POST')) return json([reviews]);
      if (endpoint.includes('/pulls/42/reviews') && args.includes('POST')) {
        const body = JSON.parse(options.input!) as { body: string; commit_id: string; event: string };
        reviews.push({ id: 30, commit_id: body.commit_id, body: body.body, html_url: 'https://github.com/acme/widgets/pull/42#r30' });
        assert.equal(body.event, 'COMMENT');
        return json({ id: 30 });
      }
      if (args.includes('POST')) {
        postCalls += 1;
        comments.push({ id: 10, body: (JSON.parse(options.input!) as { body: string }).body, user: { login: 'codex' } });
        if (lostPost) return { status: 1, stdout: '', stderr: 'ECONNRESET' };
        return json({ id: 10 });
      }
      if (args.includes('PATCH')) return patchComment(options.input);
      throw new Error(`unexpected request: ${args.join(' ')}`);
    }
  });
  const sync = (extra: { taskProjection?: { content: string; sha256: string } } = {}) => syncPlatformComment(taskId, { kind: 'task', agent: 'codex', cwd: root, client, ...extra });
  return { root, taskId, taskDir, taskPath, comments, reviews, patchOutcomes, client, sync,
    losePost: () => { lostPost = true; }, changeOnList: (fn: () => void) => { onList = fn; },
    changeOnVersion: (fn: () => void) => { onVersion = fn; },
    counts: () => ({ patchCalls, postCalls, listCalls }) };
}

void test('task-comment readback preserves unknown when the prepared projection changes', async () => {
  const f = taskRecoveryFixture();
  assert.equal((await f.sync()).status, 'applied');
  const previousTask = fs.readFileSync(f.taskPath, 'utf8');
  const previousBody = f.comments[0]!.body;
  fs.appendFileSync(f.taskPath, '\n## Requirement\nChanged.\n');
  f.patchOutcomes.push('lost', 'eperm');
  assert.equal((await f.sync()).status, 'failed');
  f.comments[0]!.body = previousBody;
  const before = readPlatformOperationJournal(f.taskId, f.root).operations;
  const unknown = before.at(-1)!;
  assert.equal(unknown.state, 'unknown');
  const writesBefore = f.counts();
  assert.equal(writesBefore.patchCalls, 2);
  const mismatch = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1 });
  assert.equal(mismatch.status, 'blocked');
  assert.deepEqual(readPlatformOperationJournal(f.taskId, f.root).operations, before);
  assert.equal(f.counts().patchCalls, writesBefore.patchCalls);
  f.changeOnVersion(() => { fs.writeFileSync(f.taskPath, previousTask); });
  const recovery = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1 });
  assert.equal(recovery.status, 'blocked');
  assert.deepEqual(recovery.pending, [unknown.id]);
  assert.deepEqual(readPlatformOperationJournal(f.taskId, f.root).operations, before);
  assert.equal(f.counts().patchCalls, writesBefore.patchCalls);
  assert.equal(f.counts().postCalls, writesBefore.postCalls);
});

void test('task-comment target readback preserves history and permits a real COMMENT', async () => {
  const f = taskRecoveryFixture();
  f.losePost();
  assert.equal((await f.sync()).status, 'blocked');
  const original = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
  const listBefore = f.counts().listCalls;
  const resumed = await f.sync();
  assert.equal(resumed.status, 'no-op');
  assert.deepEqual(resumed.comment?.ids, [10]);
  assert.equal(f.counts().listCalls, listBefore + 1);
  const settled = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
  assert.equal(settled.state, 'succeeded');
  assert.equal(settled.id, original.id);
  assert.equal(settled.attempts, original.attempts);
  assert.equal(settled.lastCode, original.lastCode);
  assert.equal(f.counts().postCalls, 1);
  fs.appendFileSync(f.taskPath, '\n## Requirement\nChanged.\n');
  f.patchOutcomes.push('lost', 'eperm');
  const failed = await f.sync();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.code, 'PLATFORM_REQUEST_FAILED');
  assert.equal(failed.error?.retryable, undefined);
  const nextUnknown = readPlatformOperationJournal(f.taskId, f.root).operations.at(-1)!;
  assert.equal(nextUnknown.state, 'unknown');
  const body = '## Findings\n- task scoped';
  fs.writeFileSync(path.join(f.taskDir, 'pr-review.md'), '# Review\n\n**Body file**: `pr-review-body.md`\n');
  fs.writeFileSync(path.join(f.taskDir, 'pr-review-body.md'), `${body}\n`);
  const review = await publishPrReview({ cwd: f.root, client: f.client, agent: 'codex', prNumber: 42,
    identity: { scope: f.taskId, round: 1, commitSha: 'a'.repeat(40) }, event: 'COMMENT', body, recoveryArtifact: 'pr-review.md' });
  assert.equal(review.status, 'applied');
  assert.equal(f.reviews.length, 1);
  const operations = readPlatformOperationJournal(f.taskId, f.root).operations;
  assert.equal(operations.find((item) => item.id === nextUnknown.id)?.state, 'succeeded');
  assert.equal(operations.at(-1)?.kind, 'pull-request-review');
});

void test('task-comment readback blocks when the current actor owns multiple markers', async () => {
  const f = taskRecoveryFixture();
  f.losePost();
  assert.equal((await f.sync()).status, 'blocked');
  const original = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
  const body = f.comments[0]!.body;
  f.comments.push({ id: 11, body, user: { login: 'other' } }, { id: 12, body, user: { login: 'codex' } });
  const result = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1 });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(readPlatformOperationJournal(f.taskId, f.root).operations[0], original);
  assert.equal(f.counts().postCalls, 1);
});

void test('task-comment ordinary recovery retains failed when its runner again does not start', async () => {
  const f = taskRecoveryFixture();
  assert.equal((await f.sync()).status, 'applied');
  fs.appendFileSync(f.taskPath, '\n## Requirement\nChanged.\n');
  f.patchOutcomes.push('not-started', 'not-started', 'success');
  const first = await f.sync();
  assert.equal(first.error?.retryable, true);
  const before = readPlatformOperationJournal(f.taskId, f.root).operations.at(-1)!;
  assert.equal(before.state, 'failed');
  const failure = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1 });
  assert.equal(failure.status, 'blocked');
  const after = readPlatformOperationJournal(f.taskId, f.root).operations.at(-1)!;
  assert.equal(after.id, before.id);
  assert.equal(after.state, 'failed');
  assert.equal(after.attempts, before.attempts + 1);
  const recovered = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1 });
  assert.equal(recovered.status, 'applied');
  assert.equal(f.counts().patchCalls, 3);
});

void test('task-comment definite provider rejection remains failed without automatic replay', async () => {
  const f = taskRecoveryFixture();
  assert.equal((await f.sync()).status, 'applied');
  fs.appendFileSync(f.taskPath, '\n## Requirement\nChanged.\n');
  f.patchOutcomes.push('rejected');
  const failed = await f.sync();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.retryable, false);
  assert.equal(readPlatformOperationJournal(f.taskId, f.root).operations.at(-1)!.state, 'failed');
  const recovered = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 3 });
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.error?.retryable, false);
  assert.equal((await f.sync()).error?.retryable, false);
  assert.equal(f.counts().patchCalls, 1);
});

void test('task-comment binds the queued operation to the actual explicit projection', async () => {
  const f = taskRecoveryFixture();
  f.losePost();
  const content = `${fs.readFileSync(f.taskPath, 'utf8')}\n## Explicit projection\nValue.\n`;
  const sha256 = createHash('sha256').update(content).digest('hex');
  assert.equal((await f.sync({ taskProjection: { content, sha256 } })).status, 'blocked');
  const operation = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
  assert.equal(operation.expectedDigest, sha256);
  assert.equal(operation.state, 'unknown');
});

void test('task-comment recovery retains a side queue and blocks an active pending operation', async () => {
  const f = taskRecoveryFixture();
  f.losePost();
  assert.equal((await f.sync()).status, 'blocked');
  const original = readPlatformOperationJournal(f.taskId, f.root).operations[0]!;
  let queuedId = '';
  f.changeOnList(() => {
    if (queuedId) return;
    queuedId = recordPlatformOperation({ taskRef: f.taskId, cwd: f.root, kind: 'artifact-comment', target: 'later.md',
      expectedDigest: 'b'.repeat(64), dependency: 'deferred', state: 'queued' }).id;
  });
  const recovery = await recoverPlatformOperations(f.taskId, 'deferred', { agent: 'codex', cwd: f.root, client: f.client, attempts: 1, limit: 1 });
  assert.equal(recovery.status, 'blocked');
  assert.deepEqual(recovery.recovered, [original.id]);
  assert.equal(readPlatformOperationJournal(f.taskId, f.root).operations.find((item) => item.id === queuedId)?.state, 'queued');

  const other = taskRecoveryFixture();
  const inspected = inspectPlatformCommentOperation(other.taskId, { kind: 'task', agent: 'codex', cwd: other.root })!;
  const pending = recordPlatformOperation({ taskRef: other.taskId, cwd: other.root, ...inspected, dependency: 'deferred', state: 'pending' });
  const blocked = await recoverPlatformOperations(other.taskId, 'deferred', { agent: 'codex', cwd: other.root, client: other.client, attempts: 1 });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(readPlatformOperationJournal(other.taskId, other.root).operations[0], pending);
  assert.equal(other.counts().listCalls, 0);
});
