import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CLAUDE_MIN_VERSION,
  NODE_MIN_VERSION,
  compareSemver,
  evaluateFleet,
  isVersionAtLeast,
  parseSemver,
} from "./check-fleet.mjs";
import { SEC_DEFAULT_PLUGIN, lintConfig, lintDist, lintPrecedence } from "./lint.mjs";
import { deepMerge, renderAll } from "./render.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeValidConfig(overrides = {}) {
  return deepMerge(
    {
      model: "sonnet",
      effortLevel: "medium",
      availableModels: ["haiku", "sonnet", "opus"],
      entitlements: {
        fable: {
          enabled: false,
          allowAutoRoute: false,
          requireExplicitEntitlement: true,
          policyNote: "Fable is gated via explicit entitlements.",
        },
        roleEffortCaps: {
          default: "medium",
          engineer: "high",
        },
      },
      prependPlugins: [SEC_DEFAULT_PLUGIN, "model-router@model-router-prod"],
      extraKnownMarketplaces: {
        "model-router-prod": {
          source: {
            source: "github",
            repo: "org/model-router",
            ref: "v0.1.0",
          },
          autoUpdate: false,
        },
      },
      enabledPlugins: {
        "model-router@model-router-prod": true,
      },
      pluginConfigs: {
        [SEC_DEFAULT_PLUGIN]: {
          options: {
            allowManagedModsOnly: true,
          },
        },
        "model-router@model-router-prod": {
          options: {
            mode: "live",
            allowCrossModelThinkingSwitch: false,
            telemetry: "otel",
          },
        },
      },
    },
    overrides
  );
}

describe("render.mjs", () => {
  it("deepMerge merges nested objects, replaces arrays, and does not mutate inputs", () => {
    const base = {
      model: "sonnet",
      prependPlugins: [SEC_DEFAULT_PLUGIN],
      pluginConfigs: {
        [SEC_DEFAULT_PLUGIN]: { options: { allowManagedModsOnly: true } },
      },
    };
    const overlay = {
      prependPlugins: [SEC_DEFAULT_PLUGIN, "model-router@model-router-pilot"],
      pluginConfigs: {
        "model-router@model-router-pilot": { options: { mode: "shadow" } },
      },
    };

    const merged = deepMerge(base, overlay);

    assert.equal(merged.model, "sonnet");
    assert.deepEqual(merged.prependPlugins, [SEC_DEFAULT_PLUGIN, "model-router@model-router-pilot"]);
    assert.equal(merged.pluginConfigs[SEC_DEFAULT_PLUGIN].options.allowManagedModsOnly, true);
    assert.equal(merged.pluginConfigs["model-router@model-router-pilot"].options.mode, "shadow");
    // Ensure base was not mutated
    assert.deepEqual(base.prependPlugins, [SEC_DEFAULT_PLUGIN]);
    assert.equal("model-router@model-router-pilot" in base.pluginConfigs, false);
  });

  it("renders complete, self-contained non-merging configs for all 4 rollout phases", () => {
    const tmpDist = makeTempDir("cc-router-render-");
    try {
      const result = renderAll({ distDir: tmpDist });
      assert.equal(result.ok, true);
      assert.deepEqual(result.groups, [
        "everyone-else",
        "pilot-live",
        "pilot-shadow",
        "prod-rollout",
      ]);

      const readGroup = (name) =>
        JSON.parse(fs.readFileSync(path.join(tmpDist, `${name}.json`), "utf8"));

      // Phase 2: everyone-else
      const everyone = readGroup("everyone-else");
      assert.equal(everyone.model, "sonnet");
      assert.equal(everyone.env?.ENABLE_TOOL_SEARCH, "auto:5");
      assert.deepEqual(everyone.prependPlugins, [SEC_DEFAULT_PLUGIN]);
      assert.equal(everyone.pluginConfigs[SEC_DEFAULT_PLUGIN].options.allowManagedModsOnly, true);
      assert.deepEqual(everyone.enabledPlugins, {});
      assert.equal(everyone.entitlements.fable.enabled, false);
      assert.equal(everyone.entitlements.fable.allowAutoRoute, false);

      // Phase 3: pilot-shadow
      const shadow = readGroup("pilot-shadow");
      assert.equal(shadow.model, "sonnet");
      assert.equal(shadow.extraKnownMarketplaces["model-router-pilot"].source.ref, "pilot-v1");
      assert.equal(shadow.enabledPlugins["model-router@model-router-pilot"], true);
      assert.deepEqual(shadow.prependPlugins, [SEC_DEFAULT_PLUGIN, "model-router@model-router-pilot"]);
      assert.equal(shadow.pluginConfigs[SEC_DEFAULT_PLUGIN].options.allowManagedModsOnly, true);
      assert.deepEqual(shadow.pluginConfigs["model-router@model-router-pilot"].options, {
        mode: "shadow",
        strategy: "balanced",
        allowCrossModelThinkingSwitch: false,
        telemetry: "otel",
      });

      // Phase 4: pilot-live
      const live = readGroup("pilot-live");
      assert.equal(live.extraKnownMarketplaces["model-router-pilot"].source.ref, "pilot-v1");
      assert.equal(live.pluginConfigs["model-router@model-router-pilot"].options.mode, "live");
      assert.equal(live.pluginConfigs["model-router@model-router-pilot"].options.strategy, "balanced");
      assert.equal(live.pluginConfigs[SEC_DEFAULT_PLUGIN].options.allowManagedModsOnly, true);

      // Phase 5: prod-rollout
      const prod = readGroup("prod-rollout");
      assert.equal(prod.extraKnownMarketplaces["model-router-prod"].source.ref, "v0.2.2");
      assert.equal(prod.env?.ENABLE_TOOL_SEARCH, "auto:5");
      assert.equal(prod.extraKnownMarketplaces["model-router-prod"].autoUpdate, false);
      assert.equal(prod.enabledPlugins["model-router@model-router-prod"], true);
      assert.deepEqual(prod.prependPlugins, [SEC_DEFAULT_PLUGIN, "model-router@model-router-prod"]);
      assert.equal(prod.pluginConfigs["model-router@model-router-prod"].options.mode, "live");
      assert.equal(prod.pluginConfigs["model-router@model-router-prod"].options.strategy, "balanced");
      assert.equal(prod.pluginConfigs[SEC_DEFAULT_PLUGIN].options.allowManagedModsOnly, true);

      // --check passes when up to date
      const checkPass = renderAll({ distDir: tmpDist, check: true });
      assert.equal(checkPass.ok, true);
      assert.equal(checkPass.checked, 4);

      // --check detects tampered file
      const prodPath = path.join(tmpDist, "prod-rollout.json");
      fs.writeFileSync(prodPath, '{"tampered":true}\n', "utf8");
      const checkMismatch = renderAll({ distDir: tmpDist, check: true });
      assert.equal(checkMismatch.ok, false);
      assert.deepEqual(checkMismatch.mismatches, ["prod-rollout.json"]);

      // --check detects stale extra file
      fs.writeFileSync(path.join(tmpDist, "stale-group.json"), "{}\n", "utf8");
      const checkExtra = renderAll({ distDir: tmpDist, check: true });
      assert.equal(checkExtra.ok, false);
      assert.deepEqual(checkExtra.extra, ["stale-group.json"]);
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});

describe("lint.mjs security & governance rules", () => {
  it("passes all rendered dist/*.json configs with 0 errors", () => {
    const tmpDist = makeTempDir("cc-router-lint-ok-");
    try {
      renderAll({ distDir: tmpDist });
      const report = lintDist({ distDir: tmpDist });
      assert.equal(report.ok, true, `Unexpected lint errors: ${report.errors.join("\n")}`);
      assert.equal(report.filesChecked, 4);
      assert.equal(report.errors.length, 0);
      assert.ok(report.warnings.some((w) => w.includes("[Rule 6]")));
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  it("Rule 1: catches inverted, missing, empty, or duplicate prependPlugins", () => {
    const inverted = makeValidConfig({
      prependPlugins: ["model-router@model-router-prod", SEC_DEFAULT_PLUGIN],
    });
    const resInverted = lintConfig(inverted, "prod-rollout");
    assert.ok(resInverted.errors.some((e) => e.includes("[Rule 1]")));

    const missing = makeValidConfig();
    delete missing.prependPlugins;
    const resMissing = lintConfig(missing, "prod-rollout");
    assert.ok(resMissing.errors.some((e) => e.includes("[Rule 1]")));

    const empty = makeValidConfig({ prependPlugins: [] });
    const resEmpty = lintConfig(empty, "prod-rollout");
    assert.ok(resEmpty.errors.some((e) => e.includes("[Rule 1]")));

    const dup = makeValidConfig({
      prependPlugins: [SEC_DEFAULT_PLUGIN, "model-router@model-router-prod", "model-router@model-router-prod"],
    });
    const resDup = lintConfig(dup, "prod-rollout");
    assert.ok(resDup.errors.some((e) => e.includes("Duplicate")));
  });

  it("Rule 2: catches missing or false allowManagedModsOnly guard", () => {
    const disabledGuard = makeValidConfig({
      pluginConfigs: {
        [SEC_DEFAULT_PLUGIN]: { options: { allowManagedModsOnly: false } },
      },
    });
    const resFalse = lintConfig(disabledGuard, "prod-rollout");
    assert.ok(resFalse.errors.some((e) => e.includes("[Rule 2]")));

    const missingGuard = makeValidConfig();
    delete missingGuard.pluginConfigs[SEC_DEFAULT_PLUGIN];
    const resMissing = lintConfig(missingGuard, "prod-rollout");
    assert.ok(resMissing.errors.some((e) => e.includes("[Rule 2]")));
  });

  it("Rule 3: catches invalid or missing router mode and accepts off/shadow/live", () => {
    const invalidMode = makeValidConfig({
      pluginConfigs: {
        "model-router@model-router-prod": { options: { mode: "turbo" } },
      },
    });
    const resInvalid = lintConfig(invalidMode, "prod-rollout");
    assert.ok(resInvalid.errors.some((e) => e.includes("[Rule 3]")));

    const missingMode = makeValidConfig();
    delete missingMode.pluginConfigs["model-router@model-router-prod"].options.mode;
    const resMissing = lintConfig(missingMode, "prod-rollout");
    assert.ok(resMissing.errors.some((e) => e.includes("[Rule 3]")));

    for (const validMode of ["off", "shadow", "live"]) {
      const cfg = makeValidConfig({
        pluginConfigs: {
          "model-router@model-router-prod": { options: { mode: validMode } },
        },
      });
      const res = lintConfig(cfg, "prod-rollout");
      assert.equal(res.errors.length, 0, `Expected mode=${validMode} to pass, got: ${res.errors}`);
    }

    const invalidStrategy = makeValidConfig({
      pluginConfigs: {
        "model-router@model-router-prod": { options: { strategy: "yolo" } },
      },
    });
    assert.ok(lintConfig(invalidStrategy, "prod-rollout").errors.some((e) => e.includes("[Rule 3]")));

    for (const validStrategy of ["subagents-only", "balanced", "aggressive", "cost-aware"]) {
      const cfg = makeValidConfig({
        pluginConfigs: {
          "model-router@model-router-prod": { options: { strategy: validStrategy } },
        },
      });
      const res = lintConfig(cfg, "prod-rollout");
      assert.equal(res.errors.length, 0, `Expected strategy=${validStrategy} to pass, got: ${res.errors}`);
    }
  });

  it("Rule 4: catches unpinned main/master/non-semver refs and autoUpdate=true in prod-* configs", () => {
    for (const badRef of ["main", "master", "pilot-v1", ""]) {
      const cfg = makeValidConfig({
        extraKnownMarketplaces: {
          "model-router-prod": {
            source: { source: "github", repo: "org/model-router", ref: badRef },
            autoUpdate: false,
          },
        },
      });
      const res = lintConfig(cfg, "prod-rollout");
      assert.ok(
        res.errors.some((e) => e.includes("[Rule 4]")),
        `Expected Rule 4 failure for prod ref=${JSON.stringify(badRef)}`
      );
    }

    const autoUpdateCfg = makeValidConfig({
      extraKnownMarketplaces: {
        "model-router-prod": {
          source: { source: "github", repo: "org/model-router", ref: "v0.1.0" },
          autoUpdate: true,
        },
      },
    });
    const resAuto = lintConfig(autoUpdateCfg, "prod-rollout");
    assert.ok(resAuto.errors.some((e) => e.includes("[Rule 4]") && e.includes("autoUpdate")));

    // Non-prod pilot config may use pilot-v1
    const pilotCfg = makeValidConfig({
      prependPlugins: [SEC_DEFAULT_PLUGIN, "model-router@model-router-pilot"],
      extraKnownMarketplaces: {
        "model-router-pilot": {
          source: { source: "github", repo: "org/model-router", ref: "pilot-v1" },
          autoUpdate: false,
        },
      },
      enabledPlugins: { "model-router@model-router-pilot": true },
      pluginConfigs: {
        [SEC_DEFAULT_PLUGIN]: { options: { allowManagedModsOnly: true } },
        "model-router@model-router-pilot": { options: { mode: "shadow" } },
      },
    });
    delete pilotCfg.enabledPlugins["model-router@model-router-prod"];
    delete pilotCfg.extraKnownMarketplaces["model-router-prod"];
    delete pilotCfg.pluginConfigs["model-router@model-router-prod"];
    assert.equal(lintConfig(pilotCfg, "pilot-shadow").errors.length, 0);
  });

  it("Rule 5: catches fable default model, availableModels, entitlements, and router auto-routing", () => {
    const fableDefault = makeValidConfig({ model: "fable" });
    assert.ok(lintConfig(fableDefault, "prod-rollout").errors.some((e) => e.includes("[Rule 5]")));

    const fableAvailable = makeValidConfig({ availableModels: ["sonnet", "fable"] });
    assert.ok(lintConfig(fableAvailable, "prod-rollout").errors.some((e) => e.includes("[Rule 5]")));

    const fableEntitled = makeValidConfig({
      entitlements: { fable: { enabled: true, allowAutoRoute: true } },
    });
    const resEnt = lintConfig(fableEntitled, "prod-rollout");
    assert.ok(resEnt.errors.filter((e) => e.includes("[Rule 5]")).length >= 2);

    const fableAutoRoute = makeValidConfig({
      pluginConfigs: {
        "model-router@model-router-prod": {
          options: {
            mode: "live",
            routes: { complex: "fable" },
          },
        },
      },
    });
    assert.ok(lintConfig(fableAutoRoute, "prod-rollout").errors.some((e) => e.includes("[Rule 5]")));

    const disabledToolSearch = makeValidConfig({
      env: { ENABLE_TOOL_SEARCH: "false" },
    });
    assert.ok(
      lintConfig(disabledToolSearch, "prod-rollout").errors.some((e) =>
        e.includes("ENABLE_TOOL_SEARCH")
      )
    );
  });

  it("Rule 6: checks group-precedence.json and warns on multi-group precedence risks", () => {
    const missingPrec = lintPrecedence(null, ["pilot-live", "everyone-else"]);
    assert.equal(missingPrec.errors.length, 0);
    assert.ok(missingPrec.warnings.some((w) => w.includes("not found")));

    const badOrder = lintPrecedence(
      { precedence: ["everyone-else", "pilot-live"] },
      ["pilot-live", "everyone-else"]
    );
    assert.equal(badOrder.errors.length, 0);
    assert.ok(badOrder.warnings.some((w) => w.includes("lowest-precedence")));

    const dupPrec = lintPrecedence(
      { precedence: ["pilot-live", "pilot-live", "everyone-else"] },
      ["pilot-live", "everyone-else"]
    );
    assert.ok(dupPrec.errors.some((e) => e.includes("Duplicate")));
  });

  it("warns on sample sources offline and rejects them before upload", () => {
    const tmpDist = makeTempDir("cc-router-deploy-");
    const runLint = (...args) => spawnSync(
      process.execPath,
      [path.join(__dirname, "lint.mjs"), "--dist", tmpDist, ...args],
      { encoding: "utf8" }
    );
    try {
      renderAll({ distDir: tmpDist });
      const offline = runLint();
      assert.equal(offline.status, 0);
      assert.match(offline.stderr, /still uses the sample "org\/model-router"/);

      const sample = runLint("--deploy-owner", "actual-company");
      assert.equal(sample.status, 1);
      assert.match(sample.stderr, /\[Deploy\]\[pilot-live\].*sample/);
      assert.match(sample.stderr, /\[Deploy\]\[pilot-shadow\].*sample/);
      assert.match(sample.stderr, /\[Deploy\]\[prod-rollout\].*sample/);

      for (const group of ["pilot-live", "pilot-shadow", "prod-rollout"]) {
        const file = path.join(tmpDist, `${group}.json`);
        const config = JSON.parse(fs.readFileSync(file, "utf8"));
        for (const { source } of Object.values(config.extraKnownMarketplaces)) {
          source.repo = "actual-company/team-router";
          if (group.startsWith("pilot-")) source.ref = "pilot-verified-ref";
        }
        fs.writeFileSync(file, JSON.stringify(config));
      }

      const deployed = runLint("--deploy-owner", "ACTUAL-company");
      assert.equal(deployed.status, 0, deployed.stderr);
      const wrongOwner = runLint("--deploy-owner", "another-company");
      assert.equal(wrongOwner.status, 1);
      assert.match(wrongOwner.stderr, /must use a GitHub repository owned by "another-company"/);

      const pilotPath = path.join(tmpDist, "pilot-live.json");
      const pilot = JSON.parse(fs.readFileSync(pilotPath, "utf8"));
      delete pilot.extraKnownMarketplaces["model-router-pilot"].source.ref;
      fs.writeFileSync(pilotPath, JSON.stringify(pilot));
      const missingRef = runLint("--deploy-owner", "actual-company");
      assert.equal(missingRef.status, 1);
      assert.match(missingRef.stderr, /\[Deploy\]\[pilot-live\].*must explicitly declare its GitHub ref/);
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  it("CLI exits 1 when any rendered config violates security rules", () => {
    const tmpDist = makeTempDir("cc-router-lint-cli-");
    try {
      const broken = makeValidConfig({
        prependPlugins: ["model-router@model-router-prod", SEC_DEFAULT_PLUGIN],
      });
      fs.writeFileSync(path.join(tmpDist, "prod-rollout.json"), JSON.stringify(broken, null, 2));

      const proc = spawnSync(
        process.execPath,
        [path.join(__dirname, "lint.mjs"), "--dist", tmpDist],
        { encoding: "utf8" }
      );
      assert.equal(proc.status, 1);
      assert.match(proc.stderr, /\[Rule 1\]/);
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});

describe("check-fleet.mjs", () => {
  it("parses semver from realistic CLI outputs and rejects non-semver text", () => {
    assert.deepEqual(parseSemver("2.1.333 (Claude Code)"), {
      major: 2,
      minor: 1,
      patch: 333,
      prerelease: null,
      raw: "2.1.333",
    });
    assert.deepEqual(parseSemver("v26.3.0"), {
      major: 26,
      minor: 3,
      patch: 0,
      prerelease: null,
      raw: "26.3.0",
    });
    assert.deepEqual(parseSemver("git version 2.54.0.windows.1"), {
      major: 2,
      minor: 54,
      patch: 0,
      prerelease: null,
      raw: "2.54.0",
    });
    assert.equal(parseSemver("2.1.324-rc.1").prerelease, "rc.1");
    assert.equal(parseSemver("no version here"), null);
  });

  it("compares semver accurately around the 2.1.324 Claude Code floor", () => {
    assert.equal(compareSemver("2.1.323", CLAUDE_MIN_VERSION), -1);
    assert.equal(compareSemver("2.1.324", CLAUDE_MIN_VERSION), 0);
    assert.equal(compareSemver("2.1.325", CLAUDE_MIN_VERSION), 1);
    assert.equal(compareSemver("2.1.324-rc.1", CLAUDE_MIN_VERSION), -1);
    assert.equal(compareSemver("2.2.0", CLAUDE_MIN_VERSION), 1);
    assert.equal(compareSemver("3.0.0", CLAUDE_MIN_VERSION), 1);
    assert.equal(compareSemver("1.99.999", CLAUDE_MIN_VERSION), -1);

    assert.equal(isVersionAtLeast("2.1.323", CLAUDE_MIN_VERSION), false);
    assert.equal(isVersionAtLeast("2.1.324", CLAUDE_MIN_VERSION), true);
    assert.equal(isVersionAtLeast("2.1.333", CLAUDE_MIN_VERSION), true);
  });

  it("uses the same Node.js floor as package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
    assert.equal(pkg.engines.node, `>=${NODE_MIN_VERSION}`);
    assert.equal(isVersionAtLeast("v21.7.3", NODE_MIN_VERSION), false);
    assert.equal(isVersionAtLeast("v22.17.1", NODE_MIN_VERSION), false);
    assert.equal(isVersionAtLeast("v22.18.0", NODE_MIN_VERSION), true);
    assert.equal(isVersionAtLeast("v26.0.0", NODE_MIN_VERSION), true);
  });

  it("evaluateFleet returns ready=true when all floors are met and ready=false otherwise", () => {
    const readyReport = evaluateFleet({
      execCommand: (cmd) => {
        if (cmd === "claude") return { ok: true, output: "2.1.324 (Claude Code)" };
        if (cmd === "node") return { ok: true, output: "v22.18.0" };
        if (cmd === "git") return { ok: true, output: "git version 2.47.1" };
        return { ok: false, output: "", error: "unknown" };
      },
    });
    assert.equal(readyReport.ready, true);
    assert.equal(readyReport.checks.claude.ok, true);
    assert.equal(readyReport.checks.node.ok, true);
    assert.equal(readyReport.checks.git.ok, true);

    const oldClaude = evaluateFleet({
      execCommand: (cmd) => {
        if (cmd === "claude") return { ok: true, output: "2.1.323 (Claude Code)" };
        if (cmd === "node") return { ok: true, output: "v22.18.0" };
        if (cmd === "git") return { ok: true, output: "git version 2.47.1" };
        return { ok: false, output: "", error: "unknown" };
      },
    });
    assert.equal(oldClaude.ready, false);
    assert.equal(oldClaude.checks.claude.ok, false);
    assert.match(oldClaude.checks.claude.reason, /2\.1\.324/);

    const oldNode = evaluateFleet({
      execCommand: (cmd) => {
        if (cmd === "claude") return { ok: true, output: "2.1.333 (Claude Code)" };
        if (cmd === "node") return { ok: true, output: "v22.17.1" };
        if (cmd === "git") return { ok: true, output: "git version 2.47.1" };
        return { ok: false, output: "", error: "unknown" };
      },
    });
    assert.equal(oldNode.ready, false);
    assert.equal(oldNode.checks.node.ok, false);

    const missingGit = evaluateFleet({
      execCommand: (cmd) => {
        if (cmd === "claude") return { ok: true, output: "2.1.333 (Claude Code)" };
        if (cmd === "node") return { ok: true, output: "v22.18.0" };
        return { ok: false, output: "", error: "git not found" };
      },
    });
    assert.equal(missingGit.ready, false);
    assert.equal(missingGit.checks.git.ok, false);
  });
});
