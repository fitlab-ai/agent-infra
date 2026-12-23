import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkLock } from '../check-lock-consistency.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const npmCli = process.env.npm_execpath;
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function fixture(t, project) {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'lock-check-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = path.join(root, project);
  for (const file of ['package.json', 'package-lock.json']) cpSync(path.join(source, file), path.join(temp, file));
  return temp;
}

for (const project of ['', 'tools/eslint']) {
  test(`checks ${project || 'root'} without changing source files or platform metadata`, (t) => {
    const directory = fixture(t, project);
    const files = ['package.json', 'package-lock.json'].map((name) => path.join(directory, name));
    const before = files.map(digest);
    const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cache') });
    assert.equal(result.status, 'consistent', result.message);
    assert.deepEqual(files.map(digest), before);
  });

  test(`reports orphan in ${project || 'root'} lock`, (t) => {
    const directory = fixture(t, project);
    const file = path.join(directory, 'package-lock.json');
    const lock = JSON.parse(readFileSync(file, 'utf8'));
    lock.packages['node_modules/synthetic-orphan-for-validation'] = { version: '1.0.0', dev: true };
    writeFileSync(file, JSON.stringify(lock));
    const before = digest(file);
    const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cache') });
    assert.equal(result.status, 'different', result.message);
    assert.ok(result.differences.some((entry) => entry.includes('synthetic-orphan-for-validation')));
    assert.equal(digest(file), before);
  });

  test(`reports manifest and lock mismatch in ${project || 'root'}`, (t) => {
    const directory = fixture(t, project);
    const file = path.join(directory, 'package.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const section = manifest.dependencies ? 'dependencies' : 'devDependencies';
    const removed = Object.keys(manifest[section])[0];
    delete manifest[section][removed];
    writeFileSync(file, JSON.stringify(manifest));
    const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cache') });
    assert.equal(result.status, 'different', result.message);
    assert.ok(result.differences.some((entry) => entry.includes(removed)), removed);
  });
}

test('reports npm resolution failure as an incomplete check', (t) => {
  const directory = fixture(t, '');
  const file = path.join(directory, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.dependencies['synthetic-missing-cache-for-lock-test'] = '1.0.0';
  writeFileSync(file, JSON.stringify(manifest));
  const result = checkLock(directory, { npmCli, cache: path.join(directory, 'empty-cache') });
  assert.equal(result.status, 'error');
  assert.match(result.message, /ENOTCACHED/);
});

test('reports invalid lock data as an incomplete check', (t) => {
  const directory = fixture(t, '');
  writeFileSync(path.join(directory, 'package-lock.json'), '{invalid');
  const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cache') });
  assert.equal(result.status, 'error');
  assert.match(result.message, /JSON|property|position/i);
});

test('rejects a different npm version before resolving', (t) => {
  const directory = fixture(t, '');
  const fakeNpm = path.join(directory, 'npm-version.cjs');
  writeFileSync(fakeNpm, "console.log('10.9.2');\n");
  const result = checkLock(directory, { npmCli: fakeNpm });
  assert.equal(result.status, 'error');
  assert.match(result.message, /11\.21\.3/);
});

test('ignores inherited npm omit settings when checking optional packages', (t) => {
  const directory = fixture(t, 'tools/eslint');
  const previous = process.env.npm_config_omit;
  process.env.npm_config_omit = 'optional';
  t.after(() => {
    if (previous === undefined) delete process.env.npm_config_omit;
    else process.env.npm_config_omit = previous;
  });
  const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cache') });
  assert.equal(result.status, 'consistent', result.message);
});
