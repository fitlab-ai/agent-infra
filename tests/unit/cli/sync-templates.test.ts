import { taskWorkspaceRoot } from '../../helpers.ts';
import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import { createTempDir, loadFreshEsm, onPlatforms, supportsPosixModeBits } from "../../helpers.ts";
import type { SyncTemplatesModule } from "../../helpers.ts";
import { createAgentClientManifest } from "../../../lib/agent-clients/registry.ts";

type TestSyncTemplatesModule = Omit<SyncTemplatesModule, "syncTemplates"> & {
  syncTemplates: (this: void, ...args: Parameters<SyncTemplatesModule["syncTemplates"]>) => ReturnType<SyncTemplatesModule["syncTemplates"]>;
};
type ManagedBaselinesConfig = { files: { managedBaselines: Record<string, string> } };
type SkillsConfig = { skills: { registrations: unknown } };

function writeFile(root: string, relativePath: string, content: string) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

function writeJson(root: string, relativePath: string, value: unknown) {
  const normalized = relativePath === ".agents/.airc.json"
    && typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && !("agentClients" in value)
    && !("tuis" in value)
    ? {
      agentClients: [
        { id: "claude-code", enabled: true, installInSandbox: true },
        { id: "codex", enabled: true, installInSandbox: true },
        { id: "antigravity-cli", enabled: true, installInSandbox: true },
        { id: "opencode", enabled: true, installInSandbox: true },
        { id: "traecli", enabled: true, installInSandbox: true }
      ],
      ...(value as Record<string, unknown>)
    }
    : value;
  writeFile(root, relativePath, `${JSON.stringify(normalized, null, 2)}\n`);
}

function normalize(targetPath: string) {
  return targetPath.replace(/\\/g, "/");
}

function createTemplateInstall(tmpDir: string, version: string = "0.0.0-test") {
  const installRoot = path.join(tmpDir, "install");
  const templateRoot = path.join(installRoot, "templates");

  fs.mkdirSync(templateRoot, { recursive: true });
  writeJson(installRoot, "package.json", {
    name: "@fitlab-ai/agent-infra",
    version
  });
  return { installRoot, templateRoot };
}

const HISTORICAL_WORKSPACE_README = `# AI Workspace

This directory is the runtime workspace for multi-AI collaboration. All contents are **git-ignored** except for this README and \`.gitkeep\` files.

## Directory Structure

\`\`\`
.agents/workspace/
  active/           # Currently active tasks and handoff documents
  blocked/          # Tasks that are blocked and waiting for resolution
  completed/        # Completed tasks (kept for reference)
  logs/             # Collaboration logs and session records
\`\`\`

## Usage

- **active/**: Place task files here when work begins. Move them to \`completed/\` or \`blocked/\` as appropriate.
- **blocked/**: Move tasks here when they cannot proceed. Document the blocker in the task file.
- **completed/**: Move tasks here when they are done. These serve as a historical record.
- **logs/**: Store session logs, AI conversation exports, or collaboration notes.

## Important

- Contents of this directory are **not version-controlled** (git-ignored).
- Do not store anything here that needs to be shared via git.
- Templates and workflow definitions belong in \`.agents/\`, not here.
`;

void test("syncTemplates creates runtime workspace states and retires only provably official files", async () => {
  const tmpDir = createTempDir("ai-collab-runtime-workspace-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const ownedRoot = path.join(tmpDir, "owned");
    const officialRoot = path.join(tmpDir, "official");
    const unownedRoot = path.join(tmpDir, "unowned");
    for (const [root, managed, content] of [
      [ownedRoot, [".agents/workspace/README.md"], "local workspace notes\n"],
      [officialRoot, [".agents/workspace/README.md"], HISTORICAL_WORKSPACE_README],
      [unownedRoot, [], "local workspace notes\n"]
    ] as const) {
      writeJson(root, ".agents/.airc.json", {
        project: `sync-${path.basename(root)}`, org: "acme", language: "en", platform: { type: "none" },
        files: { managed, merged: [], ejected: [] }
      });
      writeFile(root, ".agents/workspace/README.md", content);
    }
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const owned = syncTemplates(ownedRoot, templateRoot);
    const official = syncTemplates(officialRoot, templateRoot);
    const unowned = syncTemplates(unownedRoot, templateRoot);

    for (const state of ["active", "blocked", "completed", "archive"]) {
      assert.equal(fs.statSync(path.join(taskWorkspaceRoot(ownedRoot),  state)).isDirectory(), true);
    }
    assert.equal(fs.readFileSync(path.join(ownedRoot, ".agents", "workspace", "README.md"), "utf8"), "local workspace notes\n");
    assert.ok(owned.registryRemoved.some((entry) => entry.entry === ".agents/workspace/README.md" && entry.list === "managed"));
    assert.ok(owned.managed.protected.some((entry) => entry.target === ".agents/workspace/README.md" && entry.reason === "unknown-origin"));
    assert.equal(fs.existsSync(path.join(officialRoot, ".agents", "workspace", "README.md")), false);
    assert.ok(official.managed.removed.includes(".agents/workspace/README.md"));
    assert.equal(fs.readFileSync(path.join(unownedRoot, ".agents", "workspace", "README.md"), "utf8"), "local workspace notes\n");
    assert.ok(unowned.managed.protected.some((entry) => entry.target === ".agents/workspace/README.md" && entry.reason === "unknown-origin"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates retires a recorded-baseline file and protects one that drifted from it", async () => {
  const tmpDir = createTempDir("ai-collab-retired-baseline-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const pristine = "# project workspace\n";
    const matchedRoot = path.join(tmpDir, "matched");
    const driftedRoot = path.join(tmpDir, "drifted");
    for (const [root, content] of [[matchedRoot, pristine], [driftedRoot, "# edited by hand\n"]] as const) {
      writeJson(root, ".agents/.airc.json", {
        project: `sync-${path.basename(root)}`, org: "acme", language: "en", platform: { type: "none" },
        files: {
          managed: [".agents/workspace/README.md"],
          merged: [],
          ejected: [],
          managedBaselines: {
            ".agents/workspace/README.md": `sha256:${createHash("sha256").update(pristine).digest("hex")}`
          }
        }
      });
      writeFile(root, ".agents/workspace/README.md", content);
    }
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const matched = syncTemplates(matchedRoot, templateRoot);
    const drifted = syncTemplates(driftedRoot, templateRoot);

    assert.equal(fs.existsSync(path.join(matchedRoot, ".agents", "workspace", "README.md")), false);
    assert.ok(matched.managed.removed.includes(".agents/workspace/README.md"));
    assert.equal(fs.readFileSync(path.join(driftedRoot, ".agents", "workspace", "README.md"), "utf8"), "# edited by hand\n");
    assert.ok(drifted.managed.protected.some((entry) =>
      entry.target === ".agents/workspace/README.md" && entry.reason === "user-modified"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates retires generated Trae skill mirrors and preserves local files", async () => {
  const tmpDir = createTempDir("agent-infra-retired-trae-skills-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const projectRoot = path.join(tmpDir, "project");
    const generated = "generated mirror\n";
    const drifted = "edited mirror\n";
    const baseline = `sha256:${createHash("sha256").update(generated).digest("hex")}`;
    const outsidePath = path.join(tmpDir, "outside.txt");
    const traversalKey = ".trae/skills/../../../outside.txt";
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      files: {
        managed: [".agents/skills/", ".trae/skills/"],
        merged: [],
        ejected: [],
        managedBaselines: {
          ".trae/skills/generated.md": baseline,
          ".trae/skills/drifted.md": baseline,
          [traversalKey]: baseline
        }
      }
    });
    writeFile(projectRoot, ".trae/skills/generated.md", generated);
    writeFile(projectRoot, ".trae/skills/drifted.md", drifted);
    writeFile(projectRoot, ".trae/skills/local.md", "local skill\n");
    fs.writeFileSync(outsidePath, generated, "utf8");

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const first = syncTemplates(projectRoot, templateRoot);
    const second = syncTemplates(projectRoot, templateRoot);

    assert.ok(first.registryRemoved.some((entry) =>
      entry.entry === ".trae/skills/" && entry.list === "managed"));
    assert.equal(fs.existsSync(path.join(projectRoot, ".trae/skills/generated.md")), false);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".trae/skills/drifted.md"), "utf8"), drifted);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".trae/skills/local.md"), "utf8"), "local skill\n");
    assert.equal(fs.readFileSync(outsidePath, "utf8"), generated);
    assert.ok(first.managed.removed.includes(".trae/skills/generated.md"));
    assert.ok(first.managed.protected.some((entry) =>
      entry.target === ".trae/skills/drifted.md" && entry.reason === "user-modified"));
    assert.ok(first.managed.protected.some((entry) =>
      entry.target === ".trae/skills/local.md" && entry.reason === "unknown-origin"));
    assert.deepEqual(second.managed.removed, []);
    assert.ok(!second.managed.protected.some((entry) => entry.target.startsWith(".trae/skills/")));

    const config = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as { files: { managed: string[]; managedBaselines?: Record<string, string> } };
    assert.ok(!config.files.managed.includes(".trae/skills/"));
    assert.equal(config.files.managedBaselines?.[".trae/skills/generated.md"], undefined);
    assert.equal(config.files.managedBaselines?.[".trae/skills/drifted.md"], undefined);
    assert.equal(config.files.managedBaselines?.[traversalKey], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates does not traverse a retired managed directory symlink", onPlatforms("linux", "darwin"), async () => {
  const tmpDir = createTempDir("agent-infra-retired-symlink-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const projectRoot = path.join(tmpDir, "project");
    const outsideRoot = path.join(tmpDir, "outside");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      files: { managed: [".trae/skills/"], merged: [], ejected: [] }
    });
    writeFile(outsideRoot, "keep.md", "outside\n");
    fs.mkdirSync(path.join(projectRoot, ".trae"), { recursive: true });
    fs.symlinkSync(outsideRoot, path.join(projectRoot, ".trae/skills"));

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(fs.readFileSync(path.join(outsideRoot, "keep.md"), "utf8"), "outside\n");
    assert.equal(fs.lstatSync(path.join(projectRoot, ".trae/skills")).isSymbolicLink(), true);
    assert.ok(report.managed.protected.some((entry) =>
      entry.target === ".trae/skills/" && entry.reason === "invalid-type"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates rejects a symbolic-link runtime workspace before template writes", onPlatforms("linux", "darwin"), async () => {
  const tmpDir = createTempDir("ai-collab-runtime-workspace-link-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const projectRoot = path.join(tmpDir, "project");
    const outside = path.join(tmpDir, "outside");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: `sync-link-${path.basename(projectRoot)}`, org: "acme", language: "en", platform: { type: "none" },
      files: { managed: [], merged: [], ejected: [] }
    });
    fs.mkdirSync(outside);
    const workspace = taskWorkspaceRoot(projectRoot);
    fs.mkdirSync(path.dirname(workspace), { recursive: true });
    fs.symlinkSync(outside, workspace);
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    assert.throws(() => syncTemplates(projectRoot, templateRoot), /real directory/);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates uses PATH templates even in an agent-infra project and removes legacy templateSource", async () => {
  const originalExecSync = childProcess.execSync;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const tmpDir = createTempDir("ai-collab-sync-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const installRoot = path.join(tmpDir, "install");
    const templateRoot = path.join(installRoot, "templates");

    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(path.join(installRoot, "bin"), { recursive: true });
    writeJson(projectRoot, "package.json", {
      name: "@fitlab-ai/agent-infra",
      version: "9.8.7-alpha.0"
    });
    writeFile(projectRoot, "templates/docs/guide.zh-CN.md", "本地开发模板\n");

    writeFile(templateRoot, "docs/guide.en.md", "Project {{project}}\n");
    writeFile(templateRoot, "docs/guide.zh-CN.md", "项目 {{project}}\n");
    writeFile(templateRoot, "docs/merge.en.md", "Merge {{org}}\n");
    writeFile(templateRoot, "docs/merge.zh-CN.md", "合并 {{org}}\n");
    writeFile(templateRoot, "docs/empty.txt", "");
    writeFile(templateRoot, "_project_/script.sh", "#!/bin/sh\necho {{project}}\n");
    writeFile(templateRoot, ".github/release.yml", "name: release\n");
    writeFile(templateRoot, "local-only.md", "Owner {{org}}\n");
    writeFile(templateRoot, "child.en.md", "Top\n");
    writeFile(templateRoot, "nested/child.en.md", "Nested\n");
    writeJson(installRoot, "package.json", {
      name: "@fitlab-ai/agent-infra",
      version: "0.0.0-test"
    });
    // Fixture for a previously installed global CLI; unrelated to this repo's bin/cli.ts.
    writeFile(installRoot, "bin/cli.js", "console.log('ai');\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "github" },
      templateSource: "custom-source",
      files: {
        managed: ["docs/", "_project_/script.sh", ".github/release.yml"],
        merged: ["docs/merge.md", "**child.md"],
        ejected: ["local-only.md"]
      }
    });

    Object.defineProperty(process, "platform", { value: "linux" });
    childProcess.execSync = ((command: string, options: { encoding?: BufferEncoding } = {}) => {
      if (command === "command -v ai") {
        assert.equal(options.encoding, "utf8");
        return path.join(installRoot, "bin", "cli.js");
      }
      throw new Error(`Unexpected command: ${command}`);
    }) as typeof childProcess.execSync;

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

    const firstReport = syncTemplates(projectRoot);
    const afterFirstRun = fs.readFileSync(path.join(projectRoot, ".agents", ".airc.json"), "utf8");
    const secondReport = syncTemplates(projectRoot);
    const afterSecondRun = fs.readFileSync(path.join(projectRoot, ".agents", ".airc.json"), "utf8");
    const parsedConfig: unknown = JSON.parse(afterSecondRun);

    assert.equal(
      normalize(firstReport.templateRoot),
      normalize(fs.realpathSync(templateRoot))
    );
    assert.equal(firstReport.templateVersion, "v0.0.0-test");
    assert.equal(firstReport.configUpdated, true);
    assert.deepEqual(firstReport.templateSources, {
      configured: 0,
      loaded: 0,
      files: 0,
      errors: [],
      conflicts: []
    });
    assert.ok(!("templateSource" in (parsedConfig as object)));
    assert.ok(firstReport.registryAdded.some((entry) => entry.entry === ".agents/skills/" && entry.list === "managed"));
    assert.deepEqual(firstReport.managed.created.sort(), ["demo/script.sh", "docs/empty.txt", "docs/guide.md"]);
    assert.deepEqual(firstReport.managed.written, []);
    assert.deepEqual(firstReport.managed.skippedMerged, ["docs/merge.md", ".github/release.yml"]);
    assert.deepEqual(firstReport.managed.removed, []);
    assert.deepEqual(firstReport.ejected.created, ["local-only.md"]);
    assert.deepEqual(firstReport.ejected.skipped, []);
    assert.deepEqual(firstReport.merged.pending, [
      { target: "docs/merge.md", template: "docs/merge.zh-CN.md" },
      { target: ".github/release.yml", template: ".github/release.yml" }
    ]);

    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/empty.txt"), "utf8"), "");
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/guide.md"), "utf8"), "项目 demo\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, "local-only.md"), "utf8"), "Owner acme\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, "demo/script.sh"), "utf8"), "#!/bin/sh\necho demo\n");
    if (supportsPosixModeBits()) {
      assert.notEqual(fs.statSync(path.join(projectRoot, "demo/script.sh")).mode & 0o111, 0);
    }

    assert.deepEqual(secondReport.managed.created, []);
    assert.deepEqual(secondReport.managed.written, []);
    assert.ok(secondReport.managed.unchanged.includes("docs/guide.md"));
    assert.ok(secondReport.managed.unchanged.includes("demo/script.sh"));
    assert.deepEqual(secondReport.managed.skippedMerged, ["docs/merge.md", ".github/release.yml"]);
    assert.deepEqual(secondReport.managed.removed, []);
    assert.deepEqual(secondReport.ejected.created, []);
    assert.deepEqual(secondReport.ejected.skipped, ["local-only.md"]);
    assert.equal(secondReport.configUpdated, false);
    assert.equal(afterSecondRun, afterFirstRun);
  } finally {
    childProcess.execSync = originalExecSync;
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates resolves Windows npm wrappers via .cmd launchers", async () => {
  const originalExecSync = childProcess.execSync;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const tmpDir = createTempDir("ai-collab-sync-win32-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const globalRoot = path.join(tmpDir, "npm-global");
    const packageRoot = path.join(globalRoot, "node_modules", "@fitlab-ai", "agent-infra");
    const templateRoot = path.join(packageRoot, "templates");
    const wrapperPath = path.join(globalRoot, "ai.cmd");

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "README.md", "Hello {{project}}\n");
    writeJson(packageRoot, "package.json", {
      name: "@fitlab-ai/agent-infra",
      version: "0.0.0-test"
    });
    writeFile(globalRoot, "ai.cmd", "@ECHO OFF\r\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: ["README.md"],
        merged: [],
        ejected: []
      }
    });

    Object.defineProperty(process, "platform", { value: "win32" });
    childProcess.execSync = ((command) => {
      if (command === "where ai") {
        return wrapperPath;
      }
      throw new Error(`Unexpected command: ${command}`);
    }) as typeof childProcess.execSync;

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot);

    assert.equal(normalize(report.templateRoot), normalize(fs.realpathSync(templateRoot)));
    assert.equal(fs.readFileSync(path.join(projectRoot, "README.md"), "utf8"), "Hello demo\n");
  } finally {
    childProcess.execSync = originalExecSync;
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("guarded managed files use persisted three-way baselines", async () => {
  const tmpDir = createTempDir("ai-collab-guarded-managed-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const target = ".github/workflows/status-label.yml";
    const configPath = path.join(projectRoot, ".agents/.airc.json");
    const targetPath = path.join(projectRoot, target);

    writeFile(templateRoot, target, "name: official-v1\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: { managed: [], merged: [], ejected: [] }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const created = syncTemplates(projectRoot, templateRoot);
    const initialConfig = JSON.parse(fs.readFileSync(configPath, "utf8")) as ManagedBaselinesConfig;
    const baselineV1 = initialConfig.files.managedBaselines[target]!;

    assert.equal(fs.readFileSync(targetPath, "utf8"), "name: official-v1\n");
    assert.match(baselineV1, /^sha256:[a-f0-9]{64}$/);
    assert.ok(created.managed.created.includes(target));

    const unchanged = syncTemplates(projectRoot, templateRoot);
    assert.ok(unchanged.managed.unchanged.includes(target));
    assert.equal(unchanged.configUpdated, false);

    fs.writeFileSync(targetPath, "name: user-copy\n", "utf8");
    const userModified = syncTemplates(projectRoot, templateRoot);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "name: user-copy\n");
    assert.deepEqual(userModified.managed.protected.map(({ target: item, reason }) => ({ target: item, reason })), [
      { target, reason: "user-modified" }
    ]);
    assert.equal((JSON.parse(fs.readFileSync(configPath, "utf8")) as ManagedBaselinesConfig).files.managedBaselines[target], baselineV1);

    fs.writeFileSync(targetPath, "name: official-v1\n", "utf8");
    fs.writeFileSync(path.join(templateRoot, target), "name: official-v2\n", "utf8");
    const officialModified = syncTemplates(projectRoot, templateRoot);
    const baselineV2 = (JSON.parse(fs.readFileSync(configPath, "utf8")) as ManagedBaselinesConfig).files.managedBaselines[target];
    assert.equal(fs.readFileSync(targetPath, "utf8"), "name: official-v2\n");
    assert.ok(officialModified.managed.written.includes(target));
    assert.notEqual(baselineV2, baselineV1);

    fs.unlinkSync(targetPath);
    const userDeleted = syncTemplates(projectRoot, templateRoot);
    assert.ok(!fs.existsSync(targetPath));
    assert.deepEqual(userDeleted.managed.protected.map(({ target: item, reason }) => ({ target: item, reason })), [
      { target, reason: "user-deleted" }
    ]);

    fs.writeFileSync(targetPath, "name: user-v2\n", "utf8");
    fs.writeFileSync(path.join(templateRoot, target), "name: official-v3\n", "utf8");
    writeFile(templateRoot, ".agents/rules/sync-continuation.md", "safe managed update\n");
    const conflict = syncTemplates(projectRoot, templateRoot);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "name: user-v2\n");
    assert.deepEqual(conflict.managed.conflicts.map(({ target: item, reason }) => ({ target: item, reason })), [
      { target, reason: "both-modified" }
    ]);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".agents/rules/sync-continuation.md"), "utf8"), "safe managed update\n");
    assert.ok(conflict.managed.created.includes(".agents/rules/sync-continuation.md"));
    assert.equal((JSON.parse(fs.readFileSync(configPath, "utf8")) as ManagedBaselinesConfig).files.managedBaselines[target], baselineV2);

    const withoutBaseline = JSON.parse(fs.readFileSync(configPath, "utf8")) as ManagedBaselinesConfig;
    delete withoutBaseline.files.managedBaselines[target];
    fs.writeFileSync(configPath, `${JSON.stringify(withoutBaseline, null, 2)}\n`, "utf8");
    const unknownOrigin = syncTemplates(projectRoot, templateRoot);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "name: user-v2\n");
    assert.deepEqual(unknownOrigin.managed.conflicts.map(({ target: item, reason }) => ({ target: item, reason })), [
      { target, reason: "unknown-origin" }
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("agent-infra package lookup failure is diagnostic and does not install into the project", async () => {
  const originalExecSync = childProcess.execSync;
  const tmpDir = createTempDir("ai-collab-package-missing-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    childProcess.execSync = (() => {
      throw new Error("command not found");
    });

    const locator = await loadFreshEsm<{
      resolveAgentInfraPackage(options: object): { packageRoot: string | null; attempts: object[] };
      formatAgentInfraPackageError(result: object): string;
    }>(".agents/scripts/lib/agent-infra-package.js");
    const result = locator.resolveAgentInfraPackage({
      env: {},
      platform: "linux"
    });
    const message = locator.formatAgentInfraPackageError(result);

    assert.equal(result.packageRoot, null);
    assert.match(message, /npm install -g @fitlab-ai\/agent-infra/);
    assert.match(message, /one-time npx/i);
    assert.equal(fs.existsSync(path.join(projectRoot, "package.json")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, "node_modules")), false);
  } finally {
    childProcess.execSync = originalExecSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates persists the exact prerelease template version idempotently", async () => {
  const tmpDir = createTempDir("ai-collab-sync-installer-version-");
  const templatePackageVersion = "9.8.7-alpha.6";
  const expectedTemplateVersion = `v${templatePackageVersion}`;

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir, templatePackageVersion);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "README.md", "Hello {{project}}\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      templateVersion: "v0.8.5",
      files: {
        managed: ["README.md"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const firstReport = syncTemplates(projectRoot, templateRoot);
    const config = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as { templateVersion: string };
    const secondReport = syncTemplates(projectRoot, templateRoot);

    assert.equal(firstReport.templateVersion, expectedTemplateVersion);
    assert.equal(config.templateVersion, expectedTemplateVersion);
    assert.equal(firstReport.configUpdated, true);
    assert.equal(secondReport.configUpdated, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates rejects client ids in sandbox.tools.ids without rewriting config", async () => {
  const tmpDir = createTempDir("ai-collab-sync-sandbox-tools-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      sandbox: {
        engine: null,
        runtimes: ["node22"],
        tools: { ids: ["claude-code"], definitions: {} },
        dockerfile: null,
        vm: { cpu: null, memory: null, disk: null }
      },
      files: { managed: [], merged: [], ejected: [] }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);
    const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents", ".airc.json"), "utf8")) as { sandbox: { tools: unknown } };

    assert.equal(report.error, "INVALID_AGENT_CLIENTS at sandbox.tools.ids[0]");
    assert.deepEqual(cfg.sandbox.tools, { ids: ["claude-code"], definitions: {} });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates rejects unsupported sandbox tool shapes without rewriting config", async () => {
  for (const [sandbox, expectedPath] of [
    [{ tools: ["agent-infra", "codex"] }, "sandbox.tools"],
    [{ tools: { ids: ["agent-infra"], definitions: {} }, customTools: [] }, "sandbox.customTools"]
  ] as const) {
    const tmpDir = createTempDir("ai-collab-sync-invalid-sandbox-tools-");
    try {
      const projectRoot = path.join(tmpDir, "project");
      const { templateRoot } = createTemplateInstall(tmpDir);
      fs.mkdirSync(projectRoot, { recursive: true });
      const config = {
        project: "demo",
        org: "acme",
        language: "en",
        platform: { type: "github" },
        agentClients: [
          { id: "claude-code", enabled: false, installInSandbox: false },
          { id: "codex", enabled: true, installInSandbox: true },
          { id: "antigravity-cli", enabled: false, installInSandbox: false },
          { id: "opencode", enabled: false, installInSandbox: false },
          { id: "traecli", enabled: false, installInSandbox: false }
        ],
        sandbox,
        files: { managed: [], merged: [], ejected: [] }
      };
      writeJson(projectRoot, ".agents/.airc.json", config);
      const configPath = path.join(projectRoot, ".agents", ".airc.json");
      const before = fs.readFileSync(configPath, "utf8");
      const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

      const report = syncTemplates(projectRoot, templateRoot);

      assert.equal(report.error, `INVALID_AGENT_CLIENTS at ${expectedPath}`);
      assert.equal(fs.readFileSync(configPath, "utf8"), before);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

void test("syncTemplates preserves canonical client selection and non-client sandbox tools", async () => {
  const tmpDir = createTempDir("ai-collab-sync-sandbox-custom-tools-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      agentClients: [
        { id: "claude-code", enabled: false, installInSandbox: false },
        { id: "codex", enabled: true, installInSandbox: true },
        { id: "antigravity-cli", enabled: false, installInSandbox: false },
        { id: "opencode", enabled: false, installInSandbox: false },
        { id: "traecli", enabled: false, installInSandbox: false }
      ],
      sandbox: {
        engine: null,
        runtimes: ["node22"],
        tools: { ids: ["agent-infra"], definitions: {} },
        dockerfile: null,
        vm: { cpu: null, memory: null, disk: null }
      },
      files: { managed: [], merged: [], ejected: [] }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);
    const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents", ".airc.json"), "utf8")) as { sandbox: { tools: unknown }; agentClients: { id: string; installInSandbox: boolean }[] };

    assert.equal(report.error, undefined);
    assert.deepEqual(cfg.sandbox.tools, { ids: ["agent-infra"], definitions: {} });
    assert.equal(
      cfg.agentClients.find((entry: { id: string }) => entry.id === "codex")!.installInSandbox,
      true
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates prefers platform-specific variants and composes with zh-CN localization", async () => {
  const tmpDir = createTempDir("ai-collab-sync-platform-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "docs/rule.md", "base\n");
    writeFile(templateRoot, "docs/rule.github.md", "github-en\n");
    writeFile(templateRoot, "docs/rule.github.zh-CN.md", "github-zh\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "github" },
      files: {
        managed: ["docs/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(report.managed.created.sort(), ["docs/rule.md"]);
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/rule.md"), "utf8"), "github-zh\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates selects JSON language variants for managed config files", async () => {
  const tmpDir = createTempDir("ai-collab-sync-json-lang-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const enVerify = {
      checks: {
        artifact: {
          required_sections: ["State Check"]
        }
      }
    };
    const zhVerify = {
      checks: {
        artifact: {
          required_sections: ["状态核对"]
        }
      }
    };

    fs.mkdirSync(projectRoot, { recursive: true });

    writeJson(templateRoot, ".agents/skills/demo-task/config/verify.en.json", enVerify);
    writeJson(templateRoot, ".agents/skills/demo-task/config/verify.zh-CN.json", zhVerify);

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: [".agents/skills/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

    syncTemplates(projectRoot, templateRoot);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/skills/demo-task/config/verify.json"), "utf8")),
      enVerify
    );
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/demo-task/config/verify.en.json")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/demo-task/config/verify.zh-CN.json")), false);

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "github" },
      files: {
        managed: [".agents/skills/"],
        merged: [],
        ejected: []
      }
    });

    syncTemplates(projectRoot, templateRoot);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/skills/demo-task/config/verify.json"), "utf8")),
      zhVerify
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates includes external-only files for managed directories", async () => {
  const tmpDir = createTempDir("ai-collab-sync-template-source-dir-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const externalRoot = path.join(tmpDir, "external-root");

    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(externalRoot, { recursive: true });

    writeFile(externalRoot, ".agents/rules/custom.md", "Custom {{project}}\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      templates: {
        sources: [{ type: "local", path: externalRoot }]
      },
      files: {
        managed: [".agents/rules/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(report.templateSources, {
      configured: 1,
      loaded: 1,
      files: 1,
      errors: [],
      conflicts: []
    });
    assert.deepEqual(report.managed.created, [".agents/rules/custom.md"]);
    assert.equal(
      fs.readFileSync(path.join(projectRoot, ".agents/rules/custom.md"), "utf8"),
      "Custom demo\n"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates keeps built-ins authoritative and lets later external template sources override earlier sources", async () => {
  const tmpDir = createTempDir("ai-collab-sync-template-source-priority-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const externalRootOne = path.join(tmpDir, "external-root-one");
    const externalRootTwo = path.join(tmpDir, "external-root-two");

    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(externalRootOne, { recursive: true });
    fs.mkdirSync(externalRootTwo, { recursive: true });

    writeFile(templateRoot, "docs/rule.md", "builtin\n");
    writeFile(externalRootOne, "docs/rule.md", "external-one\n");
    writeFile(externalRootOne, "docs/external.md", "external-one\n");
    writeFile(externalRootTwo, "docs/rule.md", "external-two\n");
    writeFile(externalRootTwo, "docs/external.md", "external-two\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      templates: {
        sources: [
          { type: "local", path: externalRootOne },
          { type: "local", path: externalRootTwo }
        ]
      },
      files: {
        managed: ["docs/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(report.templateSources, {
      configured: 2,
      loaded: 2,
      files: 4,
      errors: [],
      conflicts: [
        {
          rel: "docs/rule.md",
          winner: { type: "builtin" },
          ignored: [
            { type: "local", path: externalRootOne },
            { type: "local", path: externalRootTwo }
          ]
        },
        {
          rel: "docs/external.md",
          winner: { type: "local", path: externalRootTwo },
          ignored: [{ type: "local", path: externalRootOne }]
        }
      ]
    });
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/rule.md"), "utf8"), "builtin\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/external.md"), "utf8"), "external-two\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates ignores external platform variants when a built-in variant already exists", async () => {
  const tmpDir = createTempDir("ai-collab-sync-template-source-builtin-variant-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const externalRoot = path.join(tmpDir, "external-root");

    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(externalRoot, { recursive: true });

    writeFile(templateRoot, "docs/rule.md", "builtin-base\n");
    writeFile(templateRoot, "docs/rule.gitea.zh-CN.md", "builtin-gitea-zh\n");
    writeFile(externalRoot, "docs/rule.gitea.zh-CN.md", "external-gitea-zh\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "gitea" },
      templates: {
        sources: [{ type: "local", path: externalRoot }]
      },
      files: {
        managed: ["docs/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(report.templateSources.conflicts, [
      {
        rel: "docs/rule.gitea.zh-CN.md",
        winner: { type: "builtin" },
        ignored: [{ type: "local", path: externalRoot }]
      }
    ]);
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/rule.md"), "utf8"), "builtin-gitea-zh\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates selects platform and language variants from external template sources", async () => {
  const tmpDir = createTempDir("ai-collab-sync-template-source-variant-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const externalRoot = path.join(tmpDir, "external-root");

    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(externalRoot, { recursive: true });

    writeFile(templateRoot, "docs/rule.md", "builtin\n");
    writeFile(externalRoot, "docs/rule.gitea.zh-CN.md", "external-gitea-zh\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "gitea" },
      templates: {
        sources: [{ type: "local", path: externalRoot }]
      },
      files: {
        managed: ["docs/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(report.templateSources.loaded, 1);
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/rule.md"), "utf8"), "external-gitea-zh\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates reports invalid external template sources and keeps built-in behavior", async () => {
  const tmpDir = createTempDir("ai-collab-sync-template-source-invalid-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const missingRoot = path.join(tmpDir, "missing-root");

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "README.md", "Hello {{project}}\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      templates: {
        sources: [
          { type: "local", path: "" },
          { type: "local", path: missingRoot }
        ]
      },
      files: {
        managed: ["README.md"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(report.templateSources.configured, 2);
    assert.equal(report.templateSources.loaded, 0);
    assert.equal(report.templateSources.files, 0);
    assert.deepEqual(report.templateSources.errors, [
      { index: 0, type: "local", path: "", reason: "invalid path" },
      { index: 1, type: "local", path: missingRoot, reason: "directory not found" }
    ]);
    assert.deepEqual(report.templateSources.conflicts, []);
    assert.equal(fs.readFileSync(path.join(projectRoot, "README.md"), "utf8"), "Hello demo\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates removes stale managed files but preserves merged and ejected files", async () => {
  const tmpDir = createTempDir("ai-collab-sync-cleanup-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "docs/guide.md", "Guide\n");
    writeFile(templateRoot, ".agents/keep.md", "AI enabled\n");
    writeFile(templateRoot, ".github/workflows/release.yml", "name: release\n");
    writeFile(templateRoot, "preserved.md", "Existing\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: ["docs/", ".agents/", ".github/"],
        merged: ["docs/merged.md"],
        ejected: ["docs/ejected.md"]
      }
    });

    writeFile(projectRoot, "docs/guide.md", "Guide\n");
    writeFile(projectRoot, "docs/stale.md", "remove me\n");
    writeFile(projectRoot, "docs/merged.md", "keep merged\n");
    writeFile(projectRoot, "docs/ejected.md", "keep ejected\n");
    writeFile(projectRoot, "docs/subdir/orphan.md", "remove orphan\n");
    writeFile(projectRoot, ".agents/keep.md", "AI enabled\n");
    writeFile(projectRoot, ".github/workflows/release.yml", "name: custom\n");

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

    const firstReport = syncTemplates(projectRoot, templateRoot);
    const secondReport = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(firstReport.managed.removed.sort(), ["docs/stale.md", "docs/subdir/orphan.md"]);
    assert.ok(!fs.existsSync(path.join(projectRoot, "docs/stale.md")));
    assert.ok(!fs.existsSync(path.join(projectRoot, "docs/subdir")));
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/merged.md"), "utf8"), "keep merged\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/ejected.md"), "utf8"), "keep ejected\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, ".github/workflows/release.yml"), "utf8"), "name: custom\n");
    assert.deepEqual(firstReport.managed.skippedMerged, [".github/workflows/release.yml"]);
    assert.deepEqual(secondReport.managed.removed, []);
    assert.ok(secondReport.managed.unchanged.includes("docs/guide.md"));
    assert.ok(secondReport.managed.unchanged.includes(".agents/keep.md"));
    assert.deepEqual(secondReport.managed.skippedMerged, [".github/workflows/release.yml"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates keeps an ejected entry that has no template source under a managed directory wildcard", async () => {
  const tmpDir = createTempDir("ai-collab-sync-project-only-ejected-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "docs/template.md", "Template\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: ["docs/"],
        merged: [],
        ejected: ["docs/project-only.md"]
      }
    });

    writeFile(projectRoot, "docs/template.md", "Template\n");
    writeFile(projectRoot, "docs/project-only.md", "Project only\n");

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.deepEqual(report.managed.removed, []);
    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/project-only.md"), "utf8"), "Project only\n");
    assert.deepEqual(report.ejected.skipped, ["docs/project-only.md"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates removes unregistered managed skills using client baselines", async () => {
  const tmpDir = createTempDir("ai-collab-unregistered-managed-skill-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const sourceRoot = path.join(tmpDir, "sources");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const adapters = createAgentClientManifest().filter((adapter) => adapter.customCommand);
    const staleName = "local-check";
    const generatedCommandTargets = adapters.map((adapter) =>
      adapter.customCommand!.target.replaceAll("${skillName}", staleName)
    );
    assert.ok(generatedCommandTargets.length > 1);

    fs.mkdirSync(projectRoot, { recursive: true });
    writeFile(templateRoot, ".agents/skills/builtin-check/SKILL.en.md", "---\nname: builtin-check\ndescription: Built in\n---\n");
    writeFile(templateRoot, ".claude/commands/template-command.md", "Template command\n");
    writeFile(templateRoot, ".opencode/commands/template-command.md", "Template command\n");
    writeFile(templateRoot, ".traecli/commands/template-command.md", "Template command\n");
    writeFile(sourceRoot, `${staleName}/SKILL.md`, "---\nname: local-check\n---\nExternal candidate\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      skills: { sources: [{ type: "local", path: sourceRoot }], registrations: [] },
      files: {
        managed: [".agents/skills/"],
        merged: [],
        ejected: [".agents/skills/local-check/owned.txt"]
      }
    });

    writeFile(projectRoot, ".agents/skills/local-check/SKILL.md", "---\nname: local-check\ndescription: Local edit\n---\n");
    writeFile(projectRoot, ".agents/skills/local-check/notes.txt", "user data under the managed skill\n");
    writeFile(projectRoot, ".agents/skills/local-check/owned.txt", "ejected skill data\n");
    for (const target of generatedCommandTargets) {
      writeFile(projectRoot, target, "locally modified generated command\n");
    }
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/local-check/SKILL.md")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/local-check/notes.txt")), false);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".agents/skills/local-check/owned.txt"), "utf8"), "ejected skill data\n");
    for (const target of generatedCommandTargets) {
      assert.equal(fs.readFileSync(path.join(projectRoot, target), "utf8"), "locally modified generated command\n");
      assert.ok(report.managed.protected.some((entry) => entry.target === target && entry.reason === "unknown-origin"));
    }
    assert.ok(report.ejected.skipped.includes(".agents/skills/local-check/owned.txt"));
    assert.equal(fs.readFileSync(path.join(sourceRoot, `${staleName}/SKILL.md`), "utf8"), "---\nname: local-check\n---\nExternal candidate\n");
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/builtin-check/SKILL.md")), true);

    const orphanRoot = path.join(tmpDir, "orphan-command");
    const orphanCommand = generatedCommandTargets[0]!;
    writeJson(orphanRoot, ".agents/.airc.json", {
      project: "orphan", org: "acme", language: "en", platform: { type: "github" },
      skills: { sources: [], registrations: [] },
      files: { managed: [".agents/skills/", ...adapters.flatMap((adapter) => adapter.managed)], merged: [], ejected: [] }
    });
    writeFile(orphanRoot, orphanCommand, "orphan command with unknown ownership\n");
    const orphanReport = syncTemplates(orphanRoot, templateRoot);
    assert.equal(fs.readFileSync(path.join(orphanRoot, orphanCommand), "utf8"), "orphan command with unknown ownership\n");
    assert.ok(orphanReport.managed.protected.some((entry) => entry.target === orphanCommand && entry.reason === "unknown-origin"));

    const baselineRoot = path.join(tmpDir, "baseline-command");
    const baselineCommand = generatedCommandTargets[0]!;
    const modifiedCommand = generatedCommandTargets[1]!;
    const baselineContent = "unchanged managed command\n";
    const previousCommandContent = "previous managed command\n";
    writeJson(baselineRoot, ".agents/.airc.json", {
      project: "baseline", org: "acme", language: "en", platform: { type: "github" },
      skills: { sources: [], registrations: [] },
      files: {
        managed: [".agents/skills/"], merged: [], ejected: [],
        managedBaselines: {
          [baselineCommand]: `sha256:${createHash("sha256").update(baselineContent).digest("hex")}`,
          [modifiedCommand]: `sha256:${createHash("sha256").update(previousCommandContent).digest("hex")}`
        }
      }
    });
    writeFile(baselineRoot, baselineCommand, baselineContent);
    writeFile(baselineRoot, modifiedCommand, "locally modified generated command\n");
    const baselineReport = syncTemplates(baselineRoot, templateRoot);
    assert.equal(fs.existsSync(path.join(baselineRoot, baselineCommand)), false);
    assert.ok(baselineReport.managed.removed.includes(baselineCommand));
    assert.equal(fs.readFileSync(path.join(baselineRoot, modifiedCommand), "utf8"), "locally modified generated command\n");
    assert.ok(baselineReport.managed.protected.some((entry) => entry.target === modifiedCommand && entry.reason === "user-modified"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates respects directory-level managed exclusions for stale skill assets", async () => {
  const tmpDir = createTempDir("ai-collab-stale-skill-directory-exclusions-");
  try {
    const { templateRoot } = createTemplateInstall(tmpDir);
    const adapter = createAgentClientManifest().find((entry) => entry.id === "claude-code")!;
    const skillName = "old-guide";
    const commandTarget = adapter.customCommand!.target.replaceAll("${skillName}", skillName);
    const commandContent = "Generated command\n";
    const commandBaseline = `sha256:${createHash("sha256").update(commandContent).digest("hex")}`;
    const cases = [
      { name: "ejected command directory", files: { ejected: [".claude/commands/"] }, keepSkill: false, keepCommand: true },
      { name: "merged command tree", files: { merged: [".claude/commands/**/*"] }, keepSkill: false, keepCommand: true },
      { name: "ejected skill directory", files: { ejected: [".agents/skills/"] }, keepSkill: true, keepCommand: false },
      { name: "merged skill tree", files: { merged: [".agents/skills/**/*"] }, keepSkill: true, keepCommand: false }
    ];
    writeFile(templateRoot, ".agents/skills/current/SKILL.en.md", "---\nname: current\n---\nBuiltin\n");
    writeFile(templateRoot, ".claude/commands/update-agent-infra.en.md", "---\nname: update-agent-infra\n---\nBuiltin command\n");
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

    for (const item of cases) {
      const projectRoot = path.join(tmpDir, item.name.replaceAll(" ", "-"));
      writeJson(projectRoot, ".agents/.airc.json", {
        project: item.name, org: "acme", language: "en", platform: { type: "none" },
        skills: { sources: [], registrations: [] },
        files: {
          managed: [".agents/skills/", ...adapter.managed],
          managedBaselines: { [commandTarget]: commandBaseline },
          merged: [],
          ejected: [],
          ...item.files
        }
      });
      writeFile(projectRoot, `.agents/skills/${skillName}/SKILL.md`, `---\nname: ${skillName}\n---\nStale\n`);
      writeFile(projectRoot, commandTarget, commandContent);

      const report = syncTemplates(projectRoot, templateRoot);

      assert.equal(fs.existsSync(path.join(projectRoot, `.agents/skills/${skillName}/SKILL.md`)), item.keepSkill, item.name);
      assert.equal(fs.existsSync(path.join(projectRoot, commandTarget)), item.keepCommand, `${item.name}: ${JSON.stringify(report.managed)}`);
      assert.equal(report.managed.removed.includes(commandTarget), !item.keepCommand, item.name);
      if (item.keepCommand) assert.equal(fs.readFileSync(path.join(projectRoot, commandTarget), "utf8"), commandContent, item.name);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates preserves stale files that match merged glob patterns", async () => {
  const tmpDir = createTempDir("ai-collab-sync-glob-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, "docs/guide.md", "Guide\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: ["docs/"],
        merged: ["docs/**/*.md"],
        ejected: []
      }
    });

    writeFile(projectRoot, "docs/guide.md", "Guide\n");
    writeFile(projectRoot, "docs/stale/note.md", "keep merged glob\n");
    writeFile(projectRoot, "docs/stale/extra.txt", "remove non-md\n");

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(fs.readFileSync(path.join(projectRoot, "docs/stale/note.md"), "utf8"), "keep merged glob\n");
    assert.ok(!fs.existsSync(path.join(projectRoot, "docs/stale/extra.txt")));
    assert.deepEqual(report.managed.removed, ["docs/stale/extra.txt"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates syncs the managed shared hook as a single file", async () => {
  const tmpDir = createTempDir("ai-collab-sync-github-hook-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(
      templateRoot,
      ".git-hooks/check-version-format.sh",
      "#!/bin/sh\necho shared hook\n"
    );
    writeJson(templateRoot, ".codex/hooks.json", {
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [
              {
                type: "command",
                command: "sh \"$(git rev-parse --show-toplevel)/.agents/hooks/check-version-format.sh\"",
                timeout: 5,
                statusMessage: "Checking template version before git commit"
              }
            ]
          }
        ]
      }
    });

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: [],
        merged: [],
        ejected: []
      }
    });

    writeFile(projectRoot, ".git-hooks/custom.sh", "#!/bin/sh\necho keep me\n");

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.ok(
      report.registryAdded.some(
        (entry) => entry.entry === ".git-hooks/check-version-format.sh" && entry.list === "managed"
      )
    );
    assert.ok(
      report.registryAdded.some(
        (entry) => entry.entry === ".codex/hooks.json" && entry.list === "managed"
      )
    );
    assert.deepEqual(report.managed.created.sort(), [".codex/hooks.json", ".git-hooks/check-version-format.sh"]);
    assert.equal(
      fs.readFileSync(path.join(projectRoot, ".git-hooks/check-version-format.sh"), "utf8"),
      "#!/bin/sh\necho shared hook\n"
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(projectRoot, ".codex", "hooks.json"), "utf8")),
      JSON.parse(fs.readFileSync(path.join(templateRoot, ".codex", "hooks.json"), "utf8"))
    );
    if (supportsPosixModeBits()) {
      assert.notEqual(
        fs.statSync(path.join(projectRoot, ".git-hooks/check-version-format.sh")).mode & 0o111,
        0
      );
    }
    assert.equal(
      fs.readFileSync(path.join(projectRoot, ".git-hooks/custom.sh"), "utf8"),
      "#!/bin/sh\necho keep me\n"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates reports shared pre-commit as a merged pending file", async () => {
  const tmpDir = createTempDir("ai-collab-sync-github-pre-commit-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);

    fs.mkdirSync(projectRoot, { recursive: true });

    writeFile(templateRoot, ".git-hooks/pre-commit", "#!/bin/sh\n");

    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "en",
      platform: { type: "github" },
      files: {
        managed: [],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.ok(
      report.registryAdded.some(
        (entry) => entry.entry === ".git-hooks/pre-commit" && entry.list === "merged"
      )
    );
    assert.deepEqual(
      report.merged.pending.filter((entry) => entry.target === ".git-hooks/pre-commit"),
      [{ target: ".git-hooks/pre-commit", template: ".git-hooks/pre-commit" }]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates preserves project testing discipline as a merged file", async () => {
  const tmpDir = createTempDir("ai-collab-sync-testing-discipline-");

  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const target = ".agents/rules/testing-discipline.md";
    const localPolicy = "Project-specific testing policy\n";

    fs.mkdirSync(projectRoot, { recursive: true });
    writeFile(templateRoot, ".agents/rules/testing-discipline.en.md", "Common testing discipline\n");
    writeFile(templateRoot, ".agents/rules/testing-discipline.zh-CN.md", "通用测试纪律\n");
    writeFile(projectRoot, target, localPolicy);
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo",
      org: "acme",
      language: "zh-CN",
      platform: { type: "github" },
      files: {
        managed: [".agents/rules/"],
        merged: [],
        ejected: []
      }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const firstReport = syncTemplates(projectRoot, templateRoot);
    const secondReport = syncTemplates(projectRoot, templateRoot);

    assert.ok(
      firstReport.registryAdded.some(
        (entry) => entry.entry === ".agents/rules/testing-discipline.*" && entry.list === "merged"
      )
    );
    assert.equal(fs.readFileSync(path.join(projectRoot, target), "utf8"), localPolicy);
    assert.ok(firstReport.managed.skippedMerged.includes(target));
    assert.ok(secondReport.managed.skippedMerged.includes(target));
    assert.deepEqual(
      firstReport.merged.pending.filter((entry) => entry.target === target),
      [{ target, template: ".agents/rules/testing-discipline.zh-CN.md" }]
    );
    assert.deepEqual(firstReport.managed.written, []);
    assert.deepEqual(secondReport.managed.written, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("registered local skills read linked metadata and retain command baselines when sources are unavailable", onPlatforms("linux", "darwin"), async () => {
  const tmpDir = createTempDir("ai-collab-skill-link-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const sourceRoot = path.join(tmpDir, "sources");
    const skillRoot = path.join(sourceRoot, "guide");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const sourcePath = path.resolve(skillRoot);
    const target = path.join(projectRoot, ".agents/skills/guide");
    const skillFile = path.join(target, "SKILL.md");
    const original = "---\nname: guide\ndescription: Guide\n---\nOriginal\n";
    fs.mkdirSync(skillRoot, { recursive: true });
    const sourceDocument = path.join(sourceRoot, "guide-content.md");
    fs.writeFileSync(sourceDocument, original);
    fs.symlinkSync(sourceDocument, path.join(skillRoot, "SKILL.md"), "file");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      skills: { sources: [{ type: "local", path: sourceRoot }], registrations: [{ name: "guide", type: "local", path: sourcePath }] },
      files: { managed: [], merged: [], ejected: [] }
    });
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const first = syncTemplates(projectRoot, templateRoot);
    const firstConfig = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as ManagedBaselinesConfig;
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(target), sourcePath);
    assert.equal(firstConfig.files.managedBaselines?.[".agents/skills/guide/SKILL.md"], undefined);

    const commandTarget = path.join(projectRoot, ".claude/commands/guide.md");
    assert.ok(first.custom.commands.generated.includes(".claude/commands/guide.md"));
    assert.equal(fs.existsSync(commandTarget), true);
    const commandBeforeUnavailable = fs.readFileSync(commandTarget, "utf8");
    const adoptedRoot = path.join(tmpDir, "adopted");
    const commandRelative = ".claude/commands/guide.md";
    writeJson(adoptedRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      skills: { sources: [{ type: "local", path: sourceRoot }], registrations: [{ name: "guide", type: "local", path: sourcePath }] },
      files: { managed: [], merged: [], ejected: [] }
    });
    writeFile(adoptedRoot, commandRelative, commandBeforeUnavailable);
    const adopted = syncTemplates(adoptedRoot, templateRoot);
    const adoptedConfig = JSON.parse(fs.readFileSync(path.join(adoptedRoot, ".agents/.airc.json"), "utf8")) as ManagedBaselinesConfig;
    assert.ok(adopted.custom.commands.unchanged.includes(commandRelative));
    assert.equal(
      adoptedConfig.files.managedBaselines[commandRelative],
      `sha256:${createHash("sha256").update(commandBeforeUnavailable).digest("hex")}`
    );

    const ownedBeforeUnavailable = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as ManagedBaselinesConfig & SkillsConfig;
    fs.rmSync(skillRoot, { recursive: true, force: true });
    const unavailable = syncTemplates(projectRoot, templateRoot);
    const afterUnavailable = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as ManagedBaselinesConfig & SkillsConfig;
    assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
    assert.equal(fs.existsSync(skillFile), false);
    assert.equal(fs.readFileSync(commandTarget, "utf8"), commandBeforeUnavailable);
    assert.deepEqual(afterUnavailable.skills.registrations, ownedBeforeUnavailable.skills.registrations);
    assert.deepEqual(afterUnavailable.files.managedBaselines, ownedBeforeUnavailable.files.managedBaselines);
    assert.ok(unavailable.custom.sourceErrors.some((entry) => String(entry.reason).includes("unavailable")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("registered local skills preserve an occupied managed project skill target", async () => {
  const tmpDir = createTempDir("ai-collab-skill-link-conflict-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const sourceRoot = path.join(tmpDir, "sources");
    const skillRoot = path.join(sourceRoot, "guide");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const target = path.join(projectRoot, ".agents/skills/guide");
    fs.mkdirSync(skillRoot, { recursive: true });
    fs.writeFileSync(path.join(skillRoot, "SKILL.md"), "---\nname: guide\n---\nSource\n");
    const originalSkill = "---\nname: project-guide\n---\nProject-owned skill\n";
    writeFile(projectRoot, ".agents/skills/guide/SKILL.md", originalSkill);
    writeFile(projectRoot, ".agents/skills/guide/notes.md", "Project-owned content\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      skills: { sources: [{ type: "local", path: sourceRoot }], registrations: [{ name: "guide", type: "local", path: path.resolve(skillRoot) }] },
      files: { managed: [".agents/skills/"], merged: [], ejected: [] }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(fs.lstatSync(target).isDirectory(), true);
    assert.equal(fs.readFileSync(path.join(target, "SKILL.md"), "utf8"), originalSkill);
    assert.equal(fs.readFileSync(path.join(target, "notes.md"), "utf8"), "Project-owned content\n");
    assert.equal(fs.existsSync(path.join(projectRoot, ".claude/commands/guide.md")), false);
    assert.ok(report.custom.sourceErrors.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("registered project skill with missing metadata preserves registration and existing copies", async () => {
  const tmpDir = createTempDir("ai-collab-project-skill-unavailable-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const { templateRoot } = createTemplateInstall(tmpDir);
    const registration = { name: "manual", type: "project", path: ".agents/skills/manual" };
    writeFile(projectRoot, ".agents/skills/manual/notes.md", "Existing project skill data\n");
    writeFile(projectRoot, ".claude/commands/manual.md", "Existing project command\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      skills: { sources: [], registrations: [registration] },
      files: { managed: [".agents/skills/", ".claude/commands/"], merged: [], ejected: [] }
    });

    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);
    const config = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as SkillsConfig;

    assert.equal(report.error, undefined);
    assert.ok(report.custom.sourceErrors.some((entry) => String(entry.reason).includes("unavailable")));
    assert.deepEqual(config.skills.registrations, [registration]);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".agents/skills/manual/notes.md"), "utf8"), "Existing project skill data\n");
    assert.equal(fs.readFileSync(path.join(projectRoot, ".claude/commands/manual.md"), "utf8"), "Existing project command\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("registered project skill target symlink is rejected before its metadata is read", onPlatforms("linux", "darwin"), async () => {
  const tmpDir = createTempDir("ai-collab-project-skill-symlink-");
  const realReadFileSync = fs.readFileSync;
  try {
    const projectRoot = path.join(tmpDir, "project");
    const outsideRoot = path.join(tmpDir, "outside");
    const skillFile = path.join(projectRoot, ".agents/skills/manual/SKILL.md");
    const { templateRoot } = createTemplateInstall(tmpDir);
    writeFile(outsideRoot, "SKILL.md", "---\nname: outside\n---\nOutside content\n");
    fs.mkdirSync(path.dirname(path.dirname(skillFile)), { recursive: true });
    fs.symlinkSync(outsideRoot, path.dirname(skillFile), "dir");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "none" },
      skills: { sources: [], registrations: [{ name: "manual", type: "project", path: ".agents/skills/manual" }] },
      files: { managed: [".agents/skills/", ".claude/commands/"], merged: [], ejected: [] }
    });

    let reads = 0;
    fs.readFileSync = function (this: typeof fs, filePath, ...args) {
      if (String(filePath) === skillFile) reads += 1;
      return realReadFileSync.call(this, filePath, ...args);
    } as typeof fs.readFileSync;
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(reads, 0);
    assert.ok(report.custom.sourceErrors.some((entry) => String(entry.reason).includes("unsafe project path")));
  } finally {
    fs.readFileSync = realReadFileSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates ignores unregistered source candidates and keeps built-ins authoritative", async () => {
  const tmpDir = createTempDir("ai-collab-unregistered-skill-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const sourceRoot = path.join(tmpDir, "sources");
    const { templateRoot } = createTemplateInstall(tmpDir);
    fs.mkdirSync(projectRoot, { recursive: true });
    const builtin = "---\nname: update-agent-infra\n---\nBuilt-in\n";
    writeFile(templateRoot, ".agents/skills/update-agent-infra/SKILL.en.md", builtin);
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "github" },
      skills: { sources: [{ type: "local", path: sourceRoot }] },
      files: { managed: [], merged: [], ejected: [] }
    });
    const { syncTemplates } = await loadFreshEsm<TestSyncTemplatesModule>(".agents/skills/update-agent-infra/scripts/sync-templates.js");

    const unavailable = syncTemplates(projectRoot, templateRoot);
    assert.equal(unavailable.error, undefined);
    writeFile(sourceRoot, "guide/SKILL.md", "---\nname: guide\n---\nGuide\n");
    writeFile(sourceRoot, "update-agent-infra/SKILL.md", "---\nname: update-agent-infra\n---\nUnregistered override\n");
    writeFile(sourceRoot, "active/SKILL.md", "---\nname: active\n---\nRegistered\n");
    writeJson(projectRoot, ".agents/.airc.json", {
      project: "demo", org: "acme", language: "en", platform: { type: "github" },
      skills: {
        sources: [{ type: "local", path: sourceRoot }],
        registrations: [{ name: "active", type: "local", path: path.join(sourceRoot, "active") }]
      },
      files: { managed: [], merged: [], ejected: [] }
    });

    const candidateFiles = ["guide", "update-agent-infra"].map((name) => path.resolve(sourceRoot, name, "SKILL.md"));
    const candidateReads: string[] = [];
    const originalReadFileSync = fs.readFileSync;
    fs.readFileSync = function (this: typeof fs, filePath, ...args) {
      if (candidateFiles.includes(String(filePath))) candidateReads.push(String(filePath));
      return originalReadFileSync.call(this, filePath, ...args);
    } as typeof fs.readFileSync;
    let report: ReturnType<SyncTemplatesModule["syncTemplates"]>;
    try {
      report = syncTemplates(projectRoot, templateRoot);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
    const config = JSON.parse(fs.readFileSync(path.join(projectRoot, ".agents/.airc.json"), "utf8")) as SkillsConfig;
    assert.equal(report.error, undefined);
    assert.deepEqual(candidateReads, []);
    assert.deepEqual(config.skills.registrations, [{ name: "active", type: "local", path: path.join(sourceRoot, "active") }]);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/guide/SKILL.md")), false);
    assert.equal(fs.existsSync(path.join(projectRoot, ".claude/commands/guide.md")), false);
    assert.equal(fs.readFileSync(path.join(projectRoot, ".agents/skills/update-agent-infra/SKILL.md"), "utf8"), builtin);
    assert.equal(fs.existsSync(path.join(projectRoot, ".agents/skills/active/SKILL.md")), true);
    assert.equal(fs.readFileSync(path.join(sourceRoot, "guide/SKILL.md"), "utf8"), "---\nname: guide\n---\nGuide\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
