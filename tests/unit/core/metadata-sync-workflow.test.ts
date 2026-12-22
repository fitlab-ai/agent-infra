import test from "node:test";
import assert from "node:assert/strict";

import { read } from "../../helpers.ts";

const workflowTargets = [
  ".github/workflows/metadata-sync.yml",
  "templates/.github/workflows/metadata-sync.yml"
];

void test("metadata-sync workflow template stays in sync with the root workflow", () => {
  const [rootPath = "", templatePath = ""] = workflowTargets;

  assert.equal(read(rootPath), read(templatePath));
});

void test("metadata-sync workflow listens to task comment create and edit events and skips PR comments", () => {
  workflowTargets.forEach((relativePath) => {
    const content = read(relativePath);

    assert.match(content, /issue_comment:\s*[\s\S]*types:\s*\[created, edited\]/, `${relativePath} should react to created and edited issue comments`);
    assert.match(content, /if: \$\{\{ !github\.event\.issue\.pull_request \}\}/, `${relativePath} should skip PR comment events`);
    assert.match(content, /<!-- sync-issue:TASK-\[0-9\]\{8\}-\[0-9\]\{6\}:task -->/, `${relativePath} should only process synced task comments`);
  });
});

void test("metadata-sync workflow syncs type labels and organization issue types", () => {
  workflowTargets.forEach((relativePath) => {
    const content = read(relativePath);

    assert.match(content, /Checkout shared scripts/, `${relativePath} should check out the shared workflow scripts before syncing type labels`);
    assert.match(content, /\.github\/scripts\/sync-labels-to-set\.sh/, `${relativePath} should delegate type label sync to the shared script`);
    assert.match(content, /--prefix "type:"/, `${relativePath} should scope type label syncs to the type: prefix`);
    assert.match(content, /--target "\$TYPE_LABEL"/, `${relativePath} should pass the mapped type label as the target set`);
    assert.match(content, /dependency-upgrade\) +TYPE_LABEL="type: dependency-upgrade"/, `${relativePath} should map dependency-upgrade to the matching label`);
    assert.match(content, /OWNER_TYPE=\$\(gh api "repos\/\$GITHUB_REPOSITORY" --jq '\.owner\.type \/\/ empty'/, `${relativePath} should detect the repository owner type`);
    assert.match(content, /if \[ "\$OWNER_TYPE" != "Organization" \]; then[\s\S]*exit 0[\s\S]*fi/, `${relativePath} should skip Issue Type sync outside organization repositories`);
    assert.match(content, /feature\|enhancement\) ISSUE_TYPE="Feature"/, `${relativePath} should map feature-like task types to the Feature issue type`);
    assert.match(content, /\*\) +ISSUE_TYPE="Task"/, `${relativePath} should fall back to the Task issue type`);
    assert.match(content, /gh api "repos\/\$GITHUB_REPOSITORY\/issues\/\$ISSUE_NUMBER"[\s\S]*-f type="\$ISSUE_TYPE"/, `${relativePath} should patch the mapped Issue Type when supported`);
  });
});

void test("metadata-sync workflow only replaces type labels when the mapped label is known", () => {
  workflowTargets.forEach((relativePath) => {
    const content = read(relativePath);

    assert.match(
      content,
      /if \[ -n "\$TYPE_LABEL" \]; then[\s\S]*\.github\/scripts\/sync-labels-to-set\.sh[\s\S]*--prefix "type:"[\s\S]*--target "\$TYPE_LABEL"[\s\S]*fi/,
      `${relativePath} should skip removing labels when the type value has no known mapping`
    );
  });
});
