import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { createTempDir, filePath, gitSafeEnv, initIsolatedGitRepo } from "../../helpers.ts";

const checkScript = filePath(".git-hooks/check-large-files.cjs");
const oneMiB = 1024 * 1024;

function git(repositoryRoot: string, ...args: string[]) {
  const result = spawnSync("git", args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: gitSafeEnv()
  });
  assert.equal(result.status, 0, result.stderr);
}

function runCheck(repositoryRoot: string, script = checkScript) {
  return spawnSync(process.execPath, [script], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: gitSafeEnv()
  });
}

function withRepository(run: (repositoryRoot: string) => void) {
  const repositoryRoot = createTempDir("agent-infra-large-file-");
  try {
    initIsolatedGitRepo(repositoryRoot);
    run(repositoryRoot);
  } finally {
    fs.rmSync(repositoryRoot, { recursive: true, force: true });
  }
}

void test("large-file gate accepts staged blobs up to 1 MiB", () => {
  withRepository((repositoryRoot) => {
    fs.writeFileSync(path.join(repositoryRoot, "boundary.bin"), Buffer.alloc(oneMiB));
    git(repositoryRoot, "add", "boundary.bin");

    assert.equal(runCheck(repositoryRoot).status, 0);
  });
});

void test("large-file gate rejects staged blobs larger than 1 MiB", () => {
  withRepository((repositoryRoot) => {
    const relativePath = "large file.bin";
    fs.writeFileSync(path.join(repositoryRoot, relativePath), Buffer.alloc(oneMiB + 1));
    git(repositoryRoot, "add", relativePath);

    const result = runCheck(repositoryRoot);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /large file\.bin/);
    assert.match(result.stderr, /\.git-large-file-allowlist/);
  });
});

void test("large-file gate accepts exact allowlist entries", () => {
  withRepository((repositoryRoot) => {
    fs.writeFileSync(path.join(repositoryRoot, "large.bin"), Buffer.alloc(oneMiB + 1));
    fs.writeFileSync(path.join(repositoryRoot, ".git-large-file-allowlist"), "# Reviewed exception\nlarge.bin\n");
    git(repositoryRoot, "add", "large.bin", ".git-large-file-allowlist");

    assert.equal(runCheck(repositoryRoot).status, 0);
  });
});

void test("large-file gate measures the staged Git LFS pointer instead of the worktree file", () => {
  withRepository((repositoryRoot) => {
    const targetPath = path.join(repositoryRoot, "large.bin");
    fs.writeFileSync(
      targetPath,
      "version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 2097152\n"
    );
    git(repositoryRoot, "add", "large.bin");
    fs.writeFileSync(targetPath, Buffer.alloc(2 * oneMiB));

    assert.equal(runCheck(repositoryRoot).status, 0);
  });
});

void test("large-file gate ignores untracked large files", () => {
  withRepository((repositoryRoot) => {
    fs.writeFileSync(path.join(repositoryRoot, "untracked.bin"), Buffer.alloc(oneMiB + 1));

    assert.equal(runCheck(repositoryRoot).status, 0);
  });
});

for (const scriptPath of [".git-hooks/check-large-files.cjs", "templates/.git-hooks/check-large-files.cjs"]) {
  const script = filePath(scriptPath);

  void test(`${scriptPath} ignores an unstaged allowlist entry`, () => {
    withRepository((repositoryRoot) => {
      fs.writeFileSync(path.join(repositoryRoot, "large.bin"), Buffer.alloc(oneMiB + 1));
      fs.writeFileSync(path.join(repositoryRoot, ".git-large-file-allowlist"), "large.bin\n");
      git(repositoryRoot, "add", "large.bin");
      const result = runCheck(repositoryRoot, script);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /large\.bin/);
    });
  });

  void test(`${scriptPath} uses staged allowlist content after worktree changes`, () => {
    withRepository((repositoryRoot) => {
      const allowlist = path.join(repositoryRoot, ".git-large-file-allowlist");
      fs.writeFileSync(path.join(repositoryRoot, "large.bin"), Buffer.alloc(oneMiB + 1));
      fs.writeFileSync(allowlist, "# Reviewed\r\n\r\n large.bin \r\n");
      git(repositoryRoot, "add", "large.bin", ".git-large-file-allowlist");
      fs.writeFileSync(allowlist, "other.bin\n");
      assert.equal(runCheck(repositoryRoot, script).status, 0);
      fs.unlinkSync(allowlist);
      assert.equal(runCheck(repositoryRoot, script).status, 0);
    });
  });

  void test(`${scriptPath} rejects a staged deletion despite a worktree allowlist`, () => {
    withRepository((repositoryRoot) => {
      fs.writeFileSync(path.join(repositoryRoot, ".git-large-file-allowlist"), "large.bin\n");
      git(repositoryRoot, "add", ".git-large-file-allowlist");
      git(repositoryRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "-m", "Add allowlist");
      git(repositoryRoot, "rm", "--cached", "-f", ".git-large-file-allowlist");
      fs.writeFileSync(path.join(repositoryRoot, "large.bin"), Buffer.alloc(oneMiB + 1));
      git(repositoryRoot, "add", "large.bin");
      const staged = spawnSync("git", ["diff", "--cached", "--name-status"], {
        cwd: repositoryRoot, encoding: "utf8", env: gitSafeEnv()
      });
      assert.equal(staged.status, 0, staged.stderr);
      assert.match(staged.stdout, /^D\s+\.git-large-file-allowlist$/m);
      const result = runCheck(repositoryRoot, script);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /large\.bin/);
    });
  });

  void test(`${scriptPath} requires an exact staged allowlist path`, () => {
    withRepository((repositoryRoot) => {
      fs.writeFileSync(path.join(repositoryRoot, "large.bin"), Buffer.alloc(oneMiB + 1));
      fs.writeFileSync(path.join(repositoryRoot, ".git-large-file-allowlist"), "large.bin.extra\n");
      git(repositoryRoot, "add", "large.bin", ".git-large-file-allowlist");
      const result = runCheck(repositoryRoot, script);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /large\.bin/);
    });
  });

  void test(`${scriptPath} rejects an unmerged allowlist`, () => {
    withRepository((repositoryRoot) => {
      fs.writeFileSync(path.join(repositoryRoot, ".git-large-file-allowlist"), "large.bin\n");
      const blob = spawnSync("git", ["hash-object", "-w", ".git-large-file-allowlist"], {
        cwd: repositoryRoot, encoding: "utf8", env: gitSafeEnv()
      });
      assert.equal(blob.status, 0, blob.stderr);
      const indexInput = path.join(repositoryRoot, "index-input");
      fs.writeFileSync(indexInput, `100644 ${blob.stdout.trim()} 1\t.git-large-file-allowlist\n`);
      const inputFd = fs.openSync(indexInput, "r");
      const index = spawnSync("git", ["update-index", "--index-info"], {
        cwd: repositoryRoot, encoding: "utf8", env: gitSafeEnv(), stdio: [inputFd, "pipe", "pipe"]
      });
      fs.closeSync(inputFd);
      assert.equal(index.status, 0, index.stderr);
      const result = runCheck(repositoryRoot, script);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /\.git-large-file-allowlist/);
    });
  });

  void test(`${scriptPath} fails when the staged allowlist object is missing`, () => {
    withRepository((repositoryRoot) => {
      git(repositoryRoot, "update-index", "--add", "--info-only", "--cacheinfo",
        `100644,${"1".repeat(40)},.git-large-file-allowlist`);
      const result = runCheck(repositoryRoot, script);
      assert.equal(result.status, 128);
      assert.match(result.stderr, /git|fatal|object/i);
    });
  });
}
