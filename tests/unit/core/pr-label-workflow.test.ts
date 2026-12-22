import test from "node:test";
import assert from "node:assert/strict";

import { read } from "../../helpers.ts";

const workflowTargets = [
  ".github/workflows/pr-label.yml",
  "templates/.github/workflows/pr-label.yml"
];

void test("distributed pr-label workflow uses the stable published package", () => {
  const template = read(workflowTargets[1]!);
  assert.match(template, /npm exec --yes --package="@fitlab-ai\/agent-infra@latest" -- agent-infra-internal platform-pr sync-in-labels/);
});

void test("pr-label workflow reacts to PR open and synchronize events", () => {
  workflowTargets.forEach((relativePath) => {
    const content = read(relativePath);

    assert.match(content, /pull_request(?:_target)?:\s*[\s\S]*types:\s*\[opened, synchronize\]/, `${relativePath} should react to opened and synchronize events`);
    assert.match(content, /group: pr-label-\$\{\{ github\.event\.pull_request\.number \}\}/, `${relativePath} should serialize runs per PR`);
  });
});

void test("pr-label workflow delegates in-label authority and backfills assignees", () => {
  workflowTargets.forEach((relativePath) => {
    const content = read(relativePath);

    assert.match(content, /issues: write/, `${relativePath} should request issue write permission for PR labels`);
    assert.match(content, /pull-requests: write/, `${relativePath} should request pull request write permission for assignee updates`);
    assert.match(content, /ASSIGNEES_JSON: \$\{\{ toJSON\(github\.event\.pull_request\.assignees\) \}\}/, `${relativePath} should inspect current assignees from the event payload`);
    assert.match(content, /--add-assignee "\$CREATOR"/, `${relativePath} should assign the PR creator when no assignee exists`);
  });
  const template = read(workflowTargets[1]!);
  assert.match(template, /--pr "\$PR_NUMBER"/);
  assert.match(template, /platform-pr sync-in-labels/);
});
