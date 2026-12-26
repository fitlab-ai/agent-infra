import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createTempDir, filePath, gitSafeEnv, initIsolatedGitRepo } from "../../../helpers.ts";
import { validateMechanicalReport } from "../../../../lib/platform/pr-change-report.ts";

const runtimeScript = filePath(".agents/skills/create-pr/scripts/change-report.mjs");
const templateScript = filePath("templates/.agents/skills/create-pr/scripts/change-report.mjs");

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: gitSafeEnv()
  }).trim();
}

void test("create-pr change report reconciles line counts and blob byte sizes", (t) => {
  const repo = createTempDir("create-pr-change-report-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initIsolatedGitRepo(repo);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);

  const compactBefore = `${"long-content-".repeat(20)}\n`;
  const compactAfter = "short\n";
  const renamedContent = "unchanged\n";
  const removedContent = "removed\n";
  const binaryContent = Buffer.from([0, 1, 2, 3, 4]);

  fs.writeFileSync(path.join(repo, "compact.txt"), compactBefore);
  fs.writeFileSync(path.join(repo, "rename-before.txt"), renamedContent);
  fs.writeFileSync(path.join(repo, "removed.txt"), removedContent);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repo, "compact.txt"), compactAfter);
  fs.renameSync(path.join(repo, "rename-before.txt"), path.join(repo, "rename-after.txt"));
  fs.rmSync(path.join(repo, "removed.txt"));
  fs.writeFileSync(path.join(repo, "binary.dat"), binaryContent);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "head"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const report = JSON.parse(execFileSync(process.execPath, [
    runtimeScript,
    "--base", base,
    "--head", head,
    "--cwd", repo
  ], {
    encoding: "utf8",
    env: gitSafeEnv()
  }));

  const compact = report.files.find((file: { newPath: string | null }) => file.newPath === "compact.txt");
  const renamed = report.files.find((file: { newPath: string | null }) => file.newPath === "rename-after.txt");
  const binary = report.files.find((file: { newPath: string | null }) => file.newPath === "binary.dat");

  assert.deepEqual(compact, {
    status: "M",
    oldPath: "compact.txt",
    newPath: "compact.txt",
    additions: 1,
    deletions: 1,
    oldBytes: Buffer.byteLength(compactBefore),
    newBytes: Buffer.byteLength(compactAfter),
    netBytes: Buffer.byteLength(compactAfter) - Buffer.byteLength(compactBefore),
    locations: [
      { side: "old", startLine: 1, endLine: 1 },
      { side: "new", startLine: 1, endLine: 1 }
    ]
  });
  assert.equal(report.kind, "merge-base");
  assert.equal(report.to, head);
  assert.equal(renamed.status, "R100");
  assert.equal(renamed.oldBytes, Buffer.byteLength(renamedContent));
  assert.equal(renamed.newBytes, Buffer.byteLength(renamedContent));
  assert.equal(renamed.netBytes, 0);
  assert.equal(binary.additions, null);
  assert.equal(binary.deletions, null);
  assert.equal(binary.oldBytes, 0);
  assert.equal(binary.newBytes, binaryContent.byteLength);
  assert.deepEqual(binary.locations, []);

  const expectedOldBytes = Buffer.byteLength(compactBefore) + Buffer.byteLength(renamedContent) + Buffer.byteLength(removedContent);
  const expectedNewBytes = Buffer.byteLength(compactAfter) + Buffer.byteLength(renamedContent) + binaryContent.byteLength;
  assert.deepEqual(report.totals, {
    files: 4,
    textFiles: 3,
    binaryFiles: 1,
    additions: 1,
    deletions: 2,
    oldBytes: expectedOldBytes,
    newBytes: expectedNewBytes,
    netBytes: expectedNewBytes - expectedOldBytes
  });
});

void test("create-pr raw complete-PR output validates with merge-base endpoints", (t) => {
  const repo = createTempDir("create-pr-change-report-wire-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initIsolatedGitRepo(repo);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);

  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repo, "feature.txt"), "feature\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "feature head"]);
  const head = git(repo, ["rev-parse", "HEAD"]);
  const rawFull = JSON.parse(execFileSync(process.execPath, [
    runtimeScript, "--base", base, "--head", head, "--cwd", repo
  ], { encoding: "utf8", env: gitSafeEnv() }));
  const bundle = {
    version: 3,
    base,
    head,
    full: rawFull
  };

  assert.equal(rawFull.kind, "merge-base");
  assert.equal(rawFull.from, base);
  assert.equal(rawFull.to, head);
  assert.equal(validateMechanicalReport(bundle).ok, true);
  assert.equal(validateMechanicalReport({
    ...bundle,
    full: { ...rawFull, to: base }
  }).ok, false);
  assert.equal(validateMechanicalReport({ ...bundle, head: base }).ok, false);
});

void test("create-pr change report counts diff content beginning with header-like prefixes", (t) => {
  const repo = createTempDir("create-pr-change-report-prefixes-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initIsolatedGitRepo(repo);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);

  fs.writeFileSync(path.join(repo, "added.txt"), "before\n");
  fs.writeFileSync(path.join(repo, "deleted.txt"), "-- deleted content\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  fs.writeFileSync(path.join(repo, "added.txt"), "++ actual content\n");
  fs.writeFileSync(path.join(repo, "deleted.txt"), "ordinary\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "header-like content"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  const report = JSON.parse(execFileSync(process.execPath, [
    runtimeScript, "--base", base, "--head", head, "--cwd", repo
  ], { encoding: "utf8", env: gitSafeEnv() }));
  const added = report.files.find((file: { newPath: string | null }) => file.newPath === "added.txt");
  const deleted = report.files.find((file: { newPath: string | null }) => file.newPath === "deleted.txt");
  assert.deepEqual(added.locations, [
    { side: "old", startLine: 1, endLine: 1 },
    { side: "new", startLine: 1, endLine: 1 }
  ]);
  assert.deepEqual(deleted.locations, [
    { side: "old", startLine: 1, endLine: 1 },
    { side: "new", startLine: 1, endLine: 1 }
  ]);
});

void test("create-pr change report uses default hunks for counts and positions", (t) => {
  const repo = createTempDir("create-pr-change-report-context-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initIsolatedGitRepo(repo);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);

  const commonTail = [
    "    return { ok: false, type: \"check_failed\", message: `Unable to parse .agents/.airc.json: ${error.message}` };",
    "  }",
    "}",
    "",
    "// === Git working tree ===",
    "",
    "function gitText(args: string[], cwd: string): { ok: true; value: string } | { ok: false; type: string; message: string } {",
    "  try {",
    "    const value = execFileSync(\"git\", args, { cwd, encoding: \"utf8\", stdio: [\"ignore\", \"pipe\", \"pipe\"] });",
    "    return { ok: true, value: String(value || \"\").trim() };",
    "  } catch (error: unknown) {",
    "    const failure = error as { stderr?: string | null; stdout?: string | null } | null | undefined;",
    "    const stderr = `${failure?.stderr || \"\"}${failure?.stdout || \"\"}`.trim();",
    "    return {",
    "      ok: false,",
    "      type: \"check_failed\",",
    "      message: stderr || `git ${args.join(\" \")} failed`",
    "    };",
    "  }",
    "}",
    "",
    "function interpolate(template: string, taskDir: string, artifactFile: string | undefined): string {",
    "  const artifactStem = artifactFile ? path.basename(artifactFile, path.extname(artifactFile)) : \"\";",
    "  return template",
    "    .replace(/\\{task-id\\}/g, path.basename(taskDir))",
    "    .replace(/\\{artifact-stem\\}/g, artifactStem);",
    "}",
    ""
  ].join("\n");
  const afterPrefix = [
    "function findCommentByMarker<T extends PrComment>(comments: T[] | null, marker: string): T | null {",
    "  return (comments || []).find((comment: T) => typeof comment.body === \"string\" && comment.body.includes(marker)) || null;",
    "",
    "  try {",
    "    return record && record.taskId === taskId && record.artifact === artifact ? end + 1 : start;",
    "  } catch {",
    "    return start;",
    "    return { kind: \"date\", value: normalizeDateValue(value) };",
    ""
  ].join("\n");
  fs.writeFileSync(path.join(repo, "sample.txt"), "\n\n\n\n" + commonTail);
  git(repo, ["add", "sample.txt"]);
  git(repo, ["commit", "-qm", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  fs.writeFileSync(path.join(repo, "sample.txt"), afterPrefix + commonTail);
  git(repo, ["add", "sample.txt"]);
  git(repo, ["commit", "-qm", "head"]);
  const head = git(repo, ["rev-parse", "HEAD"]);

  for (const suppressBlankEmpty of ["false", "true"]) {
    const env = gitSafeEnv({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.suppressBlankEmpty",
      GIT_CONFIG_VALUE_0: suppressBlankEmpty
    });
    const diffArgs = ["diff", "--no-ext-diff", "--find-renames"];
    assert.equal(git(repo, ["-c", `diff.suppressBlankEmpty=${suppressBlankEmpty}`, ...diffArgs, "--numstat", base, head]), "7\t3\tsample.txt");
    assert.equal(git(repo, ["-c", `diff.suppressBlankEmpty=${suppressBlankEmpty}`, ...diffArgs, "--numstat", "--unified=0", base, head]).split("\n", 1)[0], "8\t4\tsample.txt");
    const patch = execFileSync("git", ["diff", "--no-ext-diff", "--binary", "--find-renames", base, head], { cwd: repo, env });
    const report = JSON.parse(execFileSync(process.execPath, [
      runtimeScript, "--base", base, "--head", head, "--cwd", repo
    ], { encoding: "utf8", env }));
    assert.equal(report.patchSha256, createHash("sha256").update(patch).digest("hex"));
    assert.equal(validateMechanicalReport({ version: 3, base, head, full: report }).ok, true);
    assert.equal(report.files.length, 1);
    assert.equal(report.files[0].newPath, "sample.txt");
    assert.equal(report.files[0].additions, 7);
    assert.equal(report.files[0].deletions, 3);
    assert.deepEqual(report.files[0].locations, [
      { side: "new", startLine: 1, endLine: 2 },
      { side: "old", startLine: 2, endLine: 4 },
      { side: "new", startLine: 4, endLine: 8 }
    ]);
  }
});

void test("create-pr installs the same change report calculator as the local skill", () => {
  assert.deepEqual(fs.readFileSync(templateScript), fs.readFileSync(runtimeScript));
});
