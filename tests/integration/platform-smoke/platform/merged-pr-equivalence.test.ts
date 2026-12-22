import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { resolveMergeDomain, resolveReviewedHeadRelation } from "../../../../lib/platform/merged-pr-equivalence.ts";
import { inspectPlatformPullRequestByNumber } from "../../../../lib/platform/pull-requests.ts";
import type { PullRequestSnapshot } from "../../../../lib/platform/pull-requests.ts";
import { createTempDir, filePath, gitSafeEnv } from "../../../helpers.ts";

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", env: gitSafeEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writeCommit(root: string, content: string, message: string): string {
  fs.writeFileSync(path.join(root, "file.txt"), content);
  git(root, ["add", "file.txt"]);
  git(root, ["commit", "-qm", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function commitTree(root: string, tree: string, parents: string[], message: string): string {
  return git(root, ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message]);
}

function fixture() {
  const root = createTempDir("merged-pr-equivalence-");
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  const base = writeCommit(root, "base\n", "base");
  git(root, ["switch", "-qc", "feature"]);
  const head = writeCommit(root, "base\nreviewed\n", "reviewed");
  git(root, ["switch", "-q", "master"]);
  writeCommit(root, "base\nreviewed\n", "land reviewed change");
  const merge = git(root, ["rev-parse", "HEAD"]);
  const pullRequest: PullRequestSnapshot = {
    repository: "o/r", number: 1, nodeId: "PR_1", url: "https://example.test/1",
    state: "closed", title: "", body: "", draft: false,
    head: { repository: "o/r", ref: "feature", sha: head },
    base: { repository: "o/r", ref: "master", sha: base },
    mergedAt: "2026-07-25T00:00:00Z", mergeCommitSha: merge,
    labels: [], assignees: [], milestone: null
  };
  return { root, base, head, merge, pullRequest, defaultBranch: "master" };
}

function associations(root: string, pullRequest: PullRequestSnapshot) {
  const domain = resolveMergeDomain(root, pullRequest.head.sha, pullRequest.mergeCommitSha!);
  if (domain.status !== "ok") return new Map();
  return new Map(domain.commits.map((sha, index) => [sha, { repository: pullRequest.repository, pullRequestNumbers: index === domain.commits.length - 1 ? [pullRequest.number] : [] }]));
}

void test("accepts a strict reviewed head match", () => {
  const f = fixture();
  try {
    f.pullRequest.state = "open";
    f.pullRequest.mergedAt = null;
    f.pullRequest.mergeCommitSha = null;
    assert.deepEqual(resolveReviewedHeadRelation({
      gitRoot: f.root,
      comparisonHead: f.head,
      lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    }), {
      status: "strict",
      reviewedHead: f.head
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

function advancedTargetFixture() {
  const root = createTempDir("merged-pr-equivalence-advanced-");
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  const mergeBase = writeCommit(root, "base\nanchor\n", "base");
  git(root, ["switch", "-qc", "feature"]);
  const head = writeCommit(root, "base\nanchor\nreviewed\n", "reviewed");
  git(root, ["switch", "-q", "master"]);
  const advancedBase = writeCommit(root, "advanced\nbase\nanchor\n", "advance target");
  writeCommit(root, "advanced\nbase\nanchor\nreviewed\n", "land reviewed change");
  const merge = git(root, ["rev-parse", "HEAD"]);
  const pullRequest: PullRequestSnapshot = {
    repository: "o/r", number: 1, nodeId: "PR_1", url: "https://example.test/1",
    state: "closed", title: "", body: "", draft: false,
    head: { repository: "o/r", ref: "feature", sha: head },
    base: { repository: "o/r", ref: "master", sha: advancedBase },
    mergedAt: "2026-07-25T00:00:00Z", mergeCommitSha: merge,
    labels: [], assignees: [], milestone: null
  };
  return { root, mergeBase, advancedBase, head, merge, pullRequest, defaultBranch: "master" };
}

void test("accepts an authoritative content-equivalent merged-range merge", () => {
  const f = fixture();
  try {
    assert.deepEqual(resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: f.merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    }), {
      status: "merged-equivalent",
      reviewedHead: f.head,
      mergeCommit: f.merge,
      comparisonHead: f.merge
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("accepts an empty reviewed delta only for the reviewed head and matching merge tree", () => {
  const f = fixture();
  try {
    const tree = git(f.root, ["rev-parse", `${f.base}^{tree}`]);
    const merge = commitTree(f.root, tree, [f.base], "empty reviewed delta landing");
    f.pullRequest.head.sha = f.base;
    f.pullRequest.base.sha = f.base;
    f.pullRequest.mergeCommitSha = merge;
    const identity = new Map([[merge, { repository: f.pullRequest.repository, pullRequestNumbers: [f.pullRequest.number] }]]);
    const input = {
      gitRoot: f.root,
      comparisonHead: merge,
      lastReviewedCommit: f.base,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: identity
    };

    assert.equal(resolveReviewedHeadRelation(input).status, "merged-equivalent");
    assert.equal(resolveReviewedHeadRelation({ ...input, lastReviewedCommit: f.head }).status, "failed");

    const differentTree = git(f.root, ["rev-parse", `${f.head}^{tree}`]);
    const mismatchedMerge = commitTree(f.root, differentTree, [f.base], "empty delta with different tree");
    f.pullRequest.mergeCommitSha = mismatchedMerge;
    const mismatch = resolveReviewedHeadRelation({
      ...input,
      comparisonHead: mismatchedMerge,
      associations: new Map([[mismatchedMerge, { repository: f.pullRequest.repository, pullRequestNumbers: [f.pullRequest.number] }]])
    });
    assert.equal(mismatch.status, "failed");
    assert.equal(mismatch.code, "PR_MERGE_CONTENT_MISMATCH");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("accepts reviewed gitlink updates and deletions without requiring commit objects as blobs", () => {
  for (const change of ["update", "delete"] as const) {
    const root = createTempDir(`merged-pr-gitlink-${change}-`);
    try {
      git(root, ["init", "-q", "-b", "master"]);
      git(root, ["config", "user.name", "Test"]);
      git(root, ["config", "user.email", "test@example.com"]);
      const oldSubmoduleCommit = writeCommit(root, "submodule old\n", "old submodule commit");
      git(root, ["update-index", "--add", "--cacheinfo", `160000,${oldSubmoduleCommit},submodule`]);
      git(root, ["commit", "-qm", "add gitlink"]);
      const base = git(root, ["rev-parse", "HEAD"]);
      const newSubmoduleCommit = commitTree(root, git(root, ["rev-parse", `${oldSubmoduleCommit}^{tree}`]), [oldSubmoduleCommit], "new submodule commit");
      git(root, ["switch", "-qc", "feature"]);
      if (change === "update") git(root, ["update-index", "--cacheinfo", `160000,${newSubmoduleCommit},submodule`]);
      else git(root, ["update-index", "--force-remove", "submodule"]);
      git(root, ["commit", "-qm", `reviewed gitlink ${change}`]);
      const head = git(root, ["rev-parse", "HEAD"]);
      const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
      const merge = commitTree(root, tree, [base], `land gitlink ${change}`);
      const pullRequest: PullRequestSnapshot = {
        repository: "o/r", number: 1, nodeId: "PR_1", url: "https://example.test/1",
        state: "closed", title: "", body: "", draft: false,
        head: { repository: "o/r", ref: "feature", sha: head },
        base: { repository: "o/r", ref: "master", sha: base },
        mergedAt: "2026-07-25T00:00:00Z", mergeCommitSha: merge,
        labels: [], assignees: [], milestone: null
      };

      const result = resolveReviewedHeadRelation({
        gitRoot: root,
        comparisonHead: merge,
        lastReviewedCommit: head,
        pullRequest,
        defaultBranch: pullRequest.base.ref,
        associations: new Map([[merge, { repository: pullRequest.repository, pullRequestNumbers: [pullRequest.number] }]])
      });
      assert.equal(result.status, "merged-equivalent", `${change}: ${JSON.stringify(result)}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

void test("fails closed for a non-default target and incomplete commit identity evidence", () => {
  const f = fixture();
  try {
    const input = {
      gitRoot: f.root,
      comparisonHead: f.merge,
      lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: "other",
      associations: associations(f.root, f.pullRequest)
    };
    const nonDefault = resolveReviewedHeadRelation(input);
    assert.equal(nonDefault.status, "failed");
    assert.equal(nonDefault.code, "PR_MERGE_IDENTITY_INVALID");

    const incomplete = resolveReviewedHeadRelation({ ...input, defaultBranch: f.pullRequest.base.ref, associations: new Map() });
    assert.equal(incomplete.status, "blocked");
    assert.equal(incomplete.code, "PR_MERGE_GIT_EVIDENCE_UNAVAILABLE");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("accepts an equivalent merged-range after the target advances in the same file", () => {
  const f = advancedTargetFixture();
  try {
    assert.notEqual(f.pullRequest.base.sha, f.mergeBase);
    assert.deepEqual(resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: f.merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    }), {
      status: "merged-equivalent",
      reviewedHead: f.head,
      mergeCommit: f.merge,
      comparisonHead: f.merge
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("accepts a normalized merged-range snapshot supplied by a custom platform provider", async () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, ".agents"));
    fs.writeFileSync(path.join(f.root, ".agents", ".airc.json"), JSON.stringify({
      platform: {
        type: "custom-merge-test",
        providers: {
          "custom-merge-test": {
            source: filePath("tests/fixtures/platform-providers/remote-evidence-provider.mjs"),
            config: { pullRequests: { "1": f.pullRequest } }
          }
        }
      }
    }));
    const inspected = await inspectPlatformPullRequestByNumber(1, { cwd: f.root });
    assert.equal(inspected.status, "no-op", JSON.stringify(inspected.error));
    assert.ok(inspected.pullRequest);
    assert.deepEqual(resolveReviewedHeadRelation({
      gitRoot: f.root,
      comparisonHead: f.merge,
      lastReviewedCommit: f.head,
      pullRequest: inspected.pullRequest,
      defaultBranch: inspected.pullRequest.base.ref,
      associations: associations(f.root, inspected.pullRequest)
    }), {
      status: "merged-equivalent",
      reviewedHead: f.head,
      mergeCommit: f.merge,
      comparisonHead: f.merge
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("fails closed for changed merged-range content and accepts later target changes", () => {
  const changed = fixture();
  try {
    git(changed.root, ["reset", "--hard", `${changed.merge}^`]);
    writeCommit(changed.root, "base\ndifferent\n", "different merged-range");
    changed.pullRequest.mergeCommitSha = git(changed.root, ["rev-parse", "HEAD"]);
    const mismatch = resolveReviewedHeadRelation({
      gitRoot: changed.root, comparisonHead: changed.pullRequest.mergeCommitSha,
      lastReviewedCommit: changed.head, pullRequest: changed.pullRequest,
      defaultBranch: changed.pullRequest.base.ref,
      associations: associations(changed.root, changed.pullRequest)
    });
    assert.equal(mismatch.status, "failed");
    assert.equal(mismatch.code, "PR_MERGE_CONTENT_MISMATCH");
    assert.equal(mismatch.message, "Replayed reviewed PR content differs from the authoritative merge tree");
  } finally {
    fs.rmSync(changed.root, { recursive: true, force: true });
  }

  const later = fixture();
  try {
    const localHead = writeCommit(later.root, "base\nreviewed\nlater\n", "later");
    const result = resolveReviewedHeadRelation({
      gitRoot: later.root, comparisonHead: localHead, lastReviewedCommit: later.head,
      pullRequest: later.pullRequest,
      defaultBranch: later.pullRequest.base.ref,
      associations: associations(later.root, later.pullRequest)
    });
    assert.deepEqual(result, {
      status: "merged-equivalent",
      reviewedHead: later.head,
      mergeCommit: later.merge,
      comparisonHead: localHead
    });
  } finally {
    fs.rmSync(later.root, { recursive: true, force: true });
  }
});

void test("fails closed for whitespace-only merged-range content drift", () => {
  const f = fixture();
  try {
    git(f.root, ["reset", "--hard", `${f.merge}^`]);
    const merge = writeCommit(f.root, "base\nreviewed \n", "whitespace drift");
    f.pullRequest.mergeCommitSha = merge;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_CONTENT_MISMATCH");
    assert.equal(result.message, "Replayed reviewed PR content differs from the authoritative merge tree");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("fails closed when the reviewed patch conflicts with the merged-range parent", () => {
  const f = fixture();
  try {
    git(f.root, ["reset", "--hard", f.base]);
    writeCommit(f.root, "target change\n", "advance target");
    const candidateBase = git(f.root, ["rev-parse", "HEAD"]);
    const merge = writeCommit(f.root, "reviewed change\n", "manual merged-range");
    f.pullRequest.base.sha = candidateBase;
    f.pullRequest.mergeCommitSha = merge;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_CONTENT_MISMATCH");
    assert.equal(
      result.message,
      "Reviewed PR patch cannot be replayed without conflicts, so content equivalence cannot be established"
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("rejects merged-range histories without a unique merge base", () => {
  const f = fixture();
  try {
    git(f.root, ["switch", "--orphan", "unrelated"]);
    const candidateBase = writeCommit(f.root, "unrelated\n", "unrelated root");
    const merge = writeCommit(f.root, "unrelated\nreviewed\n", "unrelated merged-range");
    f.pullRequest.base.sha = candidateBase;
    f.pullRequest.mergeCommitSha = merge;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_TOPOLOGY_INVALID");
    assert.equal(result.message, "Reviewed head and PR merge end first parent do not have a unique merge base");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("rejects merged-range histories with multiple best merge bases", () => {
  const f = fixture();
  try {
    const tree = git(f.root, ["rev-parse", `${f.base}^{tree}`]);
    const firstSide = commitTree(f.root, tree, [f.base], "first side");
    const secondSide = commitTree(f.root, tree, [f.base], "second side");
    const reviewedHead = commitTree(f.root, tree, [firstSide, secondSide], "reviewed head");
    const candidateBase = commitTree(f.root, tree, [secondSide, firstSide], "merged-range parent");
    const merge = commitTree(f.root, tree, [candidateBase], "merged-range");
    f.pullRequest.head.sha = reviewedHead;
    f.pullRequest.base.sha = candidateBase;
    f.pullRequest.mergeCommitSha = merge;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: merge, lastReviewedCommit: reviewedHead,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_TOPOLOGY_INVALID");
    assert.equal(result.message, "Reviewed head and PR merge end first parent do not have a unique merge base");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("blocks when authoritative merge objects are missing", () => {
  const f = fixture();
  try {
    f.pullRequest.base.sha = "f".repeat(40);
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root, comparisonHead: f.merge, lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.code, "PR_MERGE_OBJECT_MISSING");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("rejects a merge commit outside authoritative target history", () => {
  const f = fixture();
  try {
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root,
      comparisonHead: f.base,
      lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_TARGET_MISMATCH");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("accepts the target PR at the end of a first-parent range with two-parent commits", () => {
  const f = fixture();
  try {
    git(f.root, ["reset", "--hard", f.base]);
    git(f.root, ["merge", "--no-ff", "-qm", "merge", "feature"]);
    const mergeCommit = git(f.root, ["rev-parse", "HEAD"]);
    f.pullRequest.mergeCommitSha = mergeCommit;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root,
      comparisonHead: mergeCommit,
      lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: associations(f.root, f.pullRequest)
    });
    assert.equal(result.status, "merged-equivalent");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

void test("rejects a target PR identity that breaks and reappears inside the bounded range", () => {
  const f = fixture();
  try {
    git(f.root, ["reset", "--hard", f.base]);
    const first = writeCommit(f.root, "base\nfirst\n", "first target commit");
    const middle = writeCommit(f.root, "base\nfirst\nother\n", "other PR commit");
    const end = writeCommit(f.root, "base\nfirst\nother\nreviewed\n", "last target commit");
    f.pullRequest.mergeCommitSha = end;
    const result = resolveReviewedHeadRelation({
      gitRoot: f.root,
      comparisonHead: end,
      lastReviewedCommit: f.head,
      pullRequest: f.pullRequest,
      defaultBranch: f.pullRequest.base.ref,
      associations: new Map([
        [first, { repository: "o/r", pullRequestNumbers: [1] }],
        [middle, { repository: "o/r", pullRequestNumbers: [2] }],
        [end, { repository: "o/r", pullRequestNumbers: [1] }]
      ])
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "PR_MERGE_IDENTITY_INVALID");
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
