import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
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

test('detects a missing optional package with cold and warmed metadata caches', async (t) => {
  const directories = [fixture(t, ''), fixture(t, 'tools/eslint')];
  const server = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const pkg = { name: 'is-number', version: '7.0.0', dist: {
      tarball: 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz',
      integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng=='
    }};
    http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: pkg } }));
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => server.kill());
  const [data] = await once(server.stdout, 'data');
  const registry = `http://127.0.0.1:${String(data).trim()}/`;
  const warmCache = path.join(directories[0], 'warm-cache');
  const warm = spawnSync(process.execPath, [npmCli, 'view', 'is-number@7.0.0', 'version', '--registry', registry, '--cache', warmCache], { encoding: 'utf8' });
  assert.equal(warm.status, 0, warm.stderr);
  for (const directory of directories) {
    const manifestFile = path.join(directory, 'package.json');
    const lockFile = path.join(directory, 'package-lock.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
    (manifest.optionalDependencies ||= {})['is-number'] = '7.0.0';
    (lock.packages[''].optionalDependencies ||= {})['is-number'] = '7.0.0';
    writeFileSync(manifestFile, JSON.stringify(manifest));
    writeFileSync(lockFile, JSON.stringify(lock));
    const before = [manifestFile, lockFile].map(digest);
    for (const [cache, expected] of [[path.join(directory, 'cold-cache'), 'error'], [warmCache, 'different']]) {
      const result = checkLock(directory, { npmCli, cache, registry });
      assert.equal(result.status, expected, result.message);
      assert.match(result.message || result.differences.join('\n'), /is-number/);
    }
    assert.deepEqual([manifestFile, lockFile].map(digest), before);
  }
});

test('detects missing cross-platform optional package with a cold cache', (t) => {
  for (const project of ['', 'tools/eslint']) {
    const directory = fixture(t, project);
    const lockFile = path.join(directory, 'package-lock.json');
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
    const missing = Object.keys(lock.packages).find((key) => lock.packages[key].optional && lock.packages[key].os);
    delete lock.packages[missing];
    writeFileSync(lockFile, JSON.stringify(lock));
    const result = checkLock(directory, { npmCli, cache: path.join(directory, 'cold-cache') });
    assert.notEqual(result.status, 'consistent', result.message);
    assert.ok((result.message || result.differences.join('\n')).includes(missing.replace('node_modules/', '')));
  }
});
