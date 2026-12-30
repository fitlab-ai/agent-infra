import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';

import semver from 'semver';

import { createGitHubClient, MINIMUM_GITHUB_CLI_VERSION, parseIncludedResponse } from '../../../lib/platform/providers/github-client.ts';

void test('GitHub client reads the CLI version without shell parsing', () => {
  const calls: string[][] = [];
  const client = createGitHubClient({
    runner(args) {
      calls.push(args);
      return { status: 0, stdout: 'gh version 2.16.0 (2022-09-21)\n', stderr: '' };
    }
  });
  assert.deepEqual(client.version(), { ok: true, value: '2.16.0' });
  assert.deepEqual(calls, [['--version']]);
});

void test('GitHub client preserves argv and stdin without a shell', () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const client = createGitHubClient({
    runner(args, options) {
      calls.push({ args, input: options.input });
      return { status: 0, stdout: '{"ok":true}', stderr: '' };
    },
    retryDelaysMs: []
  });

  const body = 'space | `tick` $(never)\n下一行';
  const result = client.json(['api', 'repos/o/r/issues/1/comments', '--input', '-'], { input: body });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{
    args: ['api', 'repos/o/r/issues/1/comments', '--input', '-'],
    input: body
  }]);
});

void test('GitHub failure classification distinguishes auth, permission and transient failures', () => {
  const classify = (stderr: string) => {
    const result = createGitHubClient({
      runner() { return { status: 1, stdout: '', stderr }; },
      retryDelaysMs: []
    }).json(['api', 'user'], { method: 'POST' });
    assert.equal(result.ok, false);
    return result.ok ? null : result.error.code;
  };

  assert.equal(classify('HTTP 401: Bad credentials'), 'AUTH_REQUIRED');
  assert.equal(classify('HTTP 403: Resource not accessible'), 'PERMISSION_DENIED');
  assert.equal(classify('HTTP 429: rate limit'), 'NETWORK_TRANSIENT');
  assert.equal(classify('HTTP 422: validation failed'), 'PLATFORM_REQUEST_INVALID');
});

void test('GitHub failure diagnostics redact token-shaped credentials before classification', () => {
  const result = createGitHubClient({
    runner() {
      return { status: 1, stdout: '', stderr: 'Bearer ghp_example_secret token short-secret https://example.test/?access_token=url-secret' };
    },
    retryDelaysMs: []
  }).json(['api', 'user'], { method: 'POST' });
  assert.equal(result.ok, false);
  const failure = result.ok ? null : result.error;
  assert.ok(failure);
  assert.doesNotMatch(failure.message, /ghp_example_secret|short-secret|url-secret/);
  assert.match(failure.message, /Bearer \[REDACTED_TOKEN\]/);
  assert.match(failure.message, /token \[REDACTED_TOKEN\]/);
  assert.match(failure.message, /access_token=\[REDACTED\]/);
});

void test('GitHub failure classification rejects output overflow without replaying or echoing response bodies', () => {
  const error = Object.assign(new Error('spawnSync gh ENOBUFS'), { code: 'ENOBUFS' });
  const result = createGitHubClient({
    runner() { return { status: null, stdout: 'private-response-body'.repeat(100_000), stderr: '', error }; },
    retryDelaysMs: []
  }).json(['api', 'user'], { method: 'POST' });
  assert.equal(result.ok, false);
  const failure = result.ok ? null : result.error;
  assert.ok(failure);
  assert.equal(failure.code, 'PLATFORM_OUTPUT_TOO_LARGE');
  assert.equal(failure.message, 'GitHub CLI output exceeded the configured limit');
});

void test('GitHub client keeps request retry classification inside the client result boundary', () => {
  let attempts = 0;
  const result = createGitHubClient({
    runner() {
      attempts += 1;
      return { status: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' };
    },
    retryDelaysMs: []
  }).json(['api', 'user']);

  assert.deepEqual(result, {
    ok: false,
    error: { code: 'AUTH_REQUIRED', message: 'HTTP 401: Bad credentials' }
  });
  assert.equal(attempts, 1);
});

void test('GitHub client retries reads but does not blindly replay posts', () => {
  let attempts = 0;
  const client = createGitHubClient({
    runner() {
      attempts += 1;
      return attempts < 3
        ? { status: 1, stdout: '', stderr: 'HTTP 503: unavailable' }
        : { status: 0, stdout: '[]', stderr: '' };
    },
    retryDelaysMs: [0, 0],
    sleep() {}
  });
  assert.equal(client.json(['api', 'repos/o/r']).ok, true);
  assert.equal(attempts, 3);

  attempts = 0;
  const exhausted = createGitHubClient({
    runner() {
      attempts += 1;
      return { status: 1, stdout: '', stderr: 'HTTP 503: unavailable' };
    },
    retryDelaysMs: [0],
    sleep() {}
  }).json(['api', 'repos/o/r']);
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) assert.equal(exhausted.error.code, 'NETWORK_RETRY_EXHAUSTED');
  assert.equal(attempts, 2);

  attempts = 0;
  const post = client.json(['api', 'repos/o/r/issues/1/comments', '-X', 'POST'], { method: 'POST' });
  assert.equal(post.ok, false);
  assert.equal(attempts, 1);
});

void test('the declared gh floor covers every gh flag the platform layer uses', () => {
  // Registry of gh features the platform layer depends on, mapped to the gh release
  // that introduced them. Only register unconditional, must-pass dependencies here —
  // self-gated fallback paths (e.g. --allow-escape-sequences) must not be added, or
  // the floor will be tightened unnecessarily.
  const flagFloors: Record<string, string> = {
    '--slurp': '2.48.0',
    closingIssuesReferences: '2.72.0'
  };
  const dir = path.join(import.meta.dirname, '..', '..', '..', 'lib', 'platform');
  // github-client.ts declares the floor itself; scanning it would match its own annotation.
  const callers = fs.readdirSync(dir, { recursive: true }).filter((entry) => typeof entry === 'string' && entry.endsWith('.ts') && !entry.endsWith('github-client.ts')) as string[];
  assert.ok(callers.length > 0);
  for (const name of callers) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const [flag, floor] of Object.entries(flagFloors)) {
      if (!source.includes(flag)) continue;
      assert.ok(
        semver.gte(MINIMUM_GITHUB_CLI_VERSION, floor),
        `lib/platform/${name} uses '${flag}' (gh >= ${floor}) but the declared floor is ${MINIMUM_GITHUB_CLI_VERSION}`
      );
    }
  }
});

void test('metadata JSON boundary returns the final successful attempt and parses the final response block', () => {
  let attempts = 0;
  const client = createGitHubClient({
    runner() {
      attempts += 1;
      if (attempts === 1) return { status: 1, stdout: '', stderr: 'HTTP 503: unavailable' };
      return {
        status: 0,
        stdout: 'HTTP/2 302 Found\r\nDate: Thu, 20 Aug 2026 00:00:00 GMT\r\n\r\nHTTP/2 200 OK\r\nDate: Thu, 20 Aug 2026 00:00:01 GMT\r\nLink: <https://api.github.com/repos/o/r?page=2>; rel="next"\r\n\r\n[]',
        stderr: ''
      };
    },
    retryDelaysMs: [0],
    sleep() {}
  });
  const result = client.jsonWithMetadata?.(['api', 'repos/o/r']);
  assert.equal(result?.ok, true);
  if (result?.ok) {
    assert.equal(result.value.metadata.status, 200);
    assert.equal(result.value.metadata.date, 'Thu, 20 Aug 2026 00:00:01 GMT');
    assert.equal(result.value.metadata.links.length, 1);
  }
  assert.equal(attempts, 2);
  assert.deepEqual(parseIncludedResponse('HTTP/2 200 OK\r\n\r\n{}', ['api', 'repos/o/r'])?.value, {});
});

void test('a later spawn failure cannot prove that an earlier task-comment PATCH was not applied', () => {
  let calls = 0;
  const client = createGitHubClient({
    runner() {
      calls += 1;
      return calls === 1
        ? { status: 1, stdout: '', stderr: 'ECONNRESET' }
        : { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn failed'), { code: 'EPERM' }) };
    },
    retryDelaysMs: [0],
    sleep() {}
  });
  const result = client.json(['api', 'repos/o/r/issues/comments/1', '-X', 'PATCH'], {
    method: 'PATCH', taskCommentWrite: true
  });
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'PLATFORM_REQUEST_FAILED');
});
