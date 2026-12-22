import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createTempDir, loadFreshEsm } from "../../helpers.ts";
import type { SyncTemplatesModule } from "../../helpers.ts";

type SyncReport = ReturnType<SyncTemplatesModule["syncTemplates"]> & {
  managed: { skippedTUI?: string[] };
};

const SHARED_MERGED_TARGET = ".agents/skills/release/SKILL.md";
const CLIENT_MERGED_TARGETS: Record<string, string> = {
  "claude-code": ".claude/commands/release.md",
  opencode: ".opencode/commands/release.md",
  traecli: ".traecli/commands/release.md"
};

function mergedPendingTargets(report: SyncReport) {
  return report.merged.pending.map(({ target }) => target).sort();
}

function expectedMergedTargets(enabled: readonly string[]) {
  return [
    SHARED_MERGED_TARGET,
    ...enabled.flatMap((id) => CLIENT_MERGED_TARGETS[id] ? [CLIENT_MERGED_TARGETS[id]] : [])
  ].sort();
}

function writeFile(root: string, relativePath: string, content: string) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
}

function writeJson(root: string, relativePath: string, value: unknown) {
  writeFile(root, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

function makeTemplateRoot(tmpDir: string) {
  const templateRoot = path.join(tmpDir, "template-root");
  writeJson(tmpDir, "package.json", {
    name: "@fitlab-ai/agent-infra",
    version: "0.0.0-test"
  });
  // Minimal skills/ dir so listTemplateSkillNames returns at least one entry.
  writeFile(
    templateRoot,
    ".agents/skills/analyze-task/SKILL.md",
    [
      "---",
      "name: analyze-task",
      'description: "Analyze requirements for analyze-task"',
      "---",
      ""
    ].join("\n")
  );
  writeFile(
    templateRoot,
    ".agents/skills/release/SKILL.en.md",
    [
      "---",
      "name: release",
      'description: "Create a release"',
      "---",
      ""
    ].join("\n")
  );
  // Built-in TUI template files so the sync loop finds something to write.
  writeFile(templateRoot, ".claude/commands/update-agent-infra.md", "claude command\n");
  writeFile(templateRoot, ".claude/commands/release.en.md", "claude release\n");
  writeFile(templateRoot, ".claude/rules/tool-preferences.en.md", "managed rule\n");
  writeFile(templateRoot, ".opencode/commands/update-agent-infra.md", "opencode command\n");
  writeFile(templateRoot, ".opencode/commands/release.en.md", "opencode release\n");
  writeFile(templateRoot, ".traecli/commands/release.en.md", "trae release\n");
  writeFile(templateRoot, ".codex/hooks.json", "{}\n");
  return templateRoot;
}

function makeProject(projectRoot: string, overrides: Record<string, unknown> = {}) {
  const baseManaged = [
    ".agents/skills/",
    ".claude/commands/",
    ".opencode/commands/",
    ".codex/hooks.json"
  ];
  writeJson(projectRoot, ".agents/.airc.json", {
    project: "demo",
    org: "acme",
    language: "en",
    platform: { type: "github" },
    agentClients: canonicalAgentClients(["claude-code", "codex", "antigravity-cli", "opencode", "traecli"]),
    files: {
      managed: baseManaged,
      merged: [],
      ejected: []
    },
    ...overrides
  });
  // Custom skill so the custom-skill command generation runs.
  writeFile(
    projectRoot,
    ".agents/skills/local-check/SKILL.md",
    [
      "---",
      "name: local-check",
      'description: "Manual check"',
      "---",
      ""
    ].join("\n")
  );
}

function canonicalAgentClients(enabled: readonly string[]) {
  return ["claude-code", "codex", "antigravity-cli", "opencode", "traecli"].map((id) => ({
    id,
    enabled: enabled.includes(id),
    installInSandbox: false
  }));
}

void test("syncTemplates: canonical agentClients keep full built-in client behavior", async () => {
  const tmpDir = createTempDir("ai-tui-default-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot);

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    const report = syncTemplates(projectRoot, templateRoot) as SyncReport;

    assert.equal(report.managed.skippedTUI?.length ?? 0, 0);
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/commands/update-agent-infra.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".opencode/commands/update-agent-infra.md")));
    assert.ok(fs.existsSync(path.join(projectRoot, ".codex/hooks.json")));
    assert.deepEqual(
      mergedPendingTargets(report),
      expectedMergedTargets(["claude-code", "codex", "antigravity-cli", "opencode", "traecli"])
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: canonical client subset skips owned managed/merged entries", async () => {
  const tmpDir = createTempDir("ai-tui-subset-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, { agentClients: canonicalAgentClients(["claude-code"]) });

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    const report = syncTemplates(projectRoot, templateRoot) as SyncReport;

    const skipped = report.managed.skippedTUI ?? [];
    assert.ok(skipped.includes(".opencode/commands/"));
    assert.ok(skipped.includes(".codex/hooks.json"));
    assert.ok(fs.existsSync(path.join(projectRoot, ".claude/commands/update-agent-infra.md")));
    assert.ok(!fs.existsSync(path.join(projectRoot, ".codex/hooks.json")));
    assert.deepEqual(mergedPendingTargets(report), expectedMergedTargets(["claude-code"]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: Claude rules use protected baselines while root CLAUDE.md stays user-owned", async () => {
  const tmpDir = createTempDir("ai-claude-owned-assets-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, { agentClients: canonicalAgentClients(["claude-code"]) });
    writeFile(projectRoot, "CLAUDE.md", "shared project instructions\n");
    const rootPath = path.join(projectRoot, "CLAUDE.md");
    const rootMtime = fs.statSync(rootPath).mtimeMs;

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    syncTemplates(projectRoot, templateRoot);
    const rulePath = path.join(projectRoot, ".claude/rules/tool-preferences.md");
    assert.equal(fs.readFileSync(rulePath, "utf8"), "managed rule\n");

    fs.writeFileSync(rulePath, "user rule\n", "utf8");
    const cfgPath = path.join(projectRoot, ".agents/.airc.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.agentClients = canonicalAgentClients([]);
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const disabled = syncTemplates(projectRoot, templateRoot);

    assert.equal(fs.readFileSync(rulePath, "utf8"), "user rule\n");
    assert.ok(disabled.managed.protected.some(({ target }) => target === ".claude/rules/tool-preferences.md"));
    assert.equal(fs.readFileSync(rootPath, "utf8"), "shared project instructions\n");
    assert.equal(fs.statSync(rootPath).mtimeMs, rootMtime);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: Antigravity uses shared skills without client-owned project assets", async () => {
  const tmpDir = createTempDir("ai-tui-switch-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, {
      agentClients: canonicalAgentClients(["claude-code", "antigravity-cli"]),
      skills: {
        sources: [],
        registrations: [{ name: "local-check", type: "project", path: ".agents/skills/local-check" }]
      }
    });

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    syncTemplates(projectRoot, templateRoot);
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/local-check/SKILL.md")));

    // Flip canonical project integration state to disable antigravity-cli.
    const cfgPath = path.join(projectRoot, ".agents/.airc.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.agentClients = canonicalAgentClients(["claude-code"]);
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const secondReport = syncTemplates(projectRoot, templateRoot);
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/local-check/SKILL.md")));
    assert.ok(!secondReport.managed.removed.some((p) => p.startsWith(".agents/skills/")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates leaves user-owned command files outside managed paths untouched", async () => {
  const tmpDir = createTempDir("ai-tui-custom-indep-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, { agentClients: canonicalAgentClients(["claude-code"]) });
    writeFile(
      projectRoot,
      ".acme/commands/analyze-task.cmd",
      "description: Analyze requirements for analyze-task\nskill: .agents/skills/analyze-task/SKILL.md\n"
    );

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    const report = syncTemplates(projectRoot, templateRoot);

    assert.ok(fs.existsSync(path.join(projectRoot, ".acme/commands/analyze-task.cmd")));
    // No .acme/* path should be in removed.
    assert.ok(!report.managed.removed.some((p) => p.startsWith(".acme/")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: empty canonical state disables every built-in client", async () => {
  const tmpDir = createTempDir("ai-tui-empty-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, { agentClients: canonicalAgentClients([]) });

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    const report = syncTemplates(projectRoot, templateRoot) as SyncReport;

    const skipped = report.managed.skippedTUI ?? [];
    // Every built-in TUI owned default path should be skipped.
    assert.ok(skipped.includes(".claude/commands/"));
    assert.ok(skipped.includes(".opencode/commands/"));
    assert.ok(skipped.includes(".codex/hooks.json"));
    // No built-in TUI files written.
    assert.ok(!fs.existsSync(path.join(projectRoot, ".claude/commands/update-agent-infra.md")));
    assert.ok(!fs.existsSync(path.join(projectRoot, ".opencode/commands/update-agent-infra.md")));
    assert.ok(!fs.existsSync(path.join(projectRoot, ".codex/hooks.json")));
    assert.deepEqual(mergedPendingTargets(report), expectedMergedTargets([]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: ejected entries owned by disabled TUIs are preserved and not removed", async () => {
  const tmpDir = createTempDir("ai-tui-ejected-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, {
      agentClients: canonicalAgentClients(["claude-code"]),
      files: {
        managed: [
          ".agents/skills/",
          ".claude/commands/",
          ".opencode/commands/"
        ],
        merged: [],
        ejected: [".codex/hooks.json"]
      }
    });
    // Local copy that the user has explicitly retained.
    writeFile(projectRoot, ".codex/hooks.json", '{"keep": true}\n');

    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    const report = syncTemplates(projectRoot, templateRoot);

    assert.equal(
      fs.readFileSync(path.join(projectRoot, ".codex/hooks.json"), "utf8"),
      '{"keep": true}\n'
    );
    assert.ok(!report.managed.removed.includes(".codex/hooks.json"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: canonical agentClients controls assets and rejects incomplete input", async () => {
  const tmpDir = createTempDir("ai-agent-clients-canonical-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, {
      agentClients: canonicalAgentClients([])
    });
    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );

    syncTemplates(projectRoot, templateRoot);
    assert.ok(!fs.existsSync(path.join(projectRoot, ".codex/hooks.json")));

    const cfgPath = path.join(projectRoot, ".agents/.airc.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.agentClients = canonicalAgentClients(["codex"]).slice(0, 3);
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    const invalidReport = syncTemplates(projectRoot, templateRoot);
    assert.equal(invalidReport.error, "MISSING_AGENT_CLIENT at agentClients");
    assert.ok(!fs.existsSync(path.join(projectRoot, ".codex/hooks.json")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: disabling Antigravity leaves shared skills untouched", async () => {
  const tmpDir = createTempDir("ai-tui-safe-disable-");
  try {
    const projectRoot = path.join(tmpDir, "project");
    const templateRoot = makeTemplateRoot(tmpDir);
    makeProject(projectRoot, {
      agentClients: canonicalAgentClients(["antigravity-cli"]),
      skills: {
        sources: [],
        registrations: [{ name: "local-check", type: "project", path: ".agents/skills/local-check" }]
      }
    });
    const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
      ".agents/skills/update-agent-infra/scripts/sync-templates.js"
    );
    syncTemplates(projectRoot, templateRoot);

    const cfgPath = path.join(projectRoot, ".agents/.airc.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.agentClients = canonicalAgentClients([]);
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

    const report = syncTemplates(projectRoot, templateRoot);
    assert.ok(fs.existsSync(path.join(projectRoot, ".agents/skills/local-check/SKILL.md")));
    assert.ok(!report.managed.removed.some((entry) => entry.startsWith(".agents/skills/")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

void test("syncTemplates: every built-in client subset converges idempotently", async () => {
  const ids = ["claude-code", "codex", "antigravity-cli", "opencode", "traecli"];
  const { syncTemplates } = await loadFreshEsm<SyncTemplatesModule>(
    ".agents/skills/update-agent-infra/scripts/sync-templates.js"
  );

  for (let mask = 0; mask < 32; mask += 1) {
    const tmpDir = createTempDir(`ai-tui-matrix-${mask}-`);
    try {
      const projectRoot = path.join(tmpDir, "project");
      const templateRoot = makeTemplateRoot(tmpDir);
      const enabled = ids.filter((_, index) => (mask & (1 << index)) !== 0);
      makeProject(projectRoot, { agentClients: canonicalAgentClients(enabled) });

      const first = syncTemplates(projectRoot, templateRoot) as SyncReport;
      const cfgPath = path.join(projectRoot, ".agents/.airc.json");
      const afterFirst = fs.readFileSync(cfgPath, "utf8");
      const second = syncTemplates(projectRoot, templateRoot);
      const afterSecond = fs.readFileSync(cfgPath, "utf8");

      assert.equal(afterSecond, afterFirst, `subset ${mask}: config must be idempotent`);
      assert.deepEqual(second.managed.created, [], `subset ${mask}: unexpected create`);
      assert.deepEqual(second.managed.written, [], `subset ${mask}: unexpected write`);
      assert.deepEqual(second.managed.removed, [], `subset ${mask}: unexpected removal`);
      assert.deepEqual(
        mergedPendingTargets(second as SyncReport),
        expectedMergedTargets(enabled),
        `subset ${mask}: merged pending targets`
      );
      assert.deepEqual(
        mergedPendingTargets(second as SyncReport),
        mergedPendingTargets(first),
        `subset ${mask}: merged pending targets must be idempotent`
      );
      const config = JSON.parse(afterSecond);
      for (const [index, id] of ids.entries()) {
        const adapterPath = {
          "claude-code": ".claude/commands/",
          codex: ".codex/hooks.json",
          "antigravity-cli": null,
          opencode: ".opencode/commands/",
          traecli: ".traecli/commands/"
        }[id]!;
        if (adapterPath === null) {
          continue;
        }
        assert.equal(
          config.files.managed.includes(adapterPath),
          (mask & (1 << index)) !== 0,
          `subset ${mask}: ${id} managed registry`
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});
