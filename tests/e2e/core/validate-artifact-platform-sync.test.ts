import { taskWorkspaceProject, taskWorkspaceRoot } from '../../helpers.ts';
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  filePath,
  gitSafeEnv,
  INTERNAL_CLI_PATH,
  initIsolatedGitRepo,
  onPlatforms,
  pathWithPrependedBin,
  writeNodeCommandShim
} from "../../helpers.ts";
import {
  addWorktree,
  attachArtifactCompletionFact,
  assertPayloadStatus,
  buildArtifactComment,
  buildIssueFieldsPayload,
  buildIssuePayload,
  buildIssueType,
  buildPrPayload,
  buildTaskComment,
  buildTaskContent,
  boundFactValue,
  commitInWorktree,
  createHeadCommit,
  loadFixture,
  parseValidatorPayload,
  runPlatformSyncAdapter,
  runValidator,
  runValidatorWithFakeGh,
  setupPlatformSyncEnv,
  withProjectTempRoot,
  withTempRoot,
  write,
  writeJson
} from "./validate-artifact-helpers.ts";

function assertSoftAudit(result: Awaited<ReturnType<typeof runValidator>>, checkId: string, message: RegExp) {
  assert.equal(result.status, 0, result.stderr);
  const payload = parseValidatorPayload(result.stdout);
  assert.equal(payload.status, "pass");
  const check = payload.checks?.find((item) => item.checkId === checkId);
  assert.ok(check, `missing ${checkId}`);
  assert.equal(check.status, "fail");
  assert.equal(check.classification, "soft");
  assert.equal(check.effectiveStatus, "pass");
  assert.match(String(check.message), message);
}
import { CONTROL_MARKER_PATTERN, sanitizeMarkdownDocument } from "../../../lib/platform/comment-safety.ts";
import { COMMENT_BYTE_LIMIT, chunkArtifactComment, renderTaskComment } from "../../../lib/platform/issue-comments.ts";
import { recordForArtifact, renderActivityRecoveryMetadata } from "../../../lib/platform/activity-recovery.ts";
import { buildBoundFact, encodePrDeliveryFact } from "../../../lib/task/pr-delivery-fact.ts";

const taskId = "TASK-20260328-000001";
const summaryComment = "<!-- sync-pr:TASK-20260328-000001:summary -->\n## Review Summary\n\nLooks good.";
const summaryCommentWithSha = (sha: string) => (
  `<!-- sync-pr:TASK-20260328-000001:summary -->\n<!-- last-commit: ${sha} -->\n## Review Summary\n\nLooks good.`
);

void test("validate-artifact audits PR metadata for an opaque canonical identity", () => withTempRoot("agent-infra-platform-sync-opaque-pr-", async (tempRoot) => {
  const ctx = setupPlatformSyncEnv(tempRoot);
  const prIdentity = { kind: "id" as const, value: "pr-42" };
  const issueIdentity = { kind: "id" as const, value: "issue-42" };
  const fact = JSON.stringify(encodePrDeliveryFact(buildBoundFact({
    identity: {
      resource: prIdentity,
      repository: "opaque/project",
      url: "https://opaque.example/changes/pr-42",
      head: { repository: "opaque/project", ref: "feature", sha: "1111111" },
      base: { repository: "opaque/project", ref: "main", sha: "2222222" }
    },
    source: "created",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    issueIdentity,
    remoteState: "open"
  })));
  write(path.join(tempRoot, ".agents", ".airc.json"), JSON.stringify({
    project: taskWorkspaceProject(tempRoot),
    platform: {
      type: "trae",
      providers: {
        trae: { source: filePath("tests/fixtures/platform-providers/opaque-identity-provider.mjs"), config: { number: 42 } }
      }
    }
  }));
  write(path.join(ctx.taskDir, "task.md"), buildTaskContent({
    type: "feature",
    platform_issue_identity: `'${JSON.stringify(issueIdentity)}'`,
    pr_delivery_fact: fact
  }));

  const result = await runPlatformSyncAdapter(ctx.taskDir, { when: "pr_fact_bound", skillName: "create-pr" }, {}, tempRoot);
  const checks = (result.subchecks ?? []) as Array<{ checkId: string; status: string; message: string }>;
  for (const checkId of ["platform.pr-type-label", "platform.pr-assignee", "platform.milestone"]) {
    const audit = checks.find((item) => item.checkId === checkId);
    assert.equal(audit?.status, "fail", `${checkId} was skipped: ${JSON.stringify({ audit, result })}`);
    assert.doesNotMatch(audit?.message || "", /not applicable/u);
  }
}));

void test(
  "platform-sync preserves shell metacharacters through Windows .cmd and PATHEXT lookup",
  onPlatforms("win32"),
  async () => withTempRoot("agent-infra-platform-sync-win32-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const argsPath = path.join(tempRoot, "gh-args.jsonl");
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
    writeJson(ctx.issuePath, buildIssuePayload());

    const result = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists"
    }, ctx.env({
      AGENT_INFRA_GH_BIN: "gh",
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify(["--jq", "value | value"]),
      GH_FAKE_ARGS_PATH: argsPath,
      GH_FAKE_STRIP_PREFIX_COUNT: "2",
      GH_FAKE_ISSUE_PATH: ctx.issuePath
    }));

    assert.equal(result.status, "pass", result.message);
    const calls = fs.readFileSync(argsPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.ok(calls.length > 0);
    assert.equal(calls[0][0], "--jq");
    assert.equal(calls[0][1], "value | value");
  })
);

void test("platform-sync reads Issue metadata through the shared REST snapshot adapter", async () => {
  await withTempRoot("agent-infra-platform-sync-shared-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const argsPath = path.join(tempRoot, "gh-args.jsonl");
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
    writeJson(ctx.issuePath, buildIssuePayload());
    const result = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists"
    }, ctx.env({ GH_FAKE_ARGS_PATH: argsPath, GH_FAKE_ISSUE_PATH: ctx.issuePath }));
    assert.equal(result.status, "pass", result.message);
    const calls = fs.readFileSync(argsPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
    assert.ok(calls.some((args) => args[0] === "api" && /\/issues\/65$/.test(args[1] || "")));
  });
});

void test("platform-sync computes in: labels from the repository when the task workspace is external", async () => {
  await withTempRoot("agent-infra-platform-sync-external-workspace-", async (tempRoot) => {
    const repositoryRoot = path.join(tempRoot, "repository");
    const ctx = setupPlatformSyncEnv(repositoryRoot);
    const externalTaskDir = path.join(tempRoot, "host-workspace", taskId);
    write(path.join(repositoryRoot, ".agents", ".airc.json"), JSON.stringify({
      project: taskWorkspaceProject(repositoryRoot),
      platform: { type: "github" },
      labels: { in: { cli: ["lib/"] } }
    }));
    write(path.join(repositoryRoot, "lib", "change.ts"), "export const changed = true;\n");
    const added = spawnSync("git", ["add", "lib/change.ts"], { cwd: repositoryRoot, encoding: "utf8", env: gitSafeEnv() });
    const committed = spawnSync("git", ["commit", "-qm", "test: add changed file"], { cwd: repositoryRoot, encoding: "utf8", env: gitSafeEnv() });
    assert.equal(added.status, 0, added.stderr);
    assert.equal(committed.status, 0, committed.stderr);
    write(path.join(externalTaskDir, "task.md"), buildTaskContent({
      branch: "fixture-head",
      platform_issue_identity: '\'{"kind":"number","value":65}\''
    }));
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [{ name: "in: cli" }] }));

    const result = await runPlatformSyncAdapter(externalTaskDir, {
      when: "platform_issue_identity_exists"
    }, ctx.env({ GH_FAKE_ISSUE_PATH: ctx.issuePath }), repositoryRoot);

    assert.equal(result.status, "pass", result.message);
  });
});

void test("platform-sync computes in: labels from a moved task worktree", async () => {
  await withTempRoot("agent-infra-platform-sync-moved-worktree-", async (tempRoot) => {
    const repositoryRoot = path.join(tempRoot, "repository");
    const registeredWorktree = path.join(tempRoot, "registered-worktree");
    const sandboxWorktree = path.join(tempRoot, "sandbox-worktree");
    const branch = "agent-infra-bugfix-sandbox-path";
    const ctx = setupPlatformSyncEnv(repositoryRoot);
    addWorktree(repositoryRoot, registeredWorktree, branch);
    write(path.join(registeredWorktree, "lib", "change.ts"), "export const changed = true;\n");
    const added = spawnSync("git", ["add", "lib/change.ts"], { cwd: registeredWorktree, encoding: "utf8", env: gitSafeEnv() });
    const committed = spawnSync("git", ["commit", "-qm", "test: add changed file"], { cwd: registeredWorktree, encoding: "utf8", env: gitSafeEnv() });
    assert.equal(added.status, 0, added.stderr);
    assert.equal(committed.status, 0, committed.stderr);
    fs.renameSync(registeredWorktree, sandboxWorktree);

    write(path.join(sandboxWorktree, ".agents", ".airc.json"), JSON.stringify({
      project: taskWorkspaceProject(repositoryRoot),
      platform: { type: "github" },
      labels: { in: { cli: ["lib/"] } }
    }));
    const taskDir = path.join(taskWorkspaceRoot(sandboxWorktree), "active", taskId);
    write(path.join(taskDir, "task.md"), buildTaskContent({
      branch,
      platform_issue_identity: '\'{"kind":"number","value":65}\''
    }));
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [{ name: "in: cli" }] }));

    const result = await runPlatformSyncAdapter(taskDir, {
      when: "platform_issue_identity_exists"
    }, ctx.env({ GH_FAKE_ISSUE_PATH: ctx.issuePath }), sandboxWorktree);

    assert.equal(result.status, "pass", result.message);
    const inLabels = result.subchecks.find((check: { checkId: string }) => check.checkId === "platform.in-labels-computed");
    assert.ok(inLabels);
    assert.equal(inLabels.status, "pass");
    assert.match(inLabels.message, /in: labels match committed changes/);
  });
});

void test("platform-sync performs no GitHub operation when the repository selects none", async () => {
  await withTempRoot("agent-infra-platform-sync-none-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const argsPath = path.join(tempRoot, "gh-args.jsonl");
    write(path.join(tempRoot, ".agents", ".airc.json"), JSON.stringify({ project: taskWorkspaceProject(tempRoot), platform: { type: "none" } }));
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
    const result = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists"
    }, ctx.env({ GH_FAKE_ARGS_PATH: argsPath }), tempRoot);

    assert.equal(result.status, "pass", result.message);
    assert.equal(result.message, "Skipped: platform unavailable");
    assert.equal(fs.existsSync(argsPath), false);
  });
});

void test("requirements sync converges before the complete-task platform gate", async () => {
  await withProjectTempRoot("agent-infra-requirements-convergence-", async (tempRoot) => {
    initIsolatedGitRepo(tempRoot, { remote: "git@github.com:fitlab-ai/agent-infra.git" });
    const verifyConfig = path.join(tempRoot, ".agents", "skills", "complete-task", "config");
    fs.mkdirSync(verifyConfig, { recursive: true });
    fs.copyFileSync(filePath(".agents/skills/complete-task/config/verify.json"), path.join(verifyConfig, "verify.json"));
    const taskDir = path.join(taskWorkspaceRoot(tempRoot),  "active", taskId);
    const issuePath = path.join(tempRoot, "issue.json");
    const commentsPath = path.join(tempRoot, "comments.json");
    const fakeGhPath = path.join(tempRoot, "fake-gh.cjs");
    write(path.join(tempRoot, ".agents", ".airc.json"), JSON.stringify({ project: taskWorkspaceProject(tempRoot), platform: { type: "github" } }));
    write(path.join(taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'', type: "bugfix" }));
    write(fakeGhPath, loadFixture("fake-gh.js"));
    writeJson(issuePath, {
      number: 65,
      id: 650,
      node_id: "I_65",
      html_url: "https://github.com/fitlab-ai/agent-infra/issues/65",
      state: "open",
      title: "Issue",
      body: "# Issue\n\n## Requirements\n\nN/A\n",
      labels: [],
      assignees: [],
      milestone: { title: "0.7.1" },
      type: { name: "Bug" }
    });
    writeJson(commentsPath, []);
    const env = gitSafeEnv({
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([fakeGhPath]),
      GH_FAKE_ISSUE_PATH: issuePath,
      GH_FAKE_COMMENTS_PATH: commentsPath,
      GH_FAKE_ISSUE_NUMBER: "65"
    });
    for (const key of [
      "AGENT_INFRA_TASK_ID", "AGENT_INFRA_CONTROL_TOKEN", "AGENT_INFRA_CONTROL_GENERATION",
      "AGENT_INFRA_CONTROL_DIR", "AGENT_INFRA_CONTROL_STATUS_DIR", "AGENT_INFRA_RUNTIME_DIR",
    ]) delete env[key];
    const runInternal = (args: string[]) => spawnSync(process.execPath, [INTERNAL_CLI_PATH, ...args], {
      cwd: tempRoot,
      env,
      encoding: "utf8"
    });

    const synced = runInternal(["platform-issue", "sync", taskId, "--agent", "codex", "--requirements"]);
    assert.equal(synced.status, 0, `${synced.stderr}\n${synced.stdout}`);
    assert.equal(JSON.parse(synced.stdout).status, "applied");

    const taskComment = runInternal(["platform-comment", "sync", taskId, "--kind", "task", "--agent", "codex"]);
    assert.equal(taskComment.status, 0, `${taskComment.stderr}\n${taskComment.stdout}`);
    const comments = JSON.parse(fs.readFileSync(commentsPath, "utf8"));
    comments.push({ id: 999, body: `<!-- sync-issue:${taskId}:summary -->\nSummary` });
    writeJson(commentsPath, comments);

    const validation = await runValidator(
      ["check", "platform-sync", taskDir, "--skill", "complete-task"],
      { env }
    );
    assert.equal(validation.status, 0, `${validation.stderr}\n${validation.stdout}`);
    assertPayloadStatus(validation, { type: "platform-sync", status: "pass" });
    assert.match(JSON.parse(fs.readFileSync(issuePath, "utf8")).body, /- \[x\] 保留最新验证输出/);
  });
});

void test("platform-sync compares artifact comments after the same sanitization used by comment sync", async () => {
  await withTempRoot("agent-infra-platform-sync-sanitized-artifact-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' });
    const artifactContent = [
      "<!-- artifact-context:TASK-20260328-000001:code:1 -->",
      "# 实现报告",
      "",
      "## 结果",
      "<!-- artifact-section:code:result -->",
      "通过"
    ].join("\n");
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    write(path.join(ctx.taskDir, "code.md"), artifactContent);
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.commentsPath, [
      { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
      { body: buildTaskComment(taskId, taskContent), user: { login: "fixture-user" } }
    ]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_COMMENTS_PATH: ctx.commentsPath
    });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    const sameLanguage = parseValidatorPayload(result.stdout).checks;
    assert.equal(sameLanguage.find((item) => item.checkId === "platform.task-comment-content")!.status, "pass");
    assert.equal(sameLanguage.find((item) => item.checkId === "platform.comment-content")!.status, "pass");

    const body = "# Report\n\nPlain body\n\n> User quote\n\n<details><summary>User details</summary>\n\nUser content\n\n</details>\n\n*Final emphasis*\n\n---";
    const task = taskContent.replace("## 活动日志", `${body}\n\n## 活动日志\n\n- 2026-01-01 10:00:00+00:00 — **Analyze Task** by codex — started`);
    write(path.join(ctx.taskDir, "task.md"), task);
    write(path.join(ctx.taskDir, "code.md"), body);
    const metadata = renderActivityRecoveryMetadata(recordForArtifact(taskId, task, "code.md"));
    const artifact = chunkArtifactComment({ taskId, artifact: "code.md", agent: "codex", body, recoveryMetadata: metadata })[0]!.body
      .replace(/^## [^\n]+/m, "## Report display title")
      .replace("<summary>恢复元数据</summary>", "<summary>Recovery display</summary>")
      .replace("- 动作：", "- Action: ");
    const remoteTask = renderTaskComment(task, taskId, "codex", "zh-CN")
      .replace("## 任务文件", "## Task display title")
      .replace(`> 任务同步 · ${taskId}`, `> Task sync · ${taskId}`)
      .replace("<summary>恢复元数据</summary>", "<summary>Activity display</summary>")
      .replace("- 动作：", "- Action: ");
    const env = { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath, VALIDATE_ARTIFACT_LANGUAGE: "en" };
    const audit = async (taskBody: string, artifactBody: string) => {
      writeJson(ctx.commentsPath, [{ body: artifactBody }, { body: taskBody, user: { login: "fixture-user" } }]);
      const checked = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"], ctx, env);
      assert.equal(checked.status, 0, checked.stderr || checked.stdout);
      return parseValidatorPayload(checked.stdout).checks;
    };
    const matched = await audit(remoteTask, artifact);
    assert.equal(matched.find((item) => item.checkId === "platform.task-comment-content")!.status, "pass");
    assert.equal(matched.find((item) => item.checkId === "platform.comment-content")!.status, "pass");
    for (const changed of [
      remoteTask.replace("type: refactor", "type: bug"),
      remoteTask.replace("Plain body", "Changed body"),
      remoteTask.replace("User quote", "Changed quote"),
      remoteTask.replace("User content", "Changed content"),
      remoteTask.replace("Final emphasis", "Changed emphasis")
    ]) {
      const checks = await audit(changed, artifact);
      assert.equal(checks.find((item) => item.checkId === "platform.task-comment-content")!.status, "fail");
    }
    const noFooter = artifact.replace(/\n\n---\n\*[^\n]*\*\n?$/, "");
    const footerless = await audit(remoteTask, noFooter);
    assert.equal(footerless.find((item) => item.checkId === "platform.comment-content")!.status, "pass");
    const footerlessChanged = await audit(remoteTask, noFooter.replace("Final emphasis", "Changed emphasis"));
    assert.equal(footerlessChanged.find((item) => item.checkId === "platform.comment-content")!.status, "fail");
    const badTaskMetadata = await audit(remoteTask.replace("activity-recovery:v1:", "activity-recovery:v1:Z"), artifact);
    const badTaskCheck = badTaskMetadata.find((item) => item.checkId === "platform.task-comment-content");
    assert.equal(badTaskCheck!.status, "fail");
    assert.equal(badTaskCheck!.classification, "soft");
    const invalidMetadata = await audit(remoteTask, artifact.replace("activity-recovery:v1:", "activity-recovery:v1:Z"));
    const invalidCheck = invalidMetadata.find((item) => item.checkId === "platform.comment-content");
    assert.equal(invalidCheck!.status, "fail");
    assert.equal(invalidCheck!.classification, "soft");
    for (const foreignMetadata of [
      renderActivityRecoveryMetadata(recordForArtifact("TASK-20260328-000002", task, "code.md")),
      renderActivityRecoveryMetadata(recordForArtifact(taskId, task.replace("→ code.md", "→ plan.md"), "plan.md"))
    ]) {
      const foreign = artifact.replace(/<details><summary>Recovery display<\/summary>[\s\S]*?<\/details>/, foreignMetadata.trim());
      const checks = await audit(remoteTask, foreign);
      assert.equal(checks.find((item) => item.checkId === "platform.comment-content")!.status, "fail");
    }
    const changedArtifact = await audit(remoteTask, artifact.replace("Final emphasis", "Changed emphasis"));
    assert.equal(changedArtifact.find((item) => item.checkId === "platform.comment-content")!.status, "fail");
    write(path.join(ctx.taskDir, "code.md"), "");
    const emptyArtifact = chunkArtifactComment({ taskId, artifact: "code.md", agent: "codex", body: "" })[0]!.body;
    const emptyChecks = await audit(remoteTask, emptyArtifact);
    assert.equal(emptyChecks.find((item) => item.checkId === "platform.comment-content")!.status, "pass");
  });
});

void test("platform-sync compares task comments after the same sanitization used by comment sync", async () => {
  await withTempRoot("agent-infra-platform-sync-sanitized-task-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = `${buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' })}\n\n<!-- sync-pr:TASK-20260328-000001:summary -->`;
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    write(path.join(ctx.taskDir, "code.md"), "# 实现报告\n\n通过");
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.commentsPath, [
      { body: buildArtifactComment(taskId, "code.md", "实现报告", "# 实现报告\n\n通过") },
      { body: buildTaskComment(taskId, taskContent) }
    ]);

    const result = await runValidatorWithFakeGh(
      ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
      ctx,
      {
        GH_FAKE_ISSUE_PATH: ctx.issuePath,
        GH_FAKE_COMMENTS_PATH: ctx.commentsPath
      }
    );
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
  });
});

void test("platform-sync rejects a task comment that exceeds the final rendered byte limit", async () => {
  await withTempRoot("agent-infra-platform-sync-large-task-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = `${buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' })}\n## Requirements\n${'x'.repeat(COMMENT_BYTE_LIMIT + 1)}`;
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    write(path.join(ctx.taskDir, "code.md"), "# 实现报告\n\n通过");
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.commentsPath, [
      { body: buildArtifactComment(taskId, "code.md", "实现报告", "# 实现报告\n\n通过") },
      { body: buildTaskComment(taskId, taskContent) }
    ]);

    const result = await runValidatorWithFakeGh(
      ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
      ctx,
      { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath }
    );
    assert.equal(result.status, 1, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stdout, /Task comment exceeds the platform byte limit/);
  });
});

const implementSyncCases = [
  {
    name: "validate-artifact gate passes when synced artifact and task comments match local files",
    gate: true,
    skill: "code-task",
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      const payload = parseValidatorPayload(result.stdout);
      assert.equal(payload.gate, "pass");
      assert.ok(payload.checks.length > 0);
      assert.ok(payload.checks.every((check) => check.effectiveStatus === "pass"));
    }
  },
  {
    name: "validate-artifact platform-sync reports artifact comment mismatch as a soft audit",
    skill: "code-task",
    comments(taskContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", "# 摘要\n\n这不是原文。") },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.comment-content", /Comment content mismatch for 'code'/);
    }
  },
  {
    name: "validate-artifact platform-sync reports task comment mismatch as a soft audit",
    skill: "code-task",
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent.replace("## 需求", "## 需求\n\nDifferent task content.")), user: { login: "fixture-user" } }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.task-comment-content", /Comment content mismatch for 'task'/);
    }
  },
  {
    name: "validate-artifact platform-sync reports Issue Type mismatch as a soft audit",
    skill: "code-task",
    taskOverrides: { type: "feature" },
    issuePayload: buildIssuePayload({ type: buildIssueType("Task") }),
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.issue-type", /has type 'Task', expected 'Feature'/);
    }
  },
  {
    name: "validate-artifact platform-sync reports missing organization Issue Type as a soft audit",
    skill: "code-task",
    issuePayload: buildIssuePayload({ type: null }),
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.issue-type", /has no Issue Type set/);
    }
  },
  {
    name: "validate-artifact platform-sync passes for user repos when the Issue Type is missing",
    skill: "code-task",
    issuePayload: buildIssuePayload({ type: null }),
    extraEnv: { GH_FAKE_REPO_OWNER_TYPE: "User" },
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync skips Issue Type verification when the REST query is unavailable",
    skill: "code-task",
    extraEnv: {
      GH_FAKE_ISSUE_REST_FAIL: "Issue Types are unavailable",
      AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: "0,0"
    },
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync accepts English task frontmatter summary when language override is en",
    skill: "code-task",
    extraEnv: { VALIDATE_ARTIFACT_LANGUAGE: "en" },
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "Code Report", artifactContent) },
        { body: renderTaskComment(taskContent, taskId, "codex", "en") }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync reports a missing task comment as a soft audit",
    skill: "create-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: waiting-for-triage" }],
      body: "# Issue\n"
    }),
    comments() {
      return [];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.task-comment-content", /sync-issue:TASK-20260328-000001:task/);
    }
  },
  {
    name: "validate-artifact platform-sync passes for create-task when the Issue has a milestone",
    skill: "create-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: waiting-for-triage" }],
      body: "# Issue\n"
    }),
    comments(taskContent: string) {
      return [{ body: buildTaskComment(taskId, taskContent) }];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync reports missing Issue milestone as a soft audit",
    skill: "create-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: waiting-for-triage" }],
      body: "# Issue\n",
      milestone: null
    }),
    comments(taskContent: string) {
      return [{ body: buildTaskComment(taskId, taskContent) }];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.milestone", /has no milestone set/);
    }
  },
  {
    name: "validate-artifact platform-sync does not require a specific Issue milestone for code-task",
    skill: "code-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n",
      milestone: { title: "0.7.x" }
    }),
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync passes for code-task when Issue milestone is a specific version",
    skill: "code-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n",
      milestone: { title: "0.7.1" }
    }),
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync skips code-task milestone check without triage permission",
    skill: "code-task",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n",
      milestone: { title: "0.7.x" }
    }),
    comments(taskContent: string, artifactContent: string) {
      return [
        { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
        { body: buildTaskComment(taskId, taskContent) }
      ];
    },
    extraEnv: { GH_FAKE_PERMISSIONS: JSON.stringify({ triage: false, push: false }) },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync-preflight checks requirements inside the anchored section",
    skill: "complete-task",
    check: "platform-sync-preflight",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n\n## Requirements\n\n* [X] 保留最新验证输出\n",
      milestone: { title: "0.7.1" }
    }),
    comments(taskContent: string) {
      return [
        { body: buildTaskComment(taskId, taskContent) },
        { body: `<!-- sync-issue:${taskId}:summary -->\nSummary` }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 0, result.stderr);
      assertPayloadStatus(result, { type: "platform-sync-preflight", status: "pass" });
    }
  },
  {
    name: "validate-artifact platform-sync-preflight reports missing checked requirements as a soft audit",
    skill: "complete-task",
    check: "platform-sync-preflight",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n\n## Requirements\n\nN/A\n",
      milestone: { title: "0.7.1" }
    }),
    comments(taskContent: string) {
      return [
        { body: buildTaskComment(taskId, taskContent) },
        { body: `<!-- sync-issue:${taskId}:summary -->\nSummary` }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assertSoftAudit(result, "platform.requirements", /missing checked requirements/);
    }
  },
  {
    name: "validate-artifact platform-sync-preflight fails when requirement anchors are ambiguous",
    skill: "complete-task",
    check: "platform-sync-preflight",
    issuePayload: buildIssuePayload({
      labels: [{ name: "status: in-progress" }],
      body: "# Issue\n\n## Requirements\n\n- [x] 保留最新验证输出\n\n## 需求\n\nN/A\n",
      milestone: { title: "0.7.1" }
    }),
    comments(taskContent: string) {
      return [
        { body: buildTaskComment(taskId, taskContent) },
        { body: `<!-- sync-issue:${taskId}:summary -->\nSummary` }
      ];
    },
    assertResult(result: Awaited<ReturnType<typeof runValidator>>) {
      assert.equal(result.status, 1);
      assertPayloadStatus(result, {
        type: "platform-sync-preflight",
        status: "fail",
        message: /requirements section is ambiguous/
      });
    }
  }
];

for (const c of implementSyncCases) {
  void test(c.name, () => withTempRoot("agent-infra-platform-sync-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'', ...c.taskOverrides });
    const artifactContent = loadFixture("valid-code.md");
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    if (c.skill === "code-task") {
      write(path.join(ctx.taskDir, "code.md"), artifactContent);
      if (c.gate) attachArtifactCompletionFact(ctx.taskDir, "code");
    }
    const syncedTaskContent = fs.readFileSync(path.join(ctx.taskDir, "task.md"), "utf8");
    writeJson(ctx.issuePath, c.issuePayload || buildIssuePayload());
    writeJson(ctx.commentsPath, c.comments(syncedTaskContent, artifactContent));

    const args = c.gate
      ? ["gate", "code-task", ctx.taskDir, "code.md"]
      : [
          "check",
          c.check || "platform-sync",
          ctx.taskDir,
          ...(c.skill === "code-task" ? ["code.md"] : []),
          "--skill",
          c.skill
        ];
    c.assertResult(await runValidatorWithFakeGh(args, ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_COMMENTS_PATH: ctx.commentsPath,
      ...c.extraEnv
    }));
  }));
}

void test("platform-sync does not read disabled PR comment audits for code and review workflows", async () => {
  for (const skill of ["code-task", "review-code"] as const) {
    for (const bound of [true, false]) {
      await withTempRoot(`agent-infra-platform-sync-disabled-pr-${skill}-`, async (tempRoot) => {
        const ctx = setupPlatformSyncEnv(tempRoot);
        const prHeadSha = createHeadCommit(tempRoot);
        const taskContent = buildTaskContent({
          platform_issue_identity: '\'{"kind":"number","value":65}\'',
          ...(bound ? { pr_delivery_fact: boundFactValue(77, prHeadSha) } : {})
        });
        const argsPath = path.join(tempRoot, "gh-args.jsonl");
        const counterPath = path.join(tempRoot, "pr-comments-counter");
        write(path.join(ctx.taskDir, "task.md"), taskContent);
        writeJson(ctx.issuePath, buildIssuePayload());
        writeJson(ctx.prPath, buildPrPayload({ headSha: prHeadSha }));
        writeJson(ctx.commentsPath, [{ body: buildTaskComment(taskId, taskContent) }]);
        write(counterPath, "3");

        const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", skill], ctx, {
          GH_FAKE_ISSUE_PATH: ctx.issuePath,
          GH_FAKE_PR_PATH: ctx.prPath,
          GH_FAKE_COMMENTS_PATH: ctx.commentsPath,
          GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
          GH_FAKE_ISSUE_NUMBER: "65",
          GH_FAKE_PR_NUMBER: "77",
          GH_FAKE_ARGS_PATH: argsPath,
          GH_FAKE_TRANSIENT_FAIL_MATCHER: "/issues/77/comments",
          GH_FAKE_TRANSIENT_FAIL_COUNTER_FILE: counterPath,
          AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: "0,0"
        });

        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.equal(fs.readFileSync(counterPath, "utf8"), "3");
        const payload = parseValidatorPayload(result.stdout);
        const check = payload.checks.find((item) => item.checkId === "platform.pr-comment-marker");
        assert.ok(check);
        assert.equal(check.classification, "info");
        assert.equal(check.effectiveStatus, "pass");
        const calls = fs.readFileSync(argsPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]);
        assert.equal(calls.some((args) => args.some((arg) => arg.includes("/issues/77/comments"))), false);
      });
    }
  }
});

void test("validate-artifact platform-sync hard-fails malformed artifact comment input", async () => {
  await withTempRoot("agent-infra-platform-sync-malformed-artifact-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' });
    const artifactContent = "# 实现报告\n\n```text\nunterminated";
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    write(path.join(ctx.taskDir, "code.md"), artifactContent);
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.commentsPath, [
      { body: `<!-- sync-issue:${taskId}:code -->\n# 实现报告\n\n${artifactContent}` },
      { body: buildTaskComment(taskId, taskContent) }
    ]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_COMMENTS_PATH: ctx.commentsPath
    });
    assert.equal(result.status, 1, result.stderr);
    const check = parseValidatorPayload(result.stdout).checks.find((item) => item.checkId === "platform.comment-content");
    assert.equal(check?.classification, "hard");
    assert.equal(check?.effectiveStatus, "fail");
  });
});

void test("validate-artifact platform-sync preserves source @ content when comparing artifact data", () => withTempRoot("agent-infra-platform-sync-content-policy-", async (tempRoot) => {
  const ctx = setupPlatformSyncEnv(tempRoot);
  const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' });
  const artifactContent = `${loadFixture("valid-code.md")}@2x\n`;
  write(path.join(ctx.taskDir, "task.md"), taskContent);
  write(path.join(ctx.taskDir, "code.md"), artifactContent);
  writeJson(ctx.issuePath, buildIssuePayload());
  writeJson(ctx.commentsPath, [
    { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
    { body: buildTaskComment(taskId, taskContent) }
  ]);

  const result = await runValidatorWithFakeGh(
    ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
    ctx,
    { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
}));

void test("validate-artifact platform-sync compares sanitized artifact content", () => withTempRoot("agent-infra-platform-sync-sanitized-content-", async (tempRoot) => {
  const ctx = setupPlatformSyncEnv(tempRoot);
  const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' });
  const artifactContent = `${loadFixture("valid-code.md")}\n<!-- artifact-section:code:summary -->\n`;
  const sanitized = sanitizeMarkdownDocument(artifactContent, { reservedMarkers: [CONTROL_MARKER_PATTERN] });
  assert.equal(sanitized.ok, true);
  if (!sanitized.ok) return;

  write(path.join(ctx.taskDir, "task.md"), taskContent);
  write(path.join(ctx.taskDir, "code.md"), artifactContent);
  writeJson(ctx.issuePath, buildIssuePayload());
  writeJson(ctx.commentsPath, [
    { body: buildArtifactComment(taskId, "code.md", "实现报告", sanitized.value) },
    { body: buildTaskComment(taskId, taskContent) }
  ]);

  const result = await runValidatorWithFakeGh(
    ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
    ctx,
    { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
}));

void test("validate-artifact platform-sync compares sanitized task content", () => withTempRoot("agent-infra-platform-sync-sanitized-task-", async (tempRoot) => {
  const ctx = setupPlatformSyncEnv(tempRoot);
  const taskContent = `${buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' })}\n<!-- task-section:summary -->\n`;
  const artifactContent = loadFixture("valid-code.md");

  write(path.join(ctx.taskDir, "task.md"), taskContent);
  write(path.join(ctx.taskDir, "code.md"), artifactContent);
  writeJson(ctx.issuePath, buildIssuePayload());
  writeJson(ctx.commentsPath, [
    { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
    { body: renderTaskComment(taskContent, taskId, "codex") }
  ]);

  const result = await runValidatorWithFakeGh(
    ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
    ctx,
    { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
}));

void test("validate-artifact platform-sync preserves source @ content when comparing task data", () => withTempRoot("agent-infra-platform-sync-task-content-policy-", async (tempRoot) => {
  const ctx = setupPlatformSyncEnv(tempRoot);
  const taskContent = `${buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' })}\n@2x\n`;
  const artifactContent = loadFixture("valid-code.md");
  write(path.join(ctx.taskDir, "task.md"), taskContent);
  write(path.join(ctx.taskDir, "code.md"), artifactContent);
  writeJson(ctx.issuePath, buildIssuePayload());
  writeJson(ctx.commentsPath, [
    { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
    { body: buildTaskComment(taskId, taskContent) }
  ]);

  const result = await runValidatorWithFakeGh(
    ["check", "platform-sync", ctx.taskDir, "code.md", "--skill", "code-task"],
    ctx,
    { GH_FAKE_ISSUE_PATH: ctx.issuePath, GH_FAKE_COMMENTS_PATH: ctx.commentsPath }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
}));

const issueFieldCases = [
  {
    name: "validate-artifact platform-sync passes when Issue fields match task frontmatter",
    taskOverrides: {
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      type: "feature",
      priority: "高",
      effort: "Medium",
      start_date: "2026-06-01"
    },
    fields: buildIssueFieldsPayload({
      pinnedFields: [
        { typename: "IssueFieldSingleSelect", name: "Priority" },
        { typename: "IssueFieldDate", name: "Start date" },
        { typename: "IssueFieldSingleSelect", name: "Effort" }
      ],
      values: [
        { typename: "IssueFieldSingleSelectValue", fieldName: "Priority", value: "High" },
        { typename: "IssueFieldSingleSelectValue", fieldName: "Effort", value: "Medium" },
        { typename: "IssueFieldDateValue", fieldName: "Start date", value: "2026-06-01" }
      ]
    }),
    expectedStatus: "pass"
  },
  {
    name: "validate-artifact platform-sync reports Issue field mismatch as a soft audit",
    taskOverrides: {
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      priority: "High"
    },
    fields: buildIssueFieldsPayload({
      values: [
        { typename: "IssueFieldSingleSelectValue", fieldName: "Priority", value: "Low" }
      ]
    }),
    expectedStatus: "pass",
    message: /field 'Priority' is 'Low', expected 'High'/
  }
];

for (const c of issueFieldCases) {
  void test(c.name, async () => withTempRoot("agent-infra-platform-sync-issue-fields-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent(c.taskOverrides));
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.issueFieldsPath, c.fields);

    const result = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists",
      verify_issue_fields: true
    }, {
      PATH: pathWithPrependedBin(ctx.binDir),
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_ISSUE_FIELDS_PATH: ctx.issueFieldsPath
    });
    assert.equal(result.status, c.expectedStatus);
    if (c.message) {
      const subcheck = result.subchecks?.find((item: Record<string, unknown>) => item.checkId === 'platform.issue-fields');
      assert.match(String(subcheck?.message), c.message);
    }
  }));
}

void test("validate-artifact platform-sync skips Issue field verification when fields are inapplicable or unavailable", async () => (
  withTempRoot("agent-infra-platform-sync-issue-fields-skip-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      target_date: "2026-06-30"
    }));
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.issueFieldsPath, buildIssueFieldsPayload({
      pinnedFields: [
        { typename: "IssueFieldSingleSelect", name: "Priority" },
        { typename: "IssueFieldSingleSelect", name: "Effort" }
      ],
      values: []
    }));

    const inapplicableResult = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists",
      verify_issue_fields: true
    }, {
      PATH: pathWithPrependedBin(ctx.binDir),
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_ISSUE_FIELDS_PATH: ctx.issueFieldsPath
    });
    assert.equal(inapplicableResult.status, "pass");

    const unavailableResult = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists",
      verify_issue_fields: true
    }, {
      PATH: pathWithPrependedBin(ctx.binDir),
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_ISSUE_FIELDS_FAIL: "Issue fields are unavailable",
      AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: "0,0"
    });
    assert.equal(unavailableResult.status, "pass");

    writeJson(ctx.issueFieldsPath, buildIssueFieldsPayload({ issueType: null }));
    const missingTypeFieldsResult = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists",
      verify_issue_fields: true
    }, {
      PATH: pathWithPrependedBin(ctx.binDir),
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_ISSUE_FIELDS_PATH: ctx.issueFieldsPath
    });
    assert.equal(missingTypeFieldsResult.status, "pass");
  })
));

const createPrCases = [
  {
    name: "validate-artifact platform-sync reports missing create-pr milestone as a soft audit",
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }], milestone: null }),
    expectedStatus: 0,
    auditId: "platform.milestone",
    message: [/PR #77 has no milestone set/]
  },
  {
    name: "validate-artifact platform-sync does not require a specific create-pr milestone",
    issuePayload: buildIssuePayload({ labels: [], body: "# Issue\n", milestone: { title: "0.7.1" } }),
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }], milestone: { title: "0.7.x" } }),
    expectedStatus: 0,
    message: []
  },
  {
    name: "validate-artifact platform-sync reports divergent PR in: labels as a soft audit",
    changedPath: "tests/unit/core/fixture.txt",
    issuePayload: buildIssuePayload({ labels: [{ name: "in: core" }], body: "# Issue\n" }),
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }, { name: "in: cli" }, { name: "in: core" }] }),
    expectedStatus: 0,
    auditId: "platform.in-labels-match-pr",
    message: [/in: labels mismatch/, /PR #77/, /Issue #65/]
  },
  {
    name: "validate-artifact platform-sync reports a missing create-pr type label as a soft audit",
    changedPath: "tests/unit/core/fixture.txt",
    taskOverrides: { type: "feature" },
    issuePayload: buildIssuePayload({ labels: [{ name: "in: core" }], body: "# Issue\n" }),
    prPayload: buildPrPayload({ labels: [{ name: "in: core" }] }),
    expectedStatus: 0,
    auditId: "platform.pr-type-label",
    message: [/Expected type label 'type: feature' not found on PR #77/]
  },
  {
    name: "validate-artifact platform-sync passes when create-pr includes the expected type label",
    changedPath: "tests/unit/core/fixture.txt",
    taskOverrides: { type: "feature" },
    issuePayload: buildIssuePayload({ labels: [{ name: "in: core" }], body: "# Issue\n" }),
    prPayload: buildPrPayload({ labels: [{ name: "type: feature" }, { name: "in: core" }] }),
    expectedStatus: 0
  },
  {
    name: "validate-artifact platform-sync skips create-pr type label verification without triage permission",
    taskOverrides: { type: "feature" },
    issuePayload: buildIssuePayload({ labels: [{ name: "in: core" }], body: "# Issue\n" }),
    prPayload: buildPrPayload({ labels: [{ name: "in: core" }] }),
    env: { GH_FAKE_PERMISSIONS: JSON.stringify({ triage: false, push: false }) },
    expectedStatus: 0
  },
  {
    name: "validate-artifact platform-sync reports a missing create-pr assignee as a soft audit",
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }], assignees: [] }),
    expectedStatus: 0,
    auditId: "platform.pr-assignee",
    message: [/PR #77 has no assignee/]
  },
  {
    name: "validate-artifact platform-sync skips create-pr assignee verification without push permission",
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }], assignees: [] }),
    env: { GH_FAKE_PERMISSIONS: JSON.stringify({ triage: true, push: false }) },
    expectedStatus: 0
  },
  {
    name: "validate-artifact platform-sync passes when create-pr summary comment exists on the PR",
    prPayload: buildPrPayload({ labels: [{ name: "type: enhancement" }] }),
    expectedStatus: 0
  },
  {
    name: "validate-artifact platform-sync reports a missing create-pr summary comment as a soft audit",
    prPayload: buildPrPayload(),
    prComments: [],
    expectedStatus: 0,
    auditId: "platform.pr-comment-marker",
    message: [/Expected PR comment marker/, /PR #77/]
  }
];

for (const c of createPrCases) {
  void test(c.name, () => withTempRoot("agent-infra-platform-sync-pr-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const changedPath = "changedPath" in c ? c.changedPath : undefined;
    if (changedPath) {
      write(path.join(tempRoot, changedPath), "fixture\n");
      const addResult = spawnSync("git", ["add", changedPath], {
        cwd: tempRoot,
        encoding: "utf8",
        env: gitSafeEnv()
      });
      assert.equal(addResult.status, 0, addResult.stderr);
      const commitResult = spawnSync("git", ["commit", "-qm", "fixture change"], {
        cwd: tempRoot,
        encoding: "utf8",
        env: gitSafeEnv()
      });
      assert.equal(commitResult.status, 0, commitResult.stderr);
    }
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      pr_delivery_fact: boundFactValue(77),
      ...c.taskOverrides
    }));
    writeJson(ctx.issuePath, c.issuePayload || buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.prPath, c.prPayload);
    writeJson(ctx.prCommentsPath, c.prComments ?? [{ body: summaryComment }]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", "create-pr"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_PR_PATH: ctx.prPath,
      GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
      GH_FAKE_ISSUE_NUMBER: "65",
      GH_FAKE_PR_NUMBER: "77",
      ...c.env
    });
    assert.equal(result.status, c.expectedStatus, result.stderr || result.stdout);
    const payload = assertPayloadStatus(result, {
      type: "platform-sync",
      status: "pass"
    });
    for (const matcher of c.message || []) {
      if (c.auditId) {
        const check = payload.checks.find((item) => item.checkId === c.auditId);
        assert.equal(check?.classification, 'soft');
        assert.equal(check?.effectiveStatus, 'pass');
        assert.match(String(check?.message), matcher);
      } else {
        assert.match(payload.message, matcher);
      }
    }
  }));
}

void test("validate-artifact platform-sync passes for complete-manual-validation when PR summary shows either passed manual-validation heading", () => (
  withTempRoot("agent-infra-platform-sync-manual-validation-pass-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = buildTaskContent({
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      pr_delivery_fact: boundFactValue(77)
    });
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.commentsPath, [{ body: buildTaskComment(taskId, taskContent) }]);

    for (const heading of ["### ✅ 人工验证已通过", "### ✅ Manual Validation Passed"]) {
      writeJson(ctx.prCommentsPath, [{
        body: [
          "<!-- sync-pr:TASK-20260328-000001:summary -->",
          "## Review Summary",
          "",
          heading,
          "",
          "- 验证说明：staging smoke passed"
        ].join("\n")
      }]);

      const result = await runValidatorWithFakeGh([
        "check",
        "platform-sync",
        ctx.taskDir,
        "--skill",
        "complete-manual-validation"
      ], ctx, {
        GH_FAKE_ISSUE_PATH: ctx.issuePath,
        GH_FAKE_COMMENTS_PATH: ctx.commentsPath,
        GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
        GH_FAKE_ISSUE_NUMBER: "65",
        GH_FAKE_PR_NUMBER: "77"
      });
      assert.equal(result.status, 0, `${heading}: ${result.stderr}`);
      assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    }
  })
));

void test("validate-artifact platform-sync fails for complete-manual-validation when PR summary lacks the passed heading", () => (
  withTempRoot("agent-infra-platform-sync-manual-validation-fail-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskContent = buildTaskContent({
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      pr_delivery_fact: boundFactValue(77)
    });
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.commentsPath, [{ body: buildTaskComment(taskId, taskContent) }]);
    writeJson(ctx.prCommentsPath, [{
      body: [
        "<!-- sync-pr:TASK-20260328-000001:summary -->",
        "## Review Summary",
        "",
        "### ⚠️ 需人工校验",
        "",
        "- staging smoke"
      ].join("\n")
    }]);

    const result = await runValidatorWithFakeGh([
      "check",
      "platform-sync",
      ctx.taskDir,
      "--skill",
      "complete-manual-validation"
    ], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_COMMENTS_PATH: ctx.commentsPath,
      GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
      GH_FAKE_ISSUE_NUMBER: "65",
      GH_FAKE_PR_NUMBER: "77"
    });
    assert.equal(result.status, 1);
    assertPayloadStatus(result, {
      type: "platform-sync",
      status: "fail",
      message: /missing required pattern/
    });
  })
));

const commitCases = [
  {
    name: "validate-artifact platform-sync skips for commit when task has no bound PR fact",
    taskOverrides: { platform_issue_identity: '\'{"kind":"number","value":65}\'' },
    useFakeGh: false,
    expectedStatus: 0,
    assertMessage: "Skipped: task has no verified bound pull request"
  },
  {
    name: "validate-artifact platform-sync passes for commit when summary comment exists on the PR",
    setupHead: true,
    prComments(sha: string) {
      return [{ body: summaryCommentWithSha(sha) }];
    },
    expectedStatus: 0
  },
  {
    name: "validate-artifact platform-sync fails for commit when summary comment last-commit metadata mismatches HEAD",
    setupHead: true,
    prComments() {
      return [{ body: "<!-- sync-pr:TASK-20260328-000001:summary -->\n<!-- last-commit: deadbee -->\n## Review Summary\n\nLooks good." }];
    },
    expectedStatus: 1,
    message: /last-commit metadata mismatch/
  },
  {
    name: "validate-artifact platform-sync fails for commit when summary comment last-commit metadata is missing",
    setupHead: true,
    prComments() {
      return [{ body: summaryComment }];
    },
    expectedStatus: 1,
    message: /missing '<!-- last-commit: <sha> -->' metadata/
  },
  {
    name: "validate-artifact platform-sync fails for commit when summary comment is missing on the PR",
    setupHead: true,
    prComments() {
      return [];
    },
    expectedStatus: 1,
    message: /Expected PR comment marker/
  }
];

for (const c of commitCases) {
  void test(c.name, () => withTempRoot("agent-infra-platform-sync-commit-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const headSha = c.setupHead ? createHeadCommit(tempRoot) : "";
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      ...(c.useFakeGh === false ? {} : { pr_delivery_fact: boundFactValue(77, headSha) }),
      ...c.taskOverrides
    }));
    if (c.useFakeGh !== false) {
      writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
      writeJson(ctx.prCommentsPath, c.prComments?.(headSha) || []);
    }

    const result = c.useFakeGh === false
      ? await runValidator(["check", "platform-sync", ctx.taskDir, "--skill", "commit"])
      : await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", "commit"], ctx, {
          GH_FAKE_ISSUE_PATH: ctx.issuePath,
          GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
          GH_FAKE_ISSUE_NUMBER: "65",
          GH_FAKE_PR_NUMBER: "77",
          ...(headSha ? { GH_FAKE_PR_HEAD_SHA: headSha } : {})
        });
    assert.equal(result.status, c.expectedStatus, result.stderr || result.stdout);
    const payload = assertPayloadStatus(result, {
      type: "platform-sync",
      status: c.expectedStatus === 0 ? "pass" : "fail"
    });
    if (c.assertMessage) {
      assert.equal(payload.message, c.assertMessage);
    }
    if (c.message) {
      assert.match(payload.message, c.message);
    }
  }));
}

void test("validate-artifact platform-sync passes for commit with last-commit from task branch worktree", () => (
  withTempRoot("agent-infra-platform-sync-commit-worktree-pass-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const branch = "agent-infra-feature-pr";
    const worktreePath = path.join(tempRoot, "sandbox-worktree");
    const mainSha = createHeadCommit(tempRoot);
    addWorktree(tempRoot, worktreePath, branch);
    const prSha = commitInWorktree(worktreePath, "sandbox commit");
    assert.notEqual(prSha, mainSha);
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ branch, platform_issue_identity: '\'{"kind":"number","value":65}\'', pr_delivery_fact: boundFactValue(77, prSha) }));
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.prCommentsPath, [{ body: summaryCommentWithSha(prSha) }]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", "commit"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
      GH_FAKE_ISSUE_NUMBER: "65",
      GH_FAKE_PR_NUMBER: "77",
      GH_FAKE_PR_HEAD_SHA: prSha
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
  })
));

void test("validate-artifact platform-sync falls back to taskDir HEAD when task branch is missing", () => (
  withTempRoot("agent-infra-platform-sync-commit-no-branch-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const mainSha = createHeadCommit(tempRoot);
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'', pr_delivery_fact: boundFactValue(77, mainSha) }));
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.prCommentsPath, [{ body: summaryCommentWithSha(mainSha) }]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", "commit"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
      GH_FAKE_ISSUE_NUMBER: "65",
      GH_FAKE_PR_NUMBER: "77",
      GH_FAKE_PR_HEAD_SHA: mainSha
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
  })
));

void test("validate-artifact platform-sync fails closed while computing in: labels for an unmatched task branch", () => (
  withTempRoot("agent-infra-platform-sync-commit-unmatched-branch-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const mainSha = createHeadCommit(tempRoot);
    write(path.join(tempRoot, ".agents", ".airc.json"), JSON.stringify({
      project: taskWorkspaceProject(tempRoot),
      platform: { type: "github" },
      labels: { in: { source: [".platform-sync-base"] } }
    }));
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({
      branch: "agent-infra-feature-missing",
      platform_issue_identity: '\'{"kind":"number","value":65}\'',
      pr_delivery_fact: boundFactValue(77, mainSha)
    }));
    writeJson(ctx.issuePath, buildIssuePayload({ labels: [], body: "# Issue\n" }));
    writeJson(ctx.prCommentsPath, [{ body: summaryCommentWithSha(mainSha) }]);

    const result = await runValidatorWithFakeGh(["check", "platform-sync", ctx.taskDir, "--skill", "commit"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_PR_COMMENTS_PATH: ctx.prCommentsPath,
      GH_FAKE_ISSUE_NUMBER: "65",
      GH_FAKE_PR_NUMBER: "77",
      GH_FAKE_PR_HEAD_SHA: mainSha
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = assertPayloadStatus(result, { type: "platform-sync", status: "pass" });
    const inLabels = payload.checks.find((check) => check.checkId === "platform.in-labels-computed");
    assert.ok(inLabels);
    assert.equal(inLabels.status, "fail");
    assert.match(String(inLabels.message), /not checked out in a usable worktree/);
  })
));

void test("validate-artifact platform-sync blocks after retry exhaustion on gh network errors", () => (
  withTempRoot("agent-infra-gate-blocked-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const taskDir = ctx.taskDir;
    const verifyConfig = path.join(tempRoot, ".agents", "skills", "code-task", "config");
    fs.mkdirSync(verifyConfig, { recursive: true });
    fs.copyFileSync(filePath(".agents/skills/code-task/config/verify.json"), path.join(verifyConfig, "verify.json"));
    const binDir = path.join(tempRoot, "bin");
    const ghPath = path.join(binDir, "gh");
    const ghScriptPath = path.join(binDir, "gh.js");
    write(path.join(taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
    write(path.join(taskDir, "code.md"), loadFixture("valid-code.md"));
    attachArtifactCompletionFact(taskDir, "code");
    write(ghScriptPath, "console.error('network timeout');\nprocess.exit(1);\n");
    writeNodeCommandShim(ghPath, ghScriptPath);

    const result = await runValidator(["gate", "code-task", taskDir, "code.md"], {
      env: {
        PATH: pathWithPrependedBin(binDir),
        AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: "0,0"
      }
    });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    const payload = parseValidatorPayload(result.stdout);
    assert.equal(payload.gate, "blocked");
    const githubCheck = payload.checks.find((check) => check.type === "platform-sync");
    if (!githubCheck) {
      throw new Error("expected platform-sync check");
    }
    assert.equal(githubCheck.status, "blocked");
    assert.equal(githubCheck.fail_type, "network_error");
  })
));

const retryCases = [
  {
    name: "validate-artifact platform-sync retries upstream repo lookup on transient gh failure",
    prefix: "agent-infra-platform-sync-retry-upstream-",
    matcher: "api repos/fitlab-ai/agent-infra"
  },
  {
    name: "validate-artifact platform-sync retries capability context lookup on transient gh failure",
    prefix: "agent-infra-platform-sync-retry-permissions-",
    matcher: "api repos/fitlab-ai/agent-infra"
  }
];

for (const c of retryCases) {
  void test(c.name, () => withTempRoot(c.prefix, async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    const counterPath = path.join(tempRoot, "transient.count");
    const taskContent = buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' });
    const artifactContent = loadFixture("valid-code.md");
    write(path.join(ctx.taskDir, "task.md"), taskContent);
    write(path.join(ctx.taskDir, "code.md"), artifactContent);
    attachArtifactCompletionFact(ctx.taskDir, "code");
    writeJson(ctx.issuePath, buildIssuePayload());
    writeJson(ctx.commentsPath, [
      { body: buildArtifactComment(taskId, "code.md", "实现报告", artifactContent) },
      { body: buildTaskComment(taskId, fs.readFileSync(path.join(ctx.taskDir, "task.md"), "utf8")) }
    ]);
    write(counterPath, "1");

    const result = await runValidatorWithFakeGh(["gate", "code-task", ctx.taskDir, "code.md"], ctx, {
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_COMMENTS_PATH: ctx.commentsPath,
      GH_FAKE_TRANSIENT_FAIL_MATCHER: c.matcher,
      GH_FAKE_TRANSIENT_FAIL_COUNTER_FILE: counterPath,
      AGENT_INFRA_PLATFORM_RETRY_DELAYS_MS: "0,0"
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.readFileSync(counterPath, "utf8").trim(), "0");
    assert.equal(parseValidatorPayload(result.stdout).gate, "pass");
  }));
}

void test("platform-sync reports status labels on closed issues as a soft audit without triage permission", async () => (
  withTempRoot("agent-infra-platform-sync-closed-status-", async (tempRoot) => {
    const ctx = setupPlatformSyncEnv(tempRoot);
    write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
    writeJson(ctx.issuePath, buildIssuePayload({
      state: "CLOSED",
      labels: [{ name: "status: in-progress" }, { name: "priority: high" }]
    }));

    const result = await runPlatformSyncAdapter(ctx.taskDir, {
      when: "platform_issue_identity_exists"
    }, {
      PATH: pathWithPrependedBin(ctx.binDir),
      AGENT_INFRA_GH_BIN: process.execPath,
      AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
      GH_FAKE_ISSUE_PATH: ctx.issuePath,
      GH_FAKE_PERMISSIONS: JSON.stringify({ triage: false, push: false })
    });

    assert.equal(result.status, "pass");
    const closedLabel = result.subchecks.find((check: { checkId?: string }) => check.checkId === "platform.closed-status-labels");
    assert.equal(closedLabel?.status, "fail");
    assert.equal(closedLabel?.classification, "soft");
  })
));

for (const issuePayload of [
  buildIssuePayload({ state: "CLOSED", labels: [{ name: "priority: high" }] }),
  buildIssuePayload({ state: "OPEN", labels: [{ name: "status: in-progress" }] })
]) {
  void test(`platform-sync accepts lifecycle status state for ${issuePayload.state.toLowerCase()} issues`, async () => (
    withTempRoot("agent-infra-platform-sync-valid-status-", async (tempRoot) => {
      const ctx = setupPlatformSyncEnv(tempRoot);
      write(path.join(ctx.taskDir, "task.md"), buildTaskContent({ platform_issue_identity: '\'{"kind":"number","value":65}\'' }));
      writeJson(ctx.issuePath, issuePayload);

      const result = await runPlatformSyncAdapter(ctx.taskDir, {
        when: "platform_issue_identity_exists"
      }, {
        PATH: pathWithPrependedBin(ctx.binDir),
        AGENT_INFRA_GH_BIN: process.execPath,
        AGENT_INFRA_GH_ARGS_JSON: JSON.stringify([ctx.ghPath]),
        GH_FAKE_ISSUE_PATH: ctx.issuePath
      });

      assert.equal(result.status, "pass");
    })
  ));
}
