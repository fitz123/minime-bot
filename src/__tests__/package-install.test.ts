import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { generateKnowledgeV2Schema } from "../knowledge/layout.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOT_ROOT = resolve(__dirname, "..", "..");
const EXPECTED_BUNDLED_AGENT_FILES = ["planner.md", "reviewer.md", "scout.md", "worker.md"];
const EXPECTED_BUNDLED_PROMPT_FILES = ["implement-and-review.md", "implement.md", "scout-and-plan.md"];
const EXPECTED_MONITORING_EXAMPLE_FILES = [
  "ai.minime.alertmanager-webhook.plist",
  "ai.minime.runtime-doctor.plist",
  "alertmanager.yml",
  "minime.rules.test.yml",
  "minime.rules.yml",
  "prometheus.yml",
];
const KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES = 40 * 1024;
const RETIRED_GUARD_WRAPPER = ["guardian", "protect", "files"].join("-");
const RETIRED_GUARD_WRAPPER_PATTERN = new RegExp(RETIRED_GUARD_WRAPPER);
const RETIRED_CONTROL_WORKSPACE_ENV = ["MINIME", "WORKSPACE", "ROOT"].join("_");
const RETIRED_AGENT_WORKSPACE_ENV = ["MINIME", "AGENT", "WORKSPACE", "CWD"].join("_");
const RETIRED_PRODUCT_SEGMENT = ["ops", "worker"].join("-");
const RETIRED_PRIMARY_RESOURCE_MODULE = ["pi", "primary", "resources"].join("-");
const RETIRED_RECOVERY_PACKAGE_PREFIXES = [
  "dist/pi-extensions/recovery-mode.",
  "dist/pi-extensions/recovery-protocol.",
  "dist/recovery/",
  "dist/extensions/pi/recovery.js",
  "scripts/recovery_config.py",
  "scripts/recovery_ledger.py",
  "scripts/recovery_supervisor.py",
  "scripts/recovery_cli.py",
  "scripts/recovery_rootctl.py",
  "scripts/recovery_slots.py",
  "docs/recovery.md",
  "examples/recovery/",
];
const RETIRED_RECOVERY_INSTALLED_PATHS = [
  "dist/pi-extensions/recovery-mode.js",
  "dist/pi-extensions/recovery-protocol.js",
  "dist/recovery",
  "dist/extensions/pi/recovery.js",
  "scripts/recovery_config.py",
  "scripts/recovery_ledger.py",
  "scripts/recovery_supervisor.py",
  "scripts/recovery_cli.py",
  "scripts/recovery_rootctl.py",
  "scripts/recovery_slots.py",
  "docs/recovery.md",
  "examples/recovery",
];

interface PackedFile {
  path: string;
}

interface PackResult {
  filename: string;
  files: PackedFile[];
}

function commandEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    npm_config_loglevel: "error",
    ...extra,
  };
}

function parseNpmPackJson(stdout: string): PackResult {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.lastIndexOf("\n[");
  const jsonText = jsonStart === -1 ? trimmed : trimmed.slice(jsonStart + 1);
  const parsed = JSON.parse(jsonText) as PackResult[];
  assert.equal(parsed.length, 1);
  return parsed[0];
}

function runNpmPack(args: readonly string[], cwd = BOT_ROOT): PackResult {
  const result = spawnSync("npm", ["pack", "--json", ...args], {
    cwd,
    encoding: "utf8",
    env: commandEnv(),
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return parseNpmPackJson(result.stdout);
}

function createWorkspace(root: string): string {
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "agent-workspace"), { recursive: true });
  // Bound project-agent discovery to this fixture when TMPDIR is inside a checkout.
  mkdirSync(join(workspace, ".pi", "agents"), { recursive: true });
  mkdirSync(join(workspace, "config"), { recursive: true });
  writeFileSync(join(workspace, "config", "secrets.sops.yaml"), "placeholder: true\n", "utf8");
  writeFileSync(
    join(workspace, "config.yaml"),
    [
      "agents:",
      "  main:",
      "    workspaceCwd: ./agent-workspace",
      "    model: gpt-5.5",
      "secrets:",
      "  sopsFile: missing.sops.yaml",
      "telegramTokenSopsKey: telegram.bot_token",
      "bindings:",
      "  - chatId: 111",
      "    agentId: main",
      "    kind: dm",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(workspace, "crons.yaml"),
    [
      "crons:",
      "  - name: smoke",
      "    schedule: \"0 9 * * *\"",
      "    prompt: smoke",
      "    agentId: main",
      "    deliveryChatId: 111",
      "",
    ].join("\n"),
  );
  return workspace;
}

function writeWorkspaceFile(workspace: string, relPath: string, content: string): void {
  const path = join(workspace, ...relPath.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function createKnowledgeFixture(agentWorkspace: string): void {
  writeWorkspaceFile(agentWorkspace, "wiki/schema.md", generateKnowledgeV2Schema());
  writeWorkspaceFile(
    agentWorkspace,
    "wiki/pages/project/runtime.md",
    [
      "---",
      "name: Runtime",
      "description: Installed package runtime notes",
      "type: project",
      "---",
      "",
      "# Runtime",
      "",
      "The installed package can search synthetic Knowledge v2 pages.",
      "",
    ].join("\n"),
  );
  writeWorkspaceFile(
    agentWorkspace,
    "wiki/index.md",
    [
      "# Knowledge Index",
      "",
      "## Project",
      "",
      "- [Runtime](pages/project/runtime.md) - Installed package runtime notes",
      "",
    ].join("\n"),
  );
}

interface InstalledKnowledgeGitFixture {
  workspace: string;
  remote: string;
  peer: string;
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: commandEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed in ${cwd}: ${(result.stderr || result.stdout).trim()}`,
  );
  return result.stdout.trim();
}

function configureGitIdentity(workspace: string): void {
  git(workspace, ["config", "user.name", "Installed Knowledge Sync Test"]);
  git(workspace, ["config", "user.email", "installed-knowledge-sync@users.noreply.github.com"]);
  git(workspace, ["config", "commit.gpgSign", "false"]);
}

function commitWorkspaceFiles(
  workspace: string,
  message: string,
  files: Record<string, string>,
): string {
  for (const [relPath, content] of Object.entries(files)) {
    writeWorkspaceFile(workspace, relPath, content);
  }
  git(workspace, ["add", ...Object.keys(files)]);
  git(workspace, ["commit", "-m", message]);
  return git(workspace, ["rev-parse", "HEAD"]);
}

function createInstalledKnowledgeGitFixture(
  root: string,
  name: string,
): InstalledKnowledgeGitFixture {
  const fixtureRoot = join(root, name);
  const workspace = join(fixtureRoot, "workspace");
  const remote = join(fixtureRoot, "remote.git");
  const peer = join(fixtureRoot, "peer");
  mkdirSync(workspace, { recursive: true });
  git(fixtureRoot, ["init", "--bare", "--initial-branch=main", remote]);
  git(workspace, ["init", "--initial-branch=main"]);
  configureGitIdentity(workspace);
  commitWorkspaceFiles(workspace, "initial installed Knowledge fixture", {
    ".gitignore": ".tmp/\n",
    "README.md": "# Synthetic installed agent workspace\n\nShared baseline.\n",
    "wiki/schema.md": generateKnowledgeV2Schema(),
    "wiki/index.md": "# Knowledge Index\n\n_No active Knowledge pages._\n",
    "wiki/log.md": "# Knowledge Structural Log\n",
  });
  git(workspace, ["remote", "add", "origin", remote]);
  git(workspace, ["push", "-u", "origin", "main"]);
  git(fixtureRoot, ["clone", remote, peer]);
  configureGitIdentity(peer);
  return { workspace, remote, peer };
}

function syntheticKnowledgePage(
  name: string,
  description: string,
  type: "user" | "project" | "feedback" | "reference",
  body: string,
): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    `type: ${type}`,
    "---",
    "",
    `# ${name}`,
    "",
    body,
    "",
  ].join("\n");
}

function writeExactKnowledgeIndexSize(agentWorkspace: string, bytes: number): void {
  const prefix = "# Knowledge Index\n";
  writeWorkspaceFile(
    agentWorkspace,
    "wiki/index.md",
    `${prefix}${" ".repeat(bytes - Buffer.byteLength(prefix))}`,
  );
  assert.equal(readFileSync(join(agentWorkspace, "wiki", "index.md")).byteLength, bytes);
}

function collectSchemaFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectSchemaFiles(path));
    } else if (entry.isFile() && entry.name === "schema.md") {
      found.push(path);
    }
  }
  return found;
}

function runInstalledBin(projectDir: string, args: readonly string[], workspace: string): SpawnSyncReturns<string> {
  return spawnSync(join(projectDir, "node_modules", ".bin", "minime-bot"), args, {
    cwd: projectDir,
    encoding: "utf8",
    env: commandEnv({
      MINIME_CONTROL_WORKSPACE_ROOT: workspace,
    }),
  });
}

function runInstalledSamplerBin(projectDir: string, args: readonly string[], workspace: string): SpawnSyncReturns<string> {
  return spawnSync(join(projectDir, "node_modules", ".bin", "minime-codex-quota-sampler"), args, {
    cwd: projectDir,
    encoding: "utf8",
    env: commandEnv({
      MINIME_CONTROL_WORKSPACE_ROOT: workspace,
    }),
  });
}

function runInstalledDeliver(
  projectDir: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): SpawnSyncReturns<string> {
  return spawnSync("bash", [join(projectDir, "node_modules", "minime-bot", "scripts", "deliver.sh"), ...args], {
    cwd: projectDir,
    encoding: "utf8",
    env: commandEnv(env),
  });
}

function assertPackFiles(files: readonly string[]): void {
  for (const expected of [
    "dist/cli.js",
    "dist/agent-runtime.js",
    "dist/agent-runtime-worker.js",
    "dist/agent-runtime-client.js",
    "dist/agent-runtime-protocol.js",
    "dist/config.js",
    "dist/cron-runner.js",
    "dist/pi-rpc-protocol.js",
    "dist/pi-runtime.js",
    "dist/workspace-contract.js",
    "dist/workspace-validator.js",
    "dist/pi-extensions/subagent-args.js",
    "dist/pi-extensions/ask-agent-args.js",
    "dist/pi-extensions/pi-invocation.js",
    "dist/pi-extensions/acknowledged-steer.js",
    "dist/pi-extensions/session-effort.js",
    "dist/pi-extensions/compaction-continuation.js",
    "dist/pi-extensions/knowledge-tools.js",
    "dist/knowledge/sync.d.ts",
    "dist/knowledge/sync.js",
    "dist/pi-extensions/codex-transport-overflow.js",
    "dist/extensions/pi/codex-usage.js",
    "dist/extensions/pi/codex-fast.js",
    "dist/extensions/pi/codex-fast-LICENSE.md",
    "dist/pi-extensions/codex-fast-request.js",
    "dist/pi-extensions/cron-fast-request.js",
    "dist/cron-fast-env.js",
    "dist/codex-fast.js",
    "dist/verify-codex-fast.js",
    "dist/extensions/pi/acknowledged-steer.js",
    "dist/extensions/pi/session-effort.js",
    "dist/extensions/pi/compaction-continuation.js",
    "dist/extensions/pi/codex-transport-overflow.js",
    "dist/extensions/pi/knowledge-tools.js",
    "dist/extensions/pi/web-tools.js",
    "dist/extensions/pi/ask-agent/index.js",
    "dist/extensions/pi/subagent/agents.js",
    "dist/extensions/pi/subagent/index.js",
    "scripts/deliver.sh",
    "scripts/monitoring_native.py",
    "scripts/alertmanager_webhook.py",
    "scripts/bot_slots.py",
    "scripts/runtime_doctor.py",
    "scripts/restart-bot.sh",
    "scripts/run-cron.sh",
    "scripts/cron-bin/codex",
    "scripts/start-bot.sh",
    "telegram-bot.plist.example",
    "docs/launchd-operations.md",
    "docs/monitoring.md",
    ...EXPECTED_MONITORING_EXAMPLE_FILES.map((file) => `examples/monitoring/${file}`),
    ...EXPECTED_BUNDLED_AGENT_FILES.map((file) => `dist/extensions/pi/subagent/agents/${file}`),
    ...EXPECTED_BUNDLED_PROMPT_FILES.map((file) => `dist/extensions/pi/subagent/prompts/${file}`),
  ]) {
    assert.ok(files.includes(expected), `expected npm pack to include ${expected}`);
  }

  assert.ok(!files.some((file) => file.includes(RETIRED_GUARD_WRAPPER)), "guard extension should not be packed");
  const retiredOutputExtension = ["recovery", "plan"].join("-");
  const retiredKnowledgeWrapper = ["recovery", "knowledge", "tools"].join("-");
  assert.ok(!files.some((file) => file.includes(retiredOutputExtension)), "recovery output extension should not be packed");
  assert.ok(!files.some((file) => file.includes(retiredKnowledgeWrapper)), "recovery-only knowledge wrapper should not be packed");
  const retiredProviderMarker = ["tavi", "ly"].join("");
  assert.ok(
    !files.some((file) => file.toLowerCase().includes(retiredProviderMarker)),
    "retired provider artifacts should not be packed",
  );
  assert.ok(!files.some((file) => file.startsWith("src/")), "source TS should not be packed");
  assert.ok(!files.some((file) => file.startsWith(".claude/")), "source extension wrappers should not be packed");
  assert.ok(!files.some((file) => file.startsWith("extensions/")), "source Pi wrappers should not be packed");
  assert.ok(!files.some((file) => file.startsWith("test-fixtures/")), "workspace fixtures should not be packed");
  assert.ok(!files.some((file) => file.startsWith("dist/__tests__/")), "compiled tests should not be packed");
  assert.ok(
    !files.some((file) => file.includes(RETIRED_PRODUCT_SEGMENT)),
    "retired product artifacts should not be packed",
  );
  assert.ok(
    !files.some((file) => file.includes(RETIRED_PRIMARY_RESOURCE_MODULE)),
    "retired resource attestation artifacts should not be packed",
  );
  assert.ok(!files.includes("schema.md"), "retired root schema contract should not be packed");
  assert.ok(!files.some((file) => RETIRED_GUARD_WRAPPER_PATTERN.test(file)), "retired guard contract should not be packed");
  assert.ok(
    !files.some((file) => RETIRED_RECOVERY_PACKAGE_PREFIXES.some((prefix) => file.startsWith(prefix))),
    "retired recovery supervisor and capsule artifacts should not be packed",
  );
  assert.equal(
    files.filter((file) => file === "dist/extensions/pi/web-tools.js").length,
    1,
    "canonical web-tools wrapper must be packaged exactly once",
  );
  assert.equal(
    files.filter(
      (file) =>
        file === "dist/extensions/pi/compaction-continuation.js",
    ).length,
    1,
    "interactive compaction continuation wrapper must be packaged exactly once",
  );
}

describe("package artifact install", () => {
  it("npm pack --dry-run includes runtime artifacts and excludes source workspace files", { timeout: 120_000 }, () => {
    const staleFiles = [
      join(BOT_ROOT, "dist", "stale-pack-artifact.js"),
      join(BOT_ROOT, "dist", "stale-pack-artifact.d.ts"),
    ];
    mkdirSync(join(BOT_ROOT, "dist"), { recursive: true });
    for (const staleFile of staleFiles) {
      writeFileSync(staleFile, "throw new Error('stale artifact should not be packed');\n", "utf8");
    }

    try {
      const dryRun = runNpmPack(["--dry-run"]);
      const files = dryRun.files.map((file) => file.path);
      assertPackFiles(files);
      assert.ok(!files.includes("dist/stale-pack-artifact.js"), "stale dist JS should not be packed");
      assert.ok(!files.includes("dist/stale-pack-artifact.d.ts"), "stale dist declarations should not be packed");
    } finally {
      for (const staleFile of staleFiles) {
        try {
          unlinkSync(staleFile);
        } catch {
          // npm prepack removes these when the clean build path is working.
        }
      }
    }
  });

  it("installs the packed package and runs CLI plus generated Pi wrappers", { timeout: 180_000 }, () => {
    const temp = mkdtempSync(join(tmpdir(), "minime-package-install-"));
    const packDir = join(temp, "pack");
    const projectDir = join(temp, "project");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const workspace = createWorkspace(temp);
    const agentWorkspace = join(workspace, "agent-workspace");
    assert.deepEqual(collectSchemaFiles(workspace), [], "installed workspace fixture must not contain schema.md");
    createKnowledgeFixture(agentWorkspace);

    try {
      const pack = runNpmPack(["--pack-destination", packDir]);
      assertPackFiles(pack.files.map((file) => file.path));
      const tarball = join(packDir, pack.filename);
      assert.ok(existsSync(tarball), `expected tarball at ${tarball}`);

      writeFileSync(join(projectDir, "package.json"), "{\"type\":\"module\"}\n");
      const install = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
        cwd: projectDir,
        encoding: "utf8",
        env: commandEnv(),
      });
      assert.equal(install.status, 0, install.stderr || install.stdout);

      const installedPackage = join(projectDir, "node_modules", "minime-bot");
      assert.ok(statSync(join(installedPackage, "scripts/cron-bin/codex")).mode & 0o111, "packed cron shim must remain executable");
      for (const packageName of [
        "@earendil-works/pi-agent-core",
        "@earendil-works/pi-ai",
        "@earendil-works/pi-coding-agent",
        "@earendil-works/pi-tui",
      ]) {
        const manifest = JSON.parse(
          readFileSync(join(projectDir, "node_modules", ...packageName.split("/"), "package.json"), "utf8"),
        ) as { version?: string };
        assert.equal(manifest.version, "1.10.0", packageName);
      }
      const codingAgentRoot = join(
        projectDir,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
      );
      const codingAgentRequire = createRequire(join(codingAgentRoot, "package.json"));
      for (const packageName of [
        "@earendil-works/pi-agent-core",
        "@earendil-works/pi-ai",
        "@earendil-works/pi-tui",
      ]) {
        const nestedManifestPath = join(codingAgentRoot, "node_modules", ...packageName.split("/"), "package.json");
        const resolvedManifestPath = existsSync(nestedManifestPath)
          ? nestedManifestPath
          : join(projectDir, "node_modules", ...packageName.split("/"), "package.json");
        const nestedManifest = JSON.parse(
          readFileSync(resolvedManifestPath, "utf8"),
        ) as { version?: string };
        assert.equal(nestedManifest.version, "1.10.0", `Pi nested ${packageName}`);
      }
      assert.equal(
        (JSON.parse(readFileSync(codingAgentRequire.resolve("brace-expansion/package.json"), "utf8")) as {
          version?: string;
        }).version,
        "5.0.12",
      );
      assert.equal(
        (JSON.parse(readFileSync(codingAgentRequire.resolve("protobufjs/package.json"), "utf8")) as {
          version?: string;
        }).version,
        "7.6.6",
      );
      assert.equal(
        (JSON.parse(readFileSync(join(projectDir, "node_modules", "grammy", "package.json"), "utf8")) as {
          version?: string;
        }).version,
        "1.46.0",
      );
      assert.equal(
        (JSON.parse(
          readFileSync(join(projectDir, "node_modules", "@grammyjs", "types", "package.json"), "utf8"),
        ) as { version?: string }).version,
        "5.0.0",
      );
      for (const helper of [
        "monitoring_native.py",
        "alertmanager_webhook.py",
        "runtime_doctor.py",
      ]) {
        const helperPath = join(installedPackage, "scripts", helper);
        assert.ok(existsSync(helperPath), `expected installed native helper ${helper}`);
        const helperResult = spawnSync("python3", [helperPath, "--help"], {
          cwd: projectDir,
          encoding: "utf8",
          env: commandEnv(),
        });
        assert.equal(helperResult.status, 0, helperResult.stderr || helperResult.stdout || String(helperResult.error));
      }
      for (const plist of ["ai.minime.alertmanager-webhook.plist", "ai.minime.runtime-doctor.plist"]) {
        const plistPath = join(installedPackage, "examples", "monitoring", plist);
        const plistResult = spawnSync(
          "python3",
          ["-c", "import plistlib,sys; plistlib.load(open(sys.argv[1], 'rb'))", plistPath],
          { cwd: projectDir, encoding: "utf8", env: commandEnv() },
        );
        assert.equal(plistResult.status, 0, plistResult.stderr || String(plistResult.error));
      }

      const installedMonitoringDir = join(installedPackage, "examples", "monitoring");
      assert.deepEqual(
        readdirSync(installedMonitoringDir).sort(),
        EXPECTED_MONITORING_EXAMPLE_FILES,
      );
      for (const file of EXPECTED_MONITORING_EXAMPLE_FILES) {
        assert.equal(
          readFileSync(join(installedMonitoringDir, file), "utf8"),
          readFileSync(join(BOT_ROOT, "examples", "monitoring", file), "utf8"),
          `installed monitoring example must match the source artifact: ${file}`,
        );
      }

      const installedRuleFixturePath = join(installedMonitoringDir, "minime.rules.test.yml");
      const installedRuleFixture = parseYaml(
        readFileSync(installedRuleFixturePath, "utf8"),
      ) as { rule_files?: string[]; tests?: unknown[] };
      assert.deepEqual(installedRuleFixture.rule_files, ["minime.rules.yml"]);
      assert.ok((installedRuleFixture.tests?.length ?? 0) > 0);
      for (const ruleFile of installedRuleFixture.rule_files ?? []) {
        assert.ok(
          existsSync(join(installedMonitoringDir, ruleFile)),
          `installed rule fixture must resolve ${ruleFile} relative to the fixture`,
        );
      }

      const promtoolVersion = spawnSync("promtool", ["--version"], {
        cwd: installedPackage,
        encoding: "utf8",
        env: commandEnv(),
      });
      if (!promtoolVersion.error && promtoolVersion.status === 0) {
        const promtoolResult = spawnSync(
          "promtool",
          ["test", "rules", "examples/monitoring/minime.rules.test.yml"],
          {
            cwd: installedPackage,
            encoding: "utf8",
            env: commandEnv(),
          },
        );
        assert.equal(
          promtoolResult.status,
          0,
          promtoolResult.stderr || promtoolResult.stdout || String(promtoolResult.error),
        );
      }

      const cronImportCheck = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", INSTALLED_CRON_IMPORT_CHECK],
        {
          cwd: projectDir,
          encoding: "utf8",
          env: commandEnv({
            INSTALLED_CRON_RUNNER: join(installedPackage, "dist", "cron-runner.js"),
          }),
        },
      );
      assert.equal(
        cronImportCheck.status,
        0,
        cronImportCheck.stderr || cronImportCheck.stdout || String(cronImportCheck.error),
      );
      assert.equal(cronImportCheck.stdout, "");
      assert.equal(cronImportCheck.stderr, "");

      const help = runInstalledBin(projectDir, ["--help"], workspace);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /minime-bot workspace validate --workspace <path>/);
      assert.match(help.stdout, /minime-bot knowledge search --workspace <agent-workspace>/);
      assert.match(help.stdout, /minime-bot knowledge sync --workspace <agent-workspace> \[--json\]/);
      assert.doesNotMatch(help.stdout, /minime-bot recovery/);

      const retiredRecovery = runInstalledBin(
        projectDir,
        ["recovery", "status", "--workspace", workspace],
        workspace,
      );
      assert.equal(retiredRecovery.status, 2);
      assert.match(retiredRecovery.stderr, /unknown command: recovery status/);

      const samplerHelp = runInstalledSamplerBin(projectDir, ["--help"], workspace);
      assert.equal(samplerHelp.status, 0, samplerHelp.stderr || samplerHelp.stdout || String(samplerHelp.error));
      assert.match(samplerHelp.stdout, /minime-codex-quota-sampler|codex-quota-sampler/);

      const runtimeHelp = spawnSync(join(projectDir, "node_modules", ".bin", "minime-agent-runtime"), ["--help"], {
        cwd: projectDir, encoding: "utf8", env: commandEnv({ MINIME_CONTROL_WORKSPACE_ROOT: workspace }), timeout: 10_000,
      });
      assert.equal(runtimeHelp.status, 0, runtimeHelp.stderr || runtimeHelp.stdout || String(runtimeHelp.error));
      assert.match(runtimeHelp.stdout, /minime-agent-runtime --descriptor/);

      const samplerDryRun = runInstalledSamplerBin(
        projectDir,
        ["--dry-run", "--workspace", workspace, "--textfile-dir", join(temp, "quota-metrics")],
        workspace,
      );
      assert.equal(samplerDryRun.status, 0, samplerDryRun.stderr || samplerDryRun.stdout || String(samplerDryRun.error));
      const samplerDryRunJson = JSON.parse(samplerDryRun.stdout) as { method: string; dryRun: boolean };
      assert.equal(samplerDryRunJson.method, "GET");
      assert.equal(samplerDryRunJson.dryRun, true);

      const configValidate = runInstalledBin(projectDir, ["config", "validate", "--workspace", workspace], workspace);
      assert.equal(configValidate.status, 0, configValidate.stderr);
      assert.match(configValidate.stdout, /Config valid\./);
      assert.doesNotMatch(configValidate.stdout, /telegram\.bot_token/);

      const workspaceValidate = runInstalledBin(projectDir, ["workspace", "validate", "--workspace", workspace], workspace);
      assert.equal(workspaceValidate.status, 0, workspaceValidate.stderr);
      assert.match(workspaceValidate.stdout, /Workspace valid\./);
      assert.match(workspaceValidate.stdout, /Pi extension dir: .*node_modules\/minime-bot\/dist\/extensions\/pi/);

      const launchAgentsDir = join(temp, "LaunchAgents");
      const launchdDryRun = runInstalledBin(
        projectDir,
        ["launchd", "crons", "sync", "--workspace", workspace, "--dry-run", "--launch-agents-dir", launchAgentsDir],
        workspace,
      );
      assert.equal(launchdDryRun.status, 0, launchdDryRun.stderr || launchdDryRun.stdout);
      assert.match(launchdDryRun.stdout, /\[DRY-RUN\] create ai\.minime\.cron\.smoke/);
      assert.equal(existsSync(join(launchAgentsDir, "ai.minime.cron.smoke.plist")), false);

      const knowledgeSearch = runInstalledBin(
        projectDir,
        ["knowledge", "search", "--workspace", agentWorkspace, "--query", "synthetic", "--json"],
        workspace,
      );
      assert.equal(knowledgeSearch.status, 0, knowledgeSearch.stderr || knowledgeSearch.stdout);
      const searchJson = JSON.parse(knowledgeSearch.stdout) as {
        ok: boolean;
        layoutKind: string;
        results: Array<{ path: string; title: string }>;
      };
      assert.equal(searchJson.ok, true);
      assert.equal(searchJson.layoutKind, "v2");
      assert.equal(searchJson.results[0]?.path, "wiki/pages/project/runtime.md");

      const knowledgeGet = runInstalledBin(
        projectDir,
        [
          "knowledge",
          "get",
          "--workspace",
          agentWorkspace,
          "--path",
          "wiki/pages/project/runtime.md",
          "--from",
          "7",
          "--lines",
          "1",
        ],
        workspace,
      );
      assert.equal(knowledgeGet.status, 0, knowledgeGet.stderr || knowledgeGet.stdout);
      assert.equal(knowledgeGet.stdout, "# Runtime\n");

      const runtimeRelPath = "wiki/pages/project/runtime.md";
      const runtimeBytes = readFileSync(join(agentWorkspace, ...runtimeRelPath.split("/")));
      const knowledgeArchive = runInstalledBin(
        projectDir,
        [
          "knowledge",
          "update",
          "--workspace",
          agentWorkspace,
          "--op",
          "archive",
          "--path",
          runtimeRelPath,
          "--json",
        ],
        workspace,
      );
      assert.equal(knowledgeArchive.status, 0, knowledgeArchive.stderr || knowledgeArchive.stdout);
      const archiveJson = JSON.parse(knowledgeArchive.stdout) as {
        ok: boolean;
        action: string;
        archivePath: string;
      };
      assert.equal(archiveJson.ok, true);
      assert.equal(archiveJson.action, "archived");
      assert.equal(archiveJson.archivePath, `artifacts/knowledge-archive/${runtimeRelPath}`);
      assert.equal(existsSync(join(agentWorkspace, ...runtimeRelPath.split("/"))), false);

      const archivedSearch = runInstalledBin(
        projectDir,
        ["knowledge", "search", "--workspace", agentWorkspace, "--query", "synthetic", "--json"],
        workspace,
      );
      assert.equal(archivedSearch.status, 0, archivedSearch.stderr || archivedSearch.stdout);
      assert.equal(
        (JSON.parse(archivedSearch.stdout) as { results: Array<{ path: string }> }).results
          .some((result) => result.path === runtimeRelPath),
        false,
      );

      const knowledgeRestore = runInstalledBin(
        projectDir,
        [
          "knowledge",
          "update",
          "--workspace",
          agentWorkspace,
          "--op",
          "restore",
          "--path",
          runtimeRelPath,
          "--json",
        ],
        workspace,
      );
      assert.equal(knowledgeRestore.status, 0, knowledgeRestore.stderr || knowledgeRestore.stdout);
      assert.equal(
        (JSON.parse(knowledgeRestore.stdout) as { ok: boolean; action: string }).action,
        "restored",
      );
      assert.deepEqual(readFileSync(join(agentWorkspace, ...runtimeRelPath.split("/"))), runtimeBytes);

      const restoredSearch = runInstalledBin(
        projectDir,
        ["knowledge", "search", "--workspace", agentWorkspace, "--query", "synthetic", "--json"],
        workspace,
      );
      assert.equal(restoredSearch.status, 0, restoredSearch.stderr || restoredSearch.stdout);
      assert.equal(
        (JSON.parse(restoredSearch.stdout) as { results: Array<{ path: string }> }).results
          .some((result) => result.path === runtimeRelPath),
        true,
      );

      writeExactKnowledgeIndexSize(agentWorkspace, KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES);
      const quietMaintenance = runInstalledBin(
        projectDir,
        ["knowledge", "maintain", "--workspace", agentWorkspace],
        workspace,
      );
      assert.equal(quietMaintenance.status, 0, quietMaintenance.stderr || quietMaintenance.stdout);
      assert.equal(quietMaintenance.stdout, "");
      assert.equal(quietMaintenance.stderr, "");
      assert.equal(
        readFileSync(join(agentWorkspace, "wiki", "index.md")).byteLength,
        KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES,
      );

      writeExactKnowledgeIndexSize(agentWorkspace, KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES + 1);
      const pressuredMaintenance = runInstalledBin(
        projectDir,
        ["knowledge", "maintain", "--workspace", agentWorkspace, "--json"],
        workspace,
      );
      assert.equal(
        pressuredMaintenance.status,
        0,
        pressuredMaintenance.stderr || pressuredMaintenance.stdout,
      );
      const maintenanceJson = JSON.parse(pressuredMaintenance.stdout) as {
        stopReason: string;
        bytesBefore: number;
        bytesAfter: number;
        archivedCount: number;
        mutated: boolean;
        skipped: { nonDated: number };
      };
      assert.equal(maintenanceJson.stopReason, "eligible-exhausted");
      assert.equal(
        maintenanceJson.bytesBefore,
        KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES + 1,
      );
      assert.equal(
        maintenanceJson.bytesAfter,
        KNOWLEDGE_MAINTENANCE_HIGH_WATERMARK_BYTES + 1,
      );
      assert.equal(maintenanceJson.archivedCount, 0);
      assert.equal(maintenanceJson.mutated, false);
      assert.equal(maintenanceJson.skipped.nonDated, 1);

      const knowledgeBodyFile = join(temp, "installed-knowledge-body.md");
      writeFileSync(knowledgeBodyFile, "# Installed Update\n\nInstalled package CLI update is searchable.\n", "utf8");
      const knowledgeUpdate = runInstalledBin(
        projectDir,
        [
          "knowledge",
          "update",
          "--workspace",
          agentWorkspace,
          "--op",
          "upsert",
          "--type",
          "project",
          "--slug",
          "installed-update",
          "--frontmatter",
          JSON.stringify({
            name: "Installed Update",
            description: "Installed package CLI update",
            type: "project",
          }),
          "--body-file",
          knowledgeBodyFile,
          "--json",
        ],
        workspace,
      );
      assert.equal(knowledgeUpdate.status, 0, knowledgeUpdate.stderr || knowledgeUpdate.stdout);
      const updateJson = JSON.parse(knowledgeUpdate.stdout) as { ok: boolean; path: string; indexPath: string };
      assert.equal(updateJson.ok, true);
      assert.equal(updateJson.path, "wiki/pages/project/installed-update.md");
      assert.equal(updateJson.indexPath, "wiki/index.md");

      const updatedSearch = runInstalledBin(
        projectDir,
        ["knowledge", "search", "--workspace", agentWorkspace, "--query", "installed package CLI update", "--json"],
        workspace,
      );
      assert.equal(updatedSearch.status, 0, updatedSearch.stderr || updatedSearch.stdout);
      const updatedSearchJson = JSON.parse(updatedSearch.stdout) as {
        ok: boolean;
        results: Array<{ path: string }>;
      };
      assert.equal(updatedSearchJson.ok, true);
      assert.ok(
        updatedSearchJson.results.some((result) => result.path === "wiki/pages/project/installed-update.md"),
        updatedSearch.stdout,
      );

      const syncFixture = createInstalledKnowledgeGitFixture(temp, "installed-sync-divergence");
      const localTip = commitWorkspaceFiles(syncFixture.workspace, "local installed Knowledge page", {
        "wiki/pages/project/local-sync.md": syntheticKnowledgePage(
          "Local Sync",
          "Synthetic installed local convergence record",
          "project",
          "Installed local convergence detail.",
        ),
        "wiki/index.md": "# Stale local installed index\n",
        "wiki/log.md": "# Knowledge Structural Log\n\n- local installed structural entry\n",
      });
      const remoteTip = commitWorkspaceFiles(syncFixture.peer, "remote installed Knowledge page", {
        "wiki/pages/user/remote-sync.md": syntheticKnowledgePage(
          "Remote Sync",
          "Synthetic installed remote convergence record",
          "user",
          "Installed remote convergence detail.",
        ),
        "wiki/index.md": "# Stale remote installed index\n",
        "wiki/log.md": "# Knowledge Structural Log\n\n- remote installed structural entry\n",
      });
      git(syncFixture.peer, ["push", "origin", "main"]);

      const installedSync = runInstalledBin(
        projectDir,
        ["knowledge", "sync", "--workspace", syncFixture.workspace, "--json"],
        workspace,
      );
      assert.equal(installedSync.status, 0, installedSync.stderr || installedSync.stdout);
      const installedSyncJson = JSON.parse(installedSync.stdout) as {
        ok: boolean;
        classification: string;
        commit: string;
      };
      assert.equal(installedSyncJson.ok, true);
      assert.equal(installedSyncJson.classification, "diverged");
      assert.equal(
        git(syncFixture.workspace, ["rev-parse", "refs/heads/main"]),
        git(syncFixture.remote, ["rev-parse", "refs/heads/main"]),
      );
      git(syncFixture.workspace, ["merge-base", "--is-ancestor", localTip, installedSyncJson.commit]);
      git(syncFixture.workspace, ["merge-base", "--is-ancestor", remoteTip, installedSyncJson.commit]);
      const installedSyncIndex = readFileSync(join(syncFixture.workspace, "wiki/index.md"), "utf8");
      assert.match(installedSyncIndex, /\[Local Sync\]\(pages\/project\/local-sync\.md\)/);
      assert.match(installedSyncIndex, /\[Remote Sync\]\(pages\/user\/remote-sync\.md\)/);
      assert.doesNotMatch(installedSyncIndex, /Stale (?:local|remote) installed index/);

      const convergedSearch = runInstalledBin(
        projectDir,
        ["knowledge", "search", "--workspace", syncFixture.workspace, "--query", "installed convergence", "--json"],
        workspace,
      );
      assert.equal(convergedSearch.status, 0, convergedSearch.stderr || convergedSearch.stdout);
      const convergedPaths = (JSON.parse(convergedSearch.stdout) as {
        results: Array<{ path: string }>;
      }).results
        .map((result) => result.path)
        .filter((path) => path.startsWith("wiki/pages/"))
        .sort();
      assert.deepEqual(convergedPaths, [
        "wiki/pages/project/local-sync.md",
        "wiki/pages/user/remote-sync.md",
      ]);
      assert.equal(git(syncFixture.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]), "");

      const conflictFixture = createInstalledKnowledgeGitFixture(temp, "installed-sync-conflict");
      const localReadme = "# Synthetic installed agent workspace\n\nLocal committed claim.\n";
      const remoteReadme = "# Synthetic installed agent workspace\n\nRemote committed claim.\n";
      const conflictLocalTip = commitWorkspaceFiles(conflictFixture.workspace, "local installed conflict", {
        "README.md": localReadme,
      });
      const conflictRemoteTip = commitWorkspaceFiles(conflictFixture.peer, "remote installed conflict", {
        "README.md": remoteReadme,
      });
      git(conflictFixture.peer, ["push", "origin", "main"]);

      const installedConflict = runInstalledBin(
        projectDir,
        ["knowledge", "sync", "--workspace", conflictFixture.workspace, "--json"],
        workspace,
      );
      assert.equal(installedConflict.status, 1, installedConflict.stderr || installedConflict.stdout);
      assert.equal(installedConflict.stderr, "");
      const conflictJson = JSON.parse(installedConflict.stdout) as {
        ok: boolean;
        status: string;
        reason: string;
        conflictPaths: string[];
      };
      assert.deepEqual(
        {
          ok: conflictJson.ok,
          status: conflictJson.status,
          reason: conflictJson.reason,
          conflictPaths: conflictJson.conflictPaths,
        },
        {
          ok: false,
          status: "conflict",
          reason: "non-knowledge-conflict",
          conflictPaths: ["README.md"],
        },
      );
      assert.equal(git(conflictFixture.workspace, ["rev-parse", "refs/heads/main"]), conflictLocalTip);
      assert.equal(git(conflictFixture.remote, ["rev-parse", "refs/heads/main"]), conflictRemoteTip);
      assert.equal(readFileSync(join(conflictFixture.workspace, "README.md"), "utf8"), localReadme);
      assert.equal(git(conflictFixture.workspace, ["status", "--porcelain=v1", "--untracked-files=all"]), "");

      const fakeBin = join(temp, "fake-bin");
      const payloadPath = join(temp, "telegram-payload.json");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(
        join(fakeBin, "curl"),
        [
          "#!/bin/bash",
          "set -euo pipefail",
          "payload=''",
          "while [ \"$#\" -gt 0 ]; do",
          "  if [ \"$1\" = \"-d\" ]; then",
          "    shift",
          "    payload=\"$1\"",
          "  fi",
          "  shift || true",
          "done",
          "cat >/dev/null",
          "printf '%s' \"$payload\" > \"$TELEGRAM_PAYLOAD_PATH\"",
          "printf '{\"ok\":true}'",
          "",
        ].join("\n"),
        "utf8",
      );
      chmodSync(join(fakeBin, "curl"), 0o755);
      const deliver = runInstalledDeliver(projectDir, ["111", "**bold**"], {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        CURL_BIN: join(fakeBin, "curl"),
        TELEGRAM_BOT_TOKEN: "fixture-token",
        TELEGRAM_PAYLOAD_PATH: payloadPath,
        LOG_DIR: join(temp, "logs"),
        ECHO_DIR_BASE: join(temp, "echo"),
      });
      assert.equal(deliver.status, 0, deliver.stderr || deliver.stdout || String(deliver.error));
      const payload = JSON.parse(readFileSync(payloadPath, "utf8")) as { parse_mode?: string; text?: string };
      assert.equal(payload.parse_mode, "HTML");
      assert.match(payload.text ?? "", /<b>bold<\/b>/);

      const artifactCheck = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", INSTALLED_ARTIFACT_CHECK],
        {
          cwd: projectDir,
          encoding: "utf8",
          env: commandEnv({
            FIXTURE_WORKSPACE: workspace,
            MINIME_AGENT_WORKSPACE_ROOT: agentWorkspace,
            MINIME_CONTROL_WORKSPACE_ROOT: workspace,
            [RETIRED_AGENT_WORKSPACE_ENV]: join(temp, "stale-agent-workspace"),
            [RETIRED_CONTROL_WORKSPACE_ENV]: join(temp, "stale-control-workspace"),
            SOURCE_BOT_ROOT: BOT_ROOT,
          }),
        },
      );
      assert.equal(artifactCheck.status, 0, artifactCheck.stderr || artifactCheck.stdout);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

const INSTALLED_CRON_IMPORT_CHECK = String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

const cronRunnerPath = process.env.INSTALLED_CRON_RUNNER;
assert.ok(cronRunnerPath, "INSTALLED_CRON_RUNNER is required");

const blockedCalls = [];
function blockMethod(target, name, label) {
  const original = target[name];
  assert.equal(typeof original, "function", label + "." + name);
  target[name] = (...args) => {
    blockedCalls.push({ label, name, args: args.length });
    throw new Error("blocked import-time side effect: " + label + "." + name);
  };
}

for (const name of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]) {
  blockMethod(childProcess, name, "child_process");
}
for (const name of ["appendFileSync", "mkdirSync", "renameSync", "unlinkSync", "writeFileSync"]) {
  blockMethod(fs, name, "fs");
}
for (const name of ["get", "request"]) {
  blockMethod(http, name, "http");
  blockMethod(https, name, "https");
}
for (const name of ["connect", "createConnection"]) {
  blockMethod(net, name, "net");
}
blockMethod(tls, "connect", "tls");
for (const name of ["chdir", "exit", "kill"]) {
  blockMethod(process, name, "process");
}
syncBuiltinESMExports();

const originalFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  blockedCalls.push({ label: "global", name: "fetch", args: args.length });
  throw new Error("blocked import-time side effect: global.fetch");
};

const processEvents = [
  "beforeExit",
  "exit",
  "SIGINT",
  "SIGTERM",
  "uncaughtException",
  "unhandledRejection",
];
const before = {
  cwd: process.cwd(),
  exitCode: process.exitCode,
  listeners: Object.fromEntries(processEvents.map((event) => [event, process.listenerCount(event)])),
};

const cronRunner = await import(pathToFileURL(cronRunnerPath).href);

assert.equal(typeof cronRunner.main, "function");
assert.equal(typeof cronRunner.writeCronHealthMetric, "function");
assert.equal(cronRunner.MINIME_CRON_UNRESOLVED_MARKER, "[[MINIME_CRON_UNRESOLVED_V1]]");
assert.deepEqual(blockedCalls, []);
assert.equal(process.cwd(), before.cwd);
assert.equal(process.exitCode, before.exitCode);
for (const event of processEvents) {
  assert.equal(process.listenerCount(event), before.listeners[event], event);
}
globalThis.fetch = originalFetch;
`;

const INSTALLED_ARTIFACT_CHECK = String.raw`
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = process.env.FIXTURE_WORKSPACE;
const sourceBotRoot = process.env.SOURCE_BOT_ROOT;
assert.ok(workspace, "FIXTURE_WORKSPACE is required");
assert.ok(sourceBotRoot, "SOURCE_BOT_ROOT is required");

const projectDir = process.cwd();
const packageDir = join(projectDir, "node_modules", "minime-bot");
const artifactDir = join(packageDir, "dist", "extensions", "pi");
const fastLicense = readFileSync(join(artifactDir, "codex-fast-LICENSE.md"), "utf8");
assert.match(fastLicense, /Copyright \(c\) 2026 narumiruna/);
assert.match(fastLicense, /Copyright \(c\) 2026 llblab/);
assert.match(fastLicense, /Permission is hereby granted/);
const agentWorkspace = join(workspace, "agent-workspace");
const controlWorkspaceEnv = "MINIME_CONTROL_WORKSPACE_ROOT";
const agentWorkspaceEnv = "MINIME_AGENT_WORKSPACE_ROOT";
const retiredControlWorkspaceEnv = ["MINIME", "WORKSPACE", "ROOT"].join("_");
const retiredAgentWorkspaceEnv = ["MINIME", "AGENT", "WORKSPACE", "CWD"].join("_");
const importFile = (path) => import(pathToFileURL(path).href);
const importPackageFile = (relpath) => importFile(join(packageDir, relpath));
const expectedBundledAgentFiles = ${JSON.stringify(EXPECTED_BUNDLED_AGENT_FILES)};
const expectedBundledPromptFiles = ${JSON.stringify(EXPECTED_BUNDLED_PROMPT_FILES)};
const retiredGuardWrapperPattern = new RegExp(["guardian", "protect", "files"].join("-"));
const retiredRecoveryArtifacts = ${JSON.stringify(RETIRED_RECOVERY_INSTALLED_PATHS)};

const installedRpcEntry = fileURLToPath(
  import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"),
);
const installedPiRoot = join(
  projectDir,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
);
const installedPiManifest = JSON.parse(
  readFileSync(join(installedPiRoot, "package.json"), "utf8"),
);
const { resolvePackageOwnedPiInvocation } = await importPackageFile("dist/pi-runtime.js");
const installedRpcInvocation = resolvePackageOwnedPiInvocation("rpc", ["--offline"]);
const installedCliInvocation = resolvePackageOwnedPiInvocation("cli", ["--offline"]);

assert.equal(installedPiManifest.version, "1.10.0");
assert.equal(installedRpcEntry, join(installedPiRoot, "dist", "bundle", "rpc-entry.js"));
assert.deepEqual(installedRpcInvocation.args, [installedRpcEntry, "--offline"]);
assert.deepEqual(
  installedCliInvocation.args,
  [join(installedPiRoot, installedPiManifest.bin.pi), "--offline"],
);
assert.equal(installedRpcInvocation.diagnostic.versionMismatch, false);
assert.equal(installedCliInvocation.diagnostic.versionMismatch, false);

const { OPENAI_CODEX_MODELS } = await import(
  "@earendil-works/pi-ai/providers/openai-codex.models"
);
for (const id of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]) {
  assert.equal(OPENAI_CODEX_MODELS[id].contextWindow, 272000, id);
  assert.equal(OPENAI_CODEX_MODELS[id].maxTokens, 128000, id);
}

function extensionPathsFromArgs(args) {
  const paths = [];
  for (let idx = 0; idx < args.length; idx += 2) {
    assert.equal(args[idx], "--extension");
    assert.equal(typeof args[idx + 1], "string");
    paths.push(args[idx + 1]);
  }
  return paths;
}

function assertCanonicalWebWrapper(label, paths) {
  assert.equal(
    paths.filter((path) => path.endsWith("/web-tools.js")).length,
    1,
    label + " must load the canonical web-tools wrapper exactly once",
  );
}

function assertNoGuardContract(label, args) {
  assert.doesNotMatch(JSON.stringify(args), retiredGuardWrapperPattern, label);
}

function installedCodexToken(accountId, marker) {
  return [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      marker,
    })).toString("base64url"),
    Buffer.from("signature-" + marker).toString("base64url"),
  ].join(".");
}

function installedCodexContext(providerToken, requestToken = providerToken) {
  return {
    model: { provider: "openai-codex", id: "gpt-installed", api: "openai-codex-responses" },
    modelRegistry: {
      isUsingOAuth: () => true,
      getProviderAuth: async () => ({ auth: { apiKey: providerToken }, source: "OAuth" }),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: requestToken }),
    },
  };
}

function extensionPathsFromSpawnArgs(args) {
  const paths = [];
  for (let idx = 0; idx < args.length; idx++) {
    if (args[idx] === "--extension") {
      assert.equal(typeof args[idx + 1], "string");
      paths.push(args[idx + 1]);
    }
  }
  return paths;
}

class FakeReadable extends EventEmitter {
  emitData(text) {
    this.emit("data", Buffer.from(text));
  }
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new FakeReadable();
    this.stderr = new FakeReadable();
    this.killed = false;
    this.killSignals = [];
  }

  kill(signal) {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }

  emitClose(code) {
    this.emit("close", code);
  }
}

const piRpc = await importPackageFile("dist/pi-rpc-protocol.js");
for (const relpath of retiredRecoveryArtifacts) {
  assert.equal(existsSync(join(packageDir, relpath)), false, relpath);
}
const parentExtensionArgs = piRpc.resolvePiExtensionArgs({ env: {} });
const extensionPaths = extensionPathsFromArgs(parentExtensionArgs);
assert.deepEqual(
  extensionPaths.map((path) => relative(artifactDir, path)),
  [
    "acknowledged-steer.js",
    "session-effort.js",
    "compaction-continuation.js",
    "codex-transport-overflow.js",
    "codex-fast.js",
    "web-tools.js",
    "knowledge-tools.js",
    "subagent/index.js",
    "ask-agent/index.js",
  ],
);
assertCanonicalWebWrapper("interactive parent", extensionPaths);
assert.equal(extensionPaths.some((path) => path.endsWith("/recovery.js")), false);
assertNoGuardContract("parent Pi extension args must not load the retired guard", parentExtensionArgs);

const subagentChildExtensionArgs = piRpc.resolvePiSubagentChildExtensionArgs({ env: {} });
assert.deepEqual(
  extensionPathsFromArgs(subagentChildExtensionArgs).map((path) => relative(artifactDir, path)),
  ["codex-transport-overflow.js", "web-tools.js", "knowledge-tools.js"],
);
assertCanonicalWebWrapper("subagent child", extensionPathsFromArgs(subagentChildExtensionArgs));
assert.equal(
  extensionPathsFromArgs(subagentChildExtensionArgs).some(
    (path) => path.endsWith("/compaction-continuation.js"),
  ),
  false,
);
assertNoGuardContract("subagent child extension args must not load the retired guard", subagentChildExtensionArgs);

const cronExtensionArgs = piRpc.resolvePiExtensionArgs({
  env: {},
  relpaths: piRpc.PI_CRON_WRAPPER_RELPATHS,
});
assert.deepEqual(
  extensionPathsFromArgs(cronExtensionArgs).map((path) => relative(artifactDir, path)),
  ["codex-fast.js", "web-tools.js", "knowledge-tools.js"],
);
assertCanonicalWebWrapper("cron", extensionPathsFromArgs(cronExtensionArgs));
assert.equal(
  extensionPathsFromArgs(cronExtensionArgs).some(
    (path) => path.endsWith("/compaction-continuation.js"),
  ),
  false,
);
assertNoGuardContract("cron Pi extension args must not load the retired guard", cronExtensionArgs);

for (const extensionPath of extensionPaths) {
  assert.ok(extensionPath.startsWith(artifactDir + "/"), extensionPath);
  assert.equal(extensionPath.startsWith(join(sourceBotRoot, "extensions", "pi")), false);
  const mod = await importFile(extensionPath);
  assert.equal(typeof mod.default, "function", extensionPath);
}

const compactionContinuation = await importFile(
  join(artifactDir, "compaction-continuation.js"),
);
const compactionContinuationContract = await importPackageFile(
  "dist/pi-extensions/compaction-continuation.js",
);
const compactionHandlers = new Map();
const compactionSentMessages = [];
const compactionUserMessages = [];
compactionContinuation.default({
  on(event, handler) {
    compactionHandlers.set(event, [...(compactionHandlers.get(event) ?? []), handler]);
  },
  sendMessage(message, options) {
    compactionSentMessages.push({ message, options });
  },
  sendUserMessage(message) {
    compactionUserMessages.push(message);
  },
  events: {
    emit() {},
    on() {
      return () => {};
    },
  },
});
const compactionContext = {
  hasPendingMessages() {
    return false;
  },
};
const emitCompactionEvent = (event, payload = {}) => {
  return (compactionHandlers.get(event) ?? []).map((handler) =>
    handler({ type: event, ...payload }, compactionContext)
  );
};
emitCompactionEvent("agent_end", {
  messages: [{
    role: "assistant",
    stopReason: "length",
    content: [{ type: "thinking", thinking: "unfinished installed reasoning" }],
  }],
});
emitCompactionEvent("session_before_compact", {
  reason: "threshold",
  willRetry: false,
});
emitCompactionEvent("session_compact", {
  reason: "threshold",
  willRetry: false,
});
emitCompactionEvent("session_compact", {
  reason: "threshold",
  willRetry: false,
});
assert.deepEqual(compactionSentMessages, [{
  message: {
    customType: compactionContinuationContract.PI_COMPACTION_CONTINUATION_CUSTOM_TYPE,
    content: [],
    display: false,
  },
  options: { deliverAs: "followUp" },
}]);
assert.deepEqual(compactionUserMessages, []);
const installedMarker = {
  role: "custom",
  ...compactionSentMessages[0].message,
  timestamp: Date.now(),
};
emitCompactionEvent("message_end", { message: installedMarker });
assert.equal(installedMarker.role, "bashExecution");
assert.equal(installedMarker.excludeFromContext, true);
const installedContextMessages = emitCompactionEvent(
  "context",
  { messages: [installedMarker] },
)[0].messages;
assert.equal(installedContextMessages.length, 1);
assert.deepEqual(
  {
    ...installedContextMessages[0],
    timestamp: 0,
  },
  {
    role: "custom",
    customType: compactionContinuationContract.PI_COMPACTION_CONTINUATION_CUSTOM_TYPE,
    content: compactionContinuationContract.PI_COMPACTION_CONTINUATION_CONTENT,
    display: false,
    timestamp: 0,
  },
);

const configMod = await importPackageFile("dist/config.js");
const loadedConfig = configMod.loadConfig(join(workspace, "config.yaml"), {
  resolveSecrets: false,
  workspaceRoot: workspace,
});
assert.equal(loadedConfig.agents.main.workspaceCwd, agentWorkspace);
const childEnv = piRpc.buildPiSpawnEnv(loadedConfig.agents.main.workspaceCwd);
assert.equal(childEnv[controlWorkspaceEnv], workspace);
assert.equal(childEnv[agentWorkspaceEnv], agentWorkspace);
assert.equal(childEnv[retiredControlWorkspaceEnv], undefined);
assert.equal(childEnv[retiredAgentWorkspaceEnv], undefined);
assert.equal(childEnv.TELEGRAM_BOT_TOKEN, undefined);
assert.equal(childEnv.DISCORD_BOT_TOKEN, undefined);

const workspaceContract = await importPackageFile("dist/workspace-contract.js");
const validator = await importPackageFile("dist/workspace-validator.js");
const launchdCronPlists = await importPackageFile("dist/launchd-cron-plists.js");

const defaultContract = workspaceContract.resolveWorkspaceContract({
  workspace,
  cwd: projectDir,
  env: {},
});
const defaultResult = validator.validateWorkspaceContract(defaultContract);
assert.equal(validator.workspaceValidationErrors(defaultResult).length, 0);

const installedLaunchAgentsDir = join(projectDir, "installed-launch-agents");
const launchdCronResult = launchdCronPlists.generateLaunchdCronPlists({
  workspace,
  launchAgentsDir: installedLaunchAgentsDir,
  env: { MINIME_CONTROL_WORKSPACE_ROOT: workspace, HOME: join(projectDir, "home") },
  homeDir: join(projectDir, "home"),
  uid: 501,
});
assert.equal(launchdCronResult.context.runCronScript, join(packageDir, "scripts", "run-cron.sh"));
assert.ok(launchdCronResult.plists[0].content.includes("<string>" + join(packageDir, "scripts", "run-cron.sh") + "</string>"));
assert.equal(launchdCronResult.plists[0].content.replaceAll(dirname(projectDir), "<install-fixture>").includes(sourceBotRoot), false);

const registeredTools = [];
const registeredToolDefs = [];
const resourceHandlers = [];
const toolCallHandlers = [];
const fakePi = {
  on(event, handler) {
    if (event === "resources_discover") {
      resourceHandlers.push(handler);
    }
    if (event === "tool_call") {
      toolCallHandlers.push(handler);
    }
  },
  registerTool(tool) {
    registeredTools.push(tool.name);
    registeredToolDefs.push(tool);
  },
};

const fakeBinDir = join(projectDir, "fake-bin");
mkdirSync(fakeBinDir, { recursive: true });
process.env.PATH = fakeBinDir + ":" + process.env.PATH;

const callerControlledCwd = join(projectDir, "caller-controlled-subagent-cwd");
mkdirSync(callerControlledCwd, { recursive: true });
process.chdir(callerControlledCwd);
const subagentChildEnv = piRpc.buildPiSubagentChildSpawnEnv(callerControlledCwd);
assert.equal(process.cwd(), callerControlledCwd);
assert.equal(subagentChildEnv[controlWorkspaceEnv], workspace);
assert.equal(subagentChildEnv[agentWorkspaceEnv], callerControlledCwd);
assert.equal(subagentChildEnv[retiredControlWorkspaceEnv], undefined);
assert.equal(subagentChildEnv[retiredAgentWorkspaceEnv], undefined);
assert.equal(subagentChildEnv.TELEGRAM_BOT_TOKEN, undefined);
assert.equal(subagentChildEnv.DISCORD_BOT_TOKEN, undefined);

process.chdir(agentWorkspace);

const fetchCalls = [];
const oldFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  return new Response([
    'data: {"type":"response.output_text.delta","delta":"Installed "}',
    'data: {"type":"response.output_text.delta","delta":"answer."}',
    'data: {"type":"response.completed","response":{"id":"resp_installed","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}',
    'data: [DONE]',
    '',
  ].join("\n\n"), { status: 200, headers: { "Content-Type": "text/event-stream" } });
};

const webTools = await importFile(join(artifactDir, "web-tools.js"));
webTools.default(fakePi);
const knowledgeTools = await importFile(join(artifactDir, "knowledge-tools.js"));
knowledgeTools.default(fakePi);
const subagent = await importFile(join(artifactDir, "subagent", "index.js"));
subagent.default(fakePi);
const askAgent = await importFile(join(artifactDir, "ask-agent", "index.js"));
askAgent.default(fakePi);
assert.deepEqual(
  registeredTools
    .filter((name) => ["web_search", "knowledge_search", "knowledge_get", "knowledge_update", "subagent", "ask_agent"].includes(name))
    .sort(),
  ["ask_agent", "knowledge_get", "knowledge_search", "knowledge_update", "subagent", "web_search"],
);
assert.equal(registeredTools.filter((name) => name === "web_search").length, 1);

// pi-dynamic-workflows creates in-memory sessions with SettingsManager and
// createAgentSession. Model that exact Pi boundary using the globally configured
// installed wrapper: the child inherits web_search from settings and receives no
// second custom registration path.
const piCodingAgent = await importFile(
  join(projectDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
);
const workflowAgentDir = join(projectDir, "workflow-agent-dir");
mkdirSync(workflowAgentDir, { recursive: true });
const workflowSettings = piCodingAgent.SettingsManager.inMemory({
  extensions: [join(artifactDir, "web-tools.js")],
});
const workflowChild = await piCodingAgent.createAgentSession({
  cwd: agentWorkspace,
  agentDir: workflowAgentDir,
  settingsManager: workflowSettings,
  sessionManager: piCodingAgent.SessionManager.inMemory(agentWorkspace),
  customTools: piCodingAgent.createCodingTools(agentWorkspace),
});
try {
  assert.deepEqual(workflowChild.extensionsResult.errors, []);
  assertCanonicalWebWrapper(
    "dynamic-workflow in-memory child",
    workflowChild.extensionsResult.extensions.map((extension) => extension.path),
  );
  assert.equal(
    workflowChild.session.getActiveToolNames().filter((name) => name === "web_search").length,
    1,
  );
  assert.equal(
    workflowChild.session.getAllTools().filter((tool) => tool.name === "web_search").length,
    1,
  );
} finally {
  workflowChild.session.dispose();
}

const askAgentArgs = await importPackageFile("dist/pi-extensions/ask-agent-args.js");
const piInvocation = await importPackageFile("dist/pi-extensions/pi-invocation.js");
const fastVerifier = await importPackageFile("dist/verify-codex-fast.js");
const fastEvidence = await fastVerifier.verifyCodexFast();
assert.equal(fastEvidence.piVersion, "1.10.0");
assert.ok(fastEvidence.requestChecks >= 21);
assert.ok(fastEvidence.commandsChecked >= 21);
const installedChildInvocation = piInvocation.resolvePiInvocation(["--mode", "json"]);
assert.equal(installedChildInvocation.command, process.execPath);
assert.match(
  installedChildInvocation.args[0],
  /node_modules[\/\\]@earendil-works[\/\\]pi-coding-agent[\/\\]dist[\/\\]bundle[\/\\]cli\.js$/,
);
assert.deepEqual(installedChildInvocation.args.slice(1), ["--mode", "json"]);
assert.match(readFileSync(join(artifactDir, "subagent", "index.js"), "utf8"), /resolvePiInvocation\(args\)/);
assert.match(readFileSync(join(artifactDir, "ask-agent", "index.js"), "utf8"), /resolveInvocation:\s*resolvePiInvocation/);
const askAgentSmokeRoot = join(projectDir, "ask-agent-smoke");
const askAgentCallerWorkspace = join(askAgentSmokeRoot, "agent-b-workspace");
const askAgentTargetWorkspace = join(askAgentSmokeRoot, "agent-c-workspace");
const askAgentTargetTmp = join(askAgentTargetWorkspace, ".tmp");
mkdirSync(askAgentCallerWorkspace, { recursive: true });
mkdirSync(askAgentTargetTmp, { recursive: true });
const askAgentContextPath = join(askAgentTargetTmp, "context.md");
writeFileSync(askAgentContextPath, "# Neutral target context\n", "utf8");

const askAgentChildEnv = piRpc.buildPiAskAgentChildSpawnEnv(askAgentTargetWorkspace);
assert.equal(askAgentChildEnv[agentWorkspaceEnv], askAgentTargetWorkspace);
assert.equal(askAgentChildEnv[piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV], undefined);
const askAgentChildExtensionArgs = piRpc.resolvePiAskAgentChildExtensionArgs({
  env: {},
  extensionsDir: artifactDir,
});
const askAgentSmokeChild = new FakeChild();
const askAgentSpawnCalls = [];
const askAgentExecutionLogs = [];
let askAgentNow = 1000;
const askAgentSmoke = askAgentArgs.executeAskAgent(
  { agent: "agent-c", question: "neutral package smoke question", context: "neutral package smoke context" },
  {
    config: {
      agents: {
        "agent-b": {
          id: "agent-b",
          workspaceCwd: askAgentCallerWorkspace,
          model: "gpt-5.5",
          askAgent: { enabled: true, canAsk: ["agent-c"] },
        },
        "agent-c": {
          id: "agent-c",
          workspaceCwd: askAgentTargetWorkspace,
          model: "gpt-5.5-mini",
          askAgent: { enabled: true },
        },
      },
    },
    env: { [piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV]: "agent-b" },
    assembleContext(target) {
      assert.equal(target.id, "agent-c");
      return { appendSystemPromptPath: askAgentContextPath };
    },
    runTarget(request) {
      return askAgentArgs.runAskAgentTargetChild(request, {
        spawn(command, args, options) {
          askAgentSpawnCalls.push({ command, args, options });
          return askAgentSmokeChild;
        },
        command: "pi",
        extensionArgs: askAgentChildExtensionArgs,
        env: askAgentChildEnv,
        timeoutMs: 1000,
        abortGraceMs: 10,
      });
    },
    log(event) {
      askAgentExecutionLogs.push(askAgentArgs.formatAskAgentExecutionLog(event));
    },
    now() {
      askAgentNow += 10;
      return askAgentNow;
    },
  },
);
assert.equal(askAgentSpawnCalls.length, 1);
assert.equal(askAgentSpawnCalls[0].command, "pi");
assert.equal(askAgentSpawnCalls[0].options.cwd, askAgentTargetWorkspace);
assert.equal(askAgentSpawnCalls[0].options.shell, false);
assert.equal(askAgentSpawnCalls[0].options.env, askAgentChildEnv);
assert.equal(askAgentSpawnCalls[0].args[askAgentSpawnCalls[0].args.indexOf("--model") + 1], "openai-codex/gpt-5.5-mini");
assert.equal(askAgentSpawnCalls[0].args[askAgentSpawnCalls[0].args.indexOf("--append-system-prompt") + 1], askAgentContextPath);
const askAgentLoadedExtensions = extensionPathsFromSpawnArgs(askAgentSpawnCalls[0].args);
assert.deepEqual(
  askAgentLoadedExtensions.map((path) => relative(artifactDir, path)),
  ["codex-transport-overflow.js", "codex-fast.js", "web-tools.js", "knowledge-tools.js"],
);
assertCanonicalWebWrapper("ask-agent child", askAgentLoadedExtensions);
assert.equal(
  askAgentLoadedExtensions.some(
    (path) => path.endsWith("/compaction-continuation.js"),
  ),
  false,
);
assert.ok(!askAgentLoadedExtensions.some((path) => path.includes("subagent")));
assert.ok(!askAgentLoadedExtensions.some((path) => path.includes("ask-agent")));
askAgentSmokeChild.stdout.emitData(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Package smoke answer." }],
    stopReason: "end",
  },
}) + "\n");
askAgentSmokeChild.emitClose(0);
const askAgentSmokeResult = await askAgentSmoke;
assert.equal(askAgentSmokeResult.ok, true, JSON.stringify(askAgentSmokeResult));
assert.deepEqual(askAgentSmokeResult.result, {
  answer: "Package smoke answer.",
  truncated: false,
  needsClarification: false,
});
assert.deepEqual(askAgentExecutionLogs, [
  "[ask-agent] caller=agent-b target=agent-c durationMs=10 outcome=success truncated=false needsClarification=false",
]);
assert.doesNotMatch(JSON.stringify(askAgentExecutionLogs), /neutral package smoke question|neutral package smoke context|Package smoke answer/);

writeFileSync(join(askAgentTargetWorkspace, "CLAUDE.md"), "# Neutral target context\n", "utf8");
writeFileSync(
  join(askAgentSmokeRoot, "config.yaml"),
  [
    "agents:",
    "  agent-b:",
    "    workspaceCwd: ./agent-b-workspace",
    "    model: gpt-5.5",
    "    askAgent:",
    "      enabled: true",
    "      canAsk:",
    "        - agent-c",
    "  agent-c:",
    "    workspaceCwd: ./agent-c-workspace",
    "    model: gpt-5.5-mini",
    "    askAgent:",
    "      enabled: true",
    "telegramTokenEnv: TEST_UNSET_PACKAGE_ASK_AGENT_TOKEN",
    "bindings:",
    "  - chatId: 111",
    "    agentId: agent-b",
    "    kind: dm",
    "",
  ].join("\n"),
  "utf8",
);
const askAgentWrapperArgvPath = join(askAgentSmokeRoot, "wrapper-argv.bin");
const askAgentWrapperCwdPath = join(askAgentSmokeRoot, "wrapper-cwd.txt");
const askAgentWrapperCallerEnvPath = join(askAgentSmokeRoot, "wrapper-caller-env.txt");
const cronChildEnvPath = join(askAgentSmokeRoot, "cron-child-env.json");
const globalPiMarkerPath = join(askAgentSmokeRoot, "global-pi-ran.txt");
const askAgentWrapperJsonl = JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "Wrapper " },
      { type: "text", text: "answer." },
    ],
    stopReason: "end",
  },
});
writeFileSync(
  join(fakeBinDir, "pi"),
  [
    "#!/bin/sh",
    "printf '%s\\n' 'global pi ran' > " + JSON.stringify(globalPiMarkerPath),
    "exit 97",
    "",
  ].join("\n"),
  "utf8",
);
chmodSync(join(fakeBinDir, "pi"), 0o755);
const installedPiCliPath = installedChildInvocation.args[0];
writeFileSync(
  installedPiCliPath,
  [
    'import { writeFileSync } from "node:fs";',
    "writeFileSync(" + JSON.stringify(askAgentWrapperCwdPath) + ", process.cwd() + '\\n');",
    "writeFileSync(" + JSON.stringify(askAgentWrapperArgvPath) + ", process.argv.slice(2).join('\\0') + '\\0');",
    "writeFileSync(" + JSON.stringify(askAgentWrapperCallerEnvPath) + ", (process.env.MINIME_BOT_PI_SESSION_AGENT_ID ?? '__unset__') + '\\n');",
    "writeFileSync(" + JSON.stringify(cronChildEnvPath) + ", JSON.stringify({ marker: process.env.MINIME_CRON_FAST_OFF, real: process.env.MINIME_CRON_REAL_CODEX, shimDir: process.env.MINIME_CRON_CODEX_SHIM_DIR, path: process.env.PATH, thread: process.env.MINIME_BOT_PI_SESSION_THREAD_KEY }));",
    "console.log(" + JSON.stringify(askAgentWrapperJsonl) + ");",
    "",
  ].join("\n"),
  "utf8",
);

const oldAskAgentWorkspace = process.env[controlWorkspaceEnv];
const oldAskAgentCaller = process.env[piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV];
const askAgentCronKeys = ["MINIME_CRON_FAST_OFF", "MINIME_CRON_REAL_CODEX", "MINIME_CRON_CODEX_SHIM_DIR"];
const oldAskAgentCronEnv = new Map(askAgentCronKeys.map(key => [key, process.env[key]]));
try {
  // The first wrapper call exercises a non-cron parent regardless of the launcher.
  for (const key of askAgentCronKeys) delete process.env[key];
  process.env[controlWorkspaceEnv] = askAgentSmokeRoot;
  process.env[piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV] = "agent-b";
  const askAgentTool = registeredToolDefs.find((tool) => tool.name === "ask_agent");
  assert.ok(askAgentTool, "ask_agent should be registered");
  const askAgentWrapperResult = await askAgentTool.execute("ask-wrapper-call", {
    agent: "agent-c",
    question: "neutral wrapper smoke question",
    context: "neutral wrapper smoke context",
  });
  assert.equal(askAgentWrapperResult.details.ok, true, JSON.stringify(askAgentWrapperResult));
  assert.deepEqual(JSON.parse(askAgentWrapperResult.content[0].text), {
    answer: "Wrapper answer.",
    truncated: false,
    needsClarification: false,
  });
  assert.deepEqual(askAgentWrapperResult.details.result, {
    answer: "Wrapper answer.",
    truncated: false,
    needsClarification: false,
  });
  assert.equal(existsSync(globalPiMarkerPath), false);
  assert.equal(readFileSync(askAgentWrapperCwdPath, "utf8").trim(), askAgentTargetWorkspace);
  assert.equal(readFileSync(askAgentWrapperCallerEnvPath, "utf8").trim(), "agent-c");
  const askAgentWrapperArgv = readFileSync(askAgentWrapperArgvPath, "utf8").split("\0").filter(Boolean);
  const askAgentWrapperExtensions = extensionPathsFromSpawnArgs(askAgentWrapperArgv);
  assert.deepEqual(
    askAgentWrapperExtensions.map((path) => relative(artifactDir, path)),
    ["codex-transport-overflow.js", "codex-fast.js", "web-tools.js", "knowledge-tools.js"],
  );
  assertCanonicalWebWrapper("ask-agent wrapper child", askAgentWrapperExtensions);
  assert.equal(
    askAgentWrapperExtensions.some(
      (path) => path.endsWith("/compaction-continuation.js"),
    ),
    false,
  );
  assert.ok(!askAgentWrapperExtensions.some((path) => path.includes("subagent")));
  assert.ok(!askAgentWrapperExtensions.some((path) => path.includes("ask-agent")));
  assert.doesNotMatch(JSON.stringify(askAgentWrapperResult), /neutral wrapper smoke question|neutral wrapper smoke context/);
  assert.equal(JSON.parse(readFileSync(cronChildEnvPath, "utf8")).marker, undefined);

  const cronEnvMod = await importPackageFile("dist/cron-fast-env.js");
  const fakeCodex = join(fakeBinDir, "codex");
  writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n");
  chmodSync(fakeCodex, 0o755);
  const cronKeys = ["PATH", "MINIME_CRON_FAST_OFF", "MINIME_CRON_REAL_CODEX", "MINIME_CRON_CODEX_SHIM_DIR"];
  const beforeCron = new Map(cronKeys.map(key => [key, process.env[key]]));
  const cronEnv = cronEnvMod.buildCronFastEnv({ PATH: process.env.PATH });
  try {
    for (const key of cronKeys) process.env[key] = cronEnv[key];
    const cronAsk = await askAgentTool.execute("cron-ask-wrapper-call", { agent: "agent-c", question: "cron fixture" });
    assert.equal(cronAsk.details.ok, true, JSON.stringify(cronAsk));
    const askCronEnv = JSON.parse(readFileSync(cronChildEnvPath, "utf8"));
    assert.equal(askCronEnv.marker, "1");
    assert.equal(askCronEnv.real, fakeCodex);
    assert.equal(askCronEnv.path.split(":")[0], cronEnv.MINIME_CRON_CODEX_SHIM_DIR);
    assert.equal(readFileSync(askAgentWrapperCallerEnvPath, "utf8").trim(), "agent-c");
    const subagentTool = registeredToolDefs.find(tool => tool.name === "subagent");
    assert.ok(subagentTool);
    for (const marked of [true, false]) {
      if (!marked) delete process.env.MINIME_CRON_FAST_OFF;
      const subResult = await subagentTool.execute("cron-subagent-wrapper-call", {
        agent: "worker", task: "cron fixture", agentScope: "user",
      }, undefined, undefined, { cwd: agentWorkspace, hasUI: false });
      assert.equal(subResult.isError, undefined, JSON.stringify(subResult));
      const argv = readFileSync(askAgentWrapperArgvPath, "utf8").split("\0").filter(Boolean);
      const wrappers = extensionPathsFromSpawnArgs(argv).map(path => relative(artifactDir, path));
      assert.deepEqual(wrappers, ["codex-transport-overflow.js", "web-tools.js", "knowledge-tools.js", ...(marked ? ["codex-fast.js"] : [])]);
      const childEnv = JSON.parse(readFileSync(cronChildEnvPath, "utf8"));
      assert.equal(childEnv.marker, marked ? "1" : undefined);
      assert.equal(childEnv.real, marked ? fakeCodex : undefined);
      assert.equal(childEnv.thread, undefined);
      assert.equal(childEnv.path.split(":").includes(cronEnv.MINIME_CRON_CODEX_SHIM_DIR), marked);
      assert.equal(readFileSync(askAgentWrapperCallerEnvPath, "utf8").trim(), "__unset__");
    }
  } finally {
    for (const [key, value] of beforeCron) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
} finally {
  if (oldAskAgentWorkspace === undefined) {
    delete process.env[controlWorkspaceEnv];
  } else {
    process.env[controlWorkspaceEnv] = oldAskAgentWorkspace;
  }
  if (oldAskAgentCaller === undefined) {
    delete process.env[piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV];
  } else {
    process.env[piRpc.MINIME_BOT_PI_SESSION_AGENT_ID_ENV] = oldAskAgentCaller;
  }
  for (const [key, value] of oldAskAgentCronEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
assert.deepEqual(new Map(askAgentCronKeys.map(key => [key, process.env[key]])), oldAskAgentCronEnv);

try {
  const searchTool = registeredToolDefs.find((tool) => tool.name === "web_search");
  assert.ok(searchTool, "web_search should be registered");
  const installedOAuthToken = installedCodexToken("installed-account-id", "refreshed");
  const codexContext = installedCodexContext(installedOAuthToken);
  const oldOpenAiApiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "must-not-be-used";
  const searchResult = await searchTool.execute(
    "call-1",
    { query: "installed wrapper" },
    undefined,
    undefined,
    codexContext,
  );
  if (oldOpenAiApiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = oldOpenAiApiKey;
  }
  assert.equal(searchResult.details.ok, true);
  assert.equal(searchResult.content[0].text, "Installed answer.");
  assert.equal(searchResult.details.provider, "openai-codex");
  assert.equal(searchResult.details.model, "gpt-installed");
  assert.equal(searchResult.details.responseId, "resp_installed");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://chatgpt.com/backend-api/codex/responses");
  assert.equal(fetchCalls[0].init.method, "POST");
  assert.equal(fetchCalls[0].init.headers.Authorization, "Bearer " + installedOAuthToken);
  assert.equal(fetchCalls[0].init.headers["ChatGPT-Account-Id"], "installed-account-id");
  const searchBody = JSON.parse(fetchCalls[0].init.body);
  assert.equal(searchBody.model, "gpt-installed");
  assert.deepEqual(searchBody.tools, [{
    type: "web_search",
    external_web_access: true,
    search_context_size: "medium",
  }]);
  assert.equal(JSON.stringify(fetchCalls[0]).includes("must-not-be-used"), false);

  const staleOAuthToken = installedCodexToken("installed-account-id", "stale");
  const rejectedAuthCases = [
    {
      label: "stale OAuth",
      context: installedCodexContext(installedOAuthToken, staleOAuthToken),
      secret: staleOAuthToken,
    },
    {
      label: "API-key override",
      context: installedCodexContext(installedOAuthToken, "installed-private-api-key"),
      secret: "installed-private-api-key",
    },
    {
      label: "malformed OAuth",
      context: installedCodexContext("malformed-installed-token"),
      secret: "malformed-installed-token",
    },
  ];
  for (const rejected of rejectedAuthCases) {
    const beforeFetches = fetchCalls.length;
    const rejectedResult = await searchTool.execute(
      "rejected-" + rejected.label,
      { query: "installed wrapper" },
      undefined,
      undefined,
      rejected.context,
    );
    assert.equal(rejectedResult.details.ok, false, rejected.label);
    assert.equal(rejectedResult.details.failure.classification, "auth", rejected.label);
    assert.equal(fetchCalls.length, beforeFetches, rejected.label);
    assert.equal(JSON.stringify(rejectedResult).includes(rejected.secret), false, rejected.label);
  }

} finally {
  globalThis.fetch = oldFetch;
}

const knowledgeSearchTool = registeredToolDefs.find((tool) => tool.name === "knowledge_search");
assert.ok(knowledgeSearchTool, "knowledge_search should be registered");
const knowledgeSearchResult = await knowledgeSearchTool.execute("knowledge-call-1", { query: "synthetic" });
assert.equal(knowledgeSearchResult.details.ok, true);
assert.match(knowledgeSearchResult.content[0].text, /wiki\/pages\/project\/runtime\.md/);

const knowledgeGetTool = registeredToolDefs.find((tool) => tool.name === "knowledge_get");
assert.ok(knowledgeGetTool, "knowledge_get should be registered");
const knowledgeGetResult = await knowledgeGetTool.execute("knowledge-call-2", {
  path: "wiki/pages/project/runtime.md",
  from: 7,
  lines: 1,
});
assert.equal(knowledgeGetResult.details.ok, true);
assert.match(knowledgeGetResult.content[0].text, /# Runtime/);

const knowledgeUpdateTool = registeredToolDefs.find((tool) => tool.name === "knowledge_update");
assert.ok(knowledgeUpdateTool, "knowledge_update should be registered");
assert.equal(knowledgeUpdateTool.parameters.type, "object");
assert.deepEqual(knowledgeUpdateTool.parameters.required, ["op"]);
assert.deepEqual(knowledgeUpdateTool.parameters.properties.op.enum, [
  "create",
  "update",
  "upsert",
  "archive",
  "restore",
]);
const [knowledgeWriteSchema, knowledgeMoveSchema] = knowledgeUpdateTool.parameters.anyOf;
assert.deepEqual(knowledgeWriteSchema.required, ["op", "type", "frontmatter", "body"]);
assert.deepEqual(knowledgeMoveSchema.required, ["op", "path"]);
assert.deepEqual(knowledgeMoveSchema.properties.op.enum, ["archive", "restore"]);
assert.equal("body" in knowledgeMoveSchema.properties, false);
const knowledgeUpdateResult = await knowledgeUpdateTool.execute("knowledge-call-3", {
  op: "upsert",
  type: "project",
  slug: "wrapper-update",
  frontmatter: {
    name: "Wrapper Update",
    description: "Installed wrapper update",
    type: "project",
  },
  body: "# Wrapper Update\\n\\nInstalled wrapper update is searchable.\\n",
});
assert.equal(knowledgeUpdateResult.details.ok, true);
assert.match(knowledgeUpdateResult.content[0].text, /wiki\/pages\/project\/wrapper-update\.md/);
const wrapperRelPath = "wiki/pages/project/wrapper-update.md";
const wrapperArchivePath = "artifacts/knowledge-archive/" + wrapperRelPath;
const wrapperArchiveResult = await knowledgeUpdateTool.execute("knowledge-call-4", {
  op: "archive",
  path: wrapperRelPath,
});
assert.equal(wrapperArchiveResult.details.ok, true);
assert.match(wrapperArchiveResult.content[0].text, /"action": "archived"/);
assert.equal(existsSync(join(agentWorkspace, wrapperRelPath)), false);
assert.equal(existsSync(join(agentWorkspace, wrapperArchivePath)), true);
const wrapperRestoreResult = await knowledgeUpdateTool.execute("knowledge-call-5", {
  op: "restore",
  path: wrapperRelPath,
});
assert.equal(wrapperRestoreResult.details.ok, true);
assert.match(wrapperRestoreResult.content[0].text, /"action": "restored"/);
assert.equal(existsSync(join(agentWorkspace, wrapperRelPath)), true);
assert.equal(existsSync(join(agentWorkspace, wrapperArchivePath)), false);

assert.equal(toolCallHandlers.length, 1);
const blockDecision = await toolCallHandlers[0]({
  toolName: "bash",
  input: { command: "printf bad > wiki/index.md" },
});
assert.equal(blockDecision.block, true);
assert.match(blockDecision.reason, /knowledge_update/);

const agentsMod = await importFile(join(artifactDir, "subagent", "agents.js"));
const discovery = agentsMod.discoverAgents(workspace, "project");
const bundledAgentNames = discovery.agents
  .filter((agent) => agent.source === "bundled")
  .map((agent) => agent.name)
  .sort();
assert.deepEqual(bundledAgentNames, expectedBundledAgentFiles.map((file) => file.slice(0, -".md".length)).sort());
const bundledWorker = discovery.agents.find((agent) => agent.name === "worker" && agent.source === "bundled");
assert.ok(bundledWorker, "expected bundled worker agent from installed artifact");
assert.ok(bundledWorker.filePath.startsWith(join(artifactDir, "subagent", "agents")));
assert.equal(bundledWorker.filePath.startsWith(join(sourceBotRoot, "extensions", "pi")), false);

assert.equal(resourceHandlers.length, 1);
const resources = resourceHandlers[0]();
assert.deepEqual(resources.promptPaths, [join(artifactDir, "subagent", "prompts")]);
assert.deepEqual(
  readdirSync(join(artifactDir, "subagent", "agents")).filter((file) => file.endsWith(".md")).sort(),
  expectedBundledAgentFiles,
);
assert.deepEqual(
  readdirSync(resources.promptPaths[0]).filter((file) => file.endsWith(".md")).sort(),
  expectedBundledPromptFiles,
);
for (const file of expectedBundledAgentFiles) {
  assert.ok(existsSync(join(artifactDir, "subagent", "agents", file)), file);
}
for (const file of expectedBundledPromptFiles) {
  assert.ok(existsSync(join(resources.promptPaths[0], file)), file);
}
`;
