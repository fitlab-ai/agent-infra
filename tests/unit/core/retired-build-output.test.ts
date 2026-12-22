import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onPlatforms } from '../../helpers.ts';
import { cleanRetiredBuildOutput } from '../../../scripts/retired-build-output.js';

void test('retired output cleanup preserves unrelated build output and is idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-output-'));
  try {
    for (const file of ['lib/run/index.js', 'lib/server/index.js', 'lib/sandbox/capture.js', 'lib/sandbox/capture.d.ts', 'lib/sandbox/control/server.js']) {
      const target = path.join(root, 'dist', file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file);
    }
    cleanRetiredBuildOutput(root);
    cleanRetiredBuildOutput(root);
    assert.equal(fs.readFileSync(path.join(root, 'dist/lib/sandbox/control/server.js'), 'utf8'), 'lib/sandbox/control/server.js');
    assert.deepEqual(fs.readdirSync(path.join(root, 'dist/lib/sandbox')), ['control']);
    assert.deepEqual(fs.readdirSync(path.join(root, 'dist/lib/run')), []);
    assert.deepEqual(fs.readdirSync(path.join(root, 'dist/lib/server')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('retired output cleanup rejects a symlinked output ancestor without touching its target', onPlatforms('linux', 'darwin'), () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-output-link-'));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-output-external-'));
  try {
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(external, 'sentinel'), 'keep');
    fs.symlinkSync(external, path.join(root, 'dist/lib'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => cleanRetiredBuildOutput(root));
    assert.equal(fs.readFileSync(path.join(external, 'sentinel'), 'utf8'), 'keep');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});
