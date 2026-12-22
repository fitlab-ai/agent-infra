import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectHomebrewChannel, inspectNpmChannel } from '../../../lib/release/channels.ts';

void test('npm inspector distinguishes published, missing, and blocked', async () => {
  assert.equal((await inspectNpmChannel('pkg', '1.0.0', () => (Promise.resolve({ ok: true, status: 200, json: () => (Promise.resolve({ version: '1.0.0' })), text: () => Promise.resolve('') })))).published, true);
  assert.equal((await inspectNpmChannel('pkg', '1.0.0', () => (Promise.resolve({ ok: false, status: 404, json: () => (Promise.resolve({})), text: () => Promise.resolve('') })))).published, false);
  assert.equal((await inspectNpmChannel('pkg', '1.0.0', () => { return Promise.reject(new Error('offline')); })).status, 'blocked');
});

void test('Homebrew inspector requires the target npm tarball and a bottle block', async () => {
  const inspect = (formula: string) => inspectHomebrewChannel(
    'https://example/formula.rb',
    '1.2.3',
    () => (Promise.resolve({ ok: true, status: 200, json: () => (Promise.resolve({})), text: () => Promise.resolve(formula) }))
  );
  assert.equal((await inspect(`
    url "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.3.tgz"
    bottle do
    end
  `)).published, true);
  assert.equal((await inspect('version "1.2.3"')).published, false);
  assert.equal((await inspect(`
    url "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.2.tgz"
    bottle do
    end
  `)).published, false);
  assert.equal((await inspect(`
    url "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.3.tgz"
    # bottle do
  `)).published, false);
});

void test('Homebrew inspector preserves missing and blocked channel states', async () => {
  assert.equal((await inspectHomebrewChannel('x', '1.2.3', () => (Promise.resolve({ ok: false, status: 404, json: () => (Promise.resolve({})), text: () => Promise.resolve('') })))).published, false);
  assert.equal((await inspectHomebrewChannel('x', '1.2.3', () => { return Promise.reject(new Error('offline')); })).published, null);
});
