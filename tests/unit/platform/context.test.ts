import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resolvePlatformContext } from '../../../lib/platform/context.ts';
import { createGitHubClient } from '../../../lib/platform/providers/github-client.ts';
import { parseGitHubRemote } from '../../../lib/platform/providers/github-provider.ts';
import { createTempDir } from '../../helpers.ts';

function contextClient(respond: (args: string[]) => unknown, version = '2.72.0') {
  return createGitHubClient({
    runner(args) {
      return {
        status: 0,
        stdout: args[0] === '--version' ? `gh version ${version}\n` : JSON.stringify(respond(args)),
        stderr: ''
      };
    }
  });
}

void test('GitHub remote parser accepts HTTPS and SCP-like remotes', () => {
  assert.equal(parseGitHubRemote('https://github.com/acme/widgets.git'), 'acme/widgets');
  assert.equal(parseGitHubRemote('git@github.com:acme/widgets.git'), 'acme/widgets');
  assert.equal(parseGitHubRemote('ssh://git@github.com/acme/widgets'), 'acme/widgets');
  assert.equal(parseGitHubRemote('https://gitlab.com/acme/widgets.git'), null);
});

void test('platform context resolves fork parent and separated capabilities', async () => {
  const root = createTempDir('platform-context-');
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), '{"platform":{"type":"github"}}');
  const requested: string[] = [];
  const result = await resolvePlatformContext({
    cwd: root,
    gitRemote: () => 'git@github.com:contributor/widgets.git',
    client: contextClient((args) => {
      requested.push(args.join(' '));
      if (args[1] === 'graphql') {
        return { data: { viewer: { login: 'contributor' } } };
      }
      if (args.at(-1) === 'repos/contributor/widgets') {
        return { fork: true, parent: { full_name: 'acme/widgets' } };
      }
      return { permissions: { pull: true, triage: true, push: false, admin: false } };
    })
  });
  assert.equal(result.status, 'degraded');
  assert.deepEqual(result.platform, {
    type: 'github', repository: 'acme/widgets', currentUser: 'contributor'
  });
  assert.deepEqual(result.capabilities, {
    authenticated: true, comment: true, triage: true, push: false, admin: false
  });
  assert.ok(requested.some((entry) => entry.endsWith('repos/acme/widgets')));
  assert.ok(requested.some((entry) => entry.startsWith('api graphql ')));
});

void test('platform context reports a fully resolved read-only probe as no-op', async () => {
  const result = await resolvePlatformContext({
    cwd: process.cwd(),
    platformType: 'github',
    gitRemote: () => 'https://github.com/acme/widgets.git',
    client: contextClient((args) => {
      if (args[1] === 'graphql') {
        return { data: { viewer: { login: 'maintainer' } } };
      }
      if (args.at(-1) === 'repos/acme/widgets') {
        return {
          full_name: 'acme/widgets', permissions: { triage: true, push: true, admin: true }
        };
      }
      throw new Error(`unexpected request: ${args.join(' ')}`);
    })
  });
  assert.equal(result.status, 'no-op');
  assert.equal(result.changed, false);
  assert.equal(result.error, null);
});

void test('GitHub platform rejects unsupported gh versions before API access', async () => {
  let apiCalls = 0;
  const result = await resolvePlatformContext({
    cwd: process.cwd(),
    platformType: 'github',
    gitRemote: () => 'https://github.com/acme/widgets.git',
    client: contextClient(() => {
      apiCalls += 1;
      return null;
    }, '2.15.0')
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'GH_CLI_VERSION_UNSUPPORTED');
  assert.equal(apiCalls, 0);
});

void test('non-GitHub platform does not probe gh', async () => {
  let versionCalls = 0;
  const result = await resolvePlatformContext({
    cwd: process.cwd(),
    platformType: 'custom',
    client: createGitHubClient({
      runner(args) {
        if (args[0] !== '--version') throw new Error('GitHub API must not be called');
        versionCalls += 1;
        return { status: 0, stdout: 'gh version 2.72.0\n', stderr: '' };
      }
    })
  });
  assert.equal(result.error?.code, 'PLATFORM_PROVIDER_SOURCE_MISSING');
  assert.equal(versionCalls, 0);
});

void test('platform context returns observable no-op for unsupported platform and missing remote', async () => {
  const root = createTempDir('platform-context-');
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), '{"platform":{"type":"custom"}}');
  assert.equal((await resolvePlatformContext({ cwd: root })).error?.code, 'PLATFORM_PROVIDER_SOURCE_MISSING');

  fs.writeFileSync(path.join(root, '.agents', '.airc.json'), '{"platform":{"type":"github"}}');
  const missing = await resolvePlatformContext({ cwd: root, gitRemote: () => null });
  assert.equal(missing.status, 'no-op');
  assert.equal(missing.error?.code, 'REMOTE_MISSING');
});

void test('platform context reports an unconfigured external provider as selected-source failure', async () => {
  const result = await resolvePlatformContext({ cwd: '/tmp/widgets', platformType: 'gitlab-test' });
  assert.equal(result.platform.type, 'gitlab-test');
  assert.equal(result.error?.code, 'PLATFORM_PROVIDER_SOURCE_MISSING');
});

void test('none platform resolves through the built-in no-op strategy without probing GitHub', async () => {
  const result = await resolvePlatformContext({
    cwd: '/tmp/widgets',
    platformType: 'none',
    client: createGitHubClient({
      runner() { throw new Error('GitHub client must not be probed'); }
    })
  });
  assert.equal(result.status, 'no-op');
  assert.equal(result.platform.type, 'none');
  assert.equal(result.platform.repository, null);
  assert.deepEqual(result.operations, [{
    name: 'resolve', status: 'no-op', reasonCode: 'PLATFORM_DISABLED'
  }]);
});
