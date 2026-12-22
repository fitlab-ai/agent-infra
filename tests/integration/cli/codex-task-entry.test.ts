import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createTempDir, onPlatforms } from '../../helpers.ts';

void test('managed shell entry preserves arguments and only prepends the two authorized paths', onPlatforms('linux', 'darwin'), () => {
  const root = createTempDir('codex-task-entry-');
  try {
    const helper = path.join(root, 'authorize.cjs');
    const cli = path.join(root, 'codex');
    const entry = path.join(root, 'entry');
    fs.writeFileSync(helper, `if (!process.argv.includes('resume')) console.log('/active/task\\n/completed/task');\n`);
    fs.writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const source = fs.readFileSync('lib/sandbox/runtimes/codex-task-entry.sh', 'utf8')
      .replace('/usr/bin/node', quote(process.execPath))
      .replace('/usr/local/lib/agent-infra/codex-entry/authorize.cjs', quote(helper))
      .replaceAll('/home/devuser/.npm-global/bin/codex', quote(cli));
    fs.writeFileSync(entry, source, { mode: 0o755 });
    const run = (...args: string[]) => spawnSync(entry, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    const created = run('--model', 'example');
    assert.equal(created.status, 0);
    assert.deepEqual(created.stdout.trim().split('\n'), ['--add-dir', '/active/task', '--add-dir', '/completed/task', '--model', 'example']);
    const resumed = run('resume', 'session-id');
    assert.equal(resumed.status, 0);
    assert.deepEqual(resumed.stdout.trim().split('\n'), ['resume', 'session-id']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
