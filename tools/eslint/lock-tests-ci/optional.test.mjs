import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkLock } from '../check-lock-consistency.mjs';

test('detects a missing cross-platform optional entry in the tool lock with a cold cache', (t) => {
  const source = fileURLToPath(new URL('../', import.meta.url));
  const directory = mkdtempSync(path.join(os.tmpdir(), 'lock-ci-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ['package.json', 'package-lock.json']) cpSync(path.join(source, file), path.join(directory, file));
  const file = path.join(directory, 'package-lock.json');
  const lock = JSON.parse(readFileSync(file, 'utf8'));
  const missing = 'node_modules/@oxc-parser/binding-android-arm-eabi';
  assert.ok(lock.packages[missing]);
  delete lock.packages[missing];
  writeFileSync(file, JSON.stringify(lock));
  const result = checkLock(directory, { npmCli: process.env.npm_execpath, cache: path.join(directory, 'cache'), verify: true });
  assert.notEqual(result.status, 'consistent');
  assert.match(result.message || result.differences.join('\n'), /binding-android-arm-eabi/);
});

test('root npm ci detects a missing cross-platform optional entry with a cold cache', (t) => {
  const source = fileURLToPath(new URL('../../../', import.meta.url));
  const directory = mkdtempSync(path.join(os.tmpdir(), 'lock-ci-root-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ['package.json', 'package-lock.json']) cpSync(path.join(source, file), path.join(directory, file));
  const file = path.join(directory, 'package-lock.json');
  const lock = JSON.parse(readFileSync(file, 'utf8'));
  const missing = 'node_modules/@lydell/node-pty-darwin-arm64';
  assert.ok(lock.packages[missing]);
  delete lock.packages[missing];
  writeFileSync(file, JSON.stringify(lock));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toLowerCase().startsWith('npm_config_')));
  env.npm_config_userconfig = path.join(directory, 'user.npmrc');
  env.npm_config_globalconfig = path.join(directory, 'global.npmrc');
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', path.join(directory, 'cache')], { cwd: directory, env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing: @lydell\/node-pty-darwin-arm64/);
});
