import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { onPlatforms } from '../../helpers/platform.ts';
import {
  acquireSandboxResourceLock,
  probeNativeLockCapability,
  resolveSandboxLockNamespace,
} from '../../../lib/sandbox/control/native-file-lock.ts';
import { createTempDir } from '../../helpers.ts';

test('native lock namespace is stable and outside the carrier tree', (t) => {
  const home = createTempDir('sandbox-lock-home-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const domain = 'a'.repeat(64);
  const first = resolveSandboxLockNamespace('native:' + 'b'.repeat(64), { home, lockDomain: domain });
  const second = resolveSandboxLockNamespace('native:' + 'b'.repeat(64), { home, lockDomain: domain });

  assert.equal(first.lockPath, second.lockPath);
  assert.equal(first.lockPath.startsWith(path.join(home, '.agent-infra', 'sandbox-locks')), true);
});

test('native lock serializes same-carrier contenders and retains the lock object', (t) => {
  const capability = probeNativeLockCapability();
  assert.equal(capability.supported, true, capability.reason);
  const home = createTempDir('sandbox-lock-contend-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const carrier = `native:${'c'.repeat(64)}`;
  const first = acquireSandboxResourceLock(carrier, { home, lockDomain: 'd'.repeat(64) });
  try {
    assert.throws(() => acquireSandboxResourceLock(carrier, { home, lockDomain: 'd'.repeat(64) }), /SANDBOX_LOCK_BUSY/);
  } finally {
    first.release();
  }
  assert.doesNotThrow(() => first.release());
  assert.equal(fs.existsSync(first.path), true);
  const second = acquireSandboxResourceLock(carrier, { home, lockDomain: 'd'.repeat(64) });
  second.release();
});

test('native lock capability reports the platform locking primitive', () => {
  const capability = probeNativeLockCapability();
  assert.equal(capability.supported, true, capability.reason);
  assert.equal(capability.primitive,
    process.platform === 'win32' ? 'LockFileEx' : process.platform === 'linux' ? 'F_OFD_SETLK' : 'flock');
  assert.deepEqual(capability, { supported: true, primitive: capability.primitive });
});

test('native lock preserves a replacement file during acquisition', onPlatforms('darwin', 'linux'), (t) => {
  const home = createTempDir('sandbox-lock-mode-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lockPath = resolveSandboxLockNamespace('descriptor-mode', { home }).lockPath;
  const movedPath = `${lockPath}.moved`;
  const open = fs.openSync;
  let replaced = false;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args);
    if (args[0] === lockPath && !replaced) {
      replaced = true;
      fs.renameSync(lockPath, movedPath);
      fs.writeFileSync(lockPath, 'replacement', { mode: 0o644 });
    }
    return fd;
  });
  assert.throws(() => acquireSandboxResourceLock('descriptor-mode', { home }), /SANDBOX_LOCK_UNSUPPORTED/);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'replacement');
  assert.equal(fs.statSync(lockPath).mode & 0o777, 0o644);
  assert.equal(fs.statSync(movedPath).mode & 0o777, 0o600);
});

test('lock namespace rejects existing non-directories and symbolic links', onPlatforms('darwin', 'linux'), (t) => {
  for (const kind of ['file', 'symlink'] as const) {
    const home = createTempDir('sandbox-lock-invalid-');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const entry = path.join(home, '.agent-infra');
    if (kind === 'file') fs.writeFileSync(entry, 'file');
    else fs.symlinkSync(home, entry, 'dir');
    assert.throws(() => resolveSandboxLockNamespace('resource', { home }), /lock namespace contains a link or non-directory/);
  }
});

test('lock namespace rejects an existing directory with a different owner', onPlatforms('darwin', 'linux'), (t) => {
  const home = createTempDir('sandbox-lock-owner-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const entry = path.join(home, '.agent-infra');
  fs.mkdirSync(entry);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', ((file: fs.PathLike) => {
    const stat = lstat(file);
    return file === entry ? Object.assign(stat, { uid: process.getuid!() + 1 }) : stat;
  }) as typeof fs.lstatSync);
  assert.throws(() => resolveSandboxLockNamespace('resource', { home }), /lock namespace owner mismatch/);
});

test('lock namespace checks a concurrently created entry and preserves mkdir errors', (t) => {
  for (const kind of ['directory', 'file', 'error'] as const) {
    const home = createTempDir('sandbox-lock-race-');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const entry = path.join(home, '.agent-infra');
    const mkdir = fs.mkdirSync;
    const failure = Object.assign(new Error('mkdir denied'), { code: 'EACCES' });
    const mock = t.mock.method(fs, 'mkdirSync', ((dir: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
      if (dir === entry) {
        if (kind === 'error') throw failure;
        if (kind === 'directory') mkdir(entry);
        else fs.writeFileSync(entry, 'file');
        throw Object.assign(new Error('already exists'), { code: 'EEXIST' });
      }
      return mkdir(dir, options as fs.MakeDirectoryOptions);
    }) as typeof fs.mkdirSync);
    try {
      if (kind === 'directory') {
        const namespace = resolveSandboxLockNamespace('resource', { home });
        assert.equal(fs.statSync(namespace.domainDirectory).isDirectory(), true);
        if (process.platform !== 'win32') assert.equal(fs.statSync(entry).mode & 0o777, 0o700);
      } else if (kind === 'file') {
        assert.throws(() => resolveSandboxLockNamespace('resource', { home }), /lock namespace contains a link or non-directory/);
      } else {
        assert.throws(() => resolveSandboxLockNamespace('resource', { home }), (error) => error === failure);
      }
    } finally {
      mock.mock.restore();
    }
  }
});


test('lock namespace rejects a symbolic link created during mkdir', onPlatforms('darwin', 'linux'), (t) => {
  const home = createTempDir('sandbox-lock-race-link-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const entry = path.join(home, '.agent-infra');
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', ((dir: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
    if (dir === entry) {
      fs.symlinkSync(home, entry, 'dir');
      throw Object.assign(new Error('already exists'), { code: 'EEXIST' });
    }
    return mkdir(dir, options as fs.MakeDirectoryOptions);
  }) as typeof fs.mkdirSync);
  assert.throws(() => resolveSandboxLockNamespace('resource', { home }), /lock namespace contains a link or non-directory/);
});

test('lock namespace rejects a real path outside home', (t) => {
  const home = createTempDir('sandbox-lock-realpath-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const lockRoot = path.join(home, '.agent-infra', 'sandbox-locks');
  const realpath = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', ((target: fs.PathLike, options?: unknown) => {
    if (target === lockRoot) return path.parse(home).root;
    return realpath(target, options as BufferEncoding);
  }) as typeof fs.realpathSync.native);
  assert.throws(() => resolveSandboxLockNamespace('resource', { home }), /lock namespace realpath escapes the user home/);
});
