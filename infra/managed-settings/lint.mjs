#!/usr/bin/env node
/**
 * Strict CI security & governance linter for rendered Enterprise managed settings.
 *
 * Enforces:
 *   Rule 1: prependPlugins[0] MUST be "cc-plugin-sec-default@builtin".
 *   Rule 2: pluginConfigs["cc-plugin-sec-default@builtin"].options.allowManagedModsOnly MUST be true.
 *   Rule 3: Every enabled router@* (or legacy model-router@*) plugin MUST declare options.mode in ["off", "shadow", "live"].
 *   Rule 4: Production configs (prod-*) MUST pin marketplace refs to immutable semver tags (never main/master)
 *           and must not enable autoUpdate.
 *   Rule 5: No config may default to or auto-route to "fable".
 *   Rule 6: Validates optional group-precedence.json and emits multi-group precedence advisories.
 *
 * Pre-upload mode additionally requires an explicit GitHub owner for the managed
 * router marketplace. The default offline lint still accepts the checked-in templates.
 *
 * Usage:
 *   node infra/managed-settings/lint.mjs [--dist <dir>] [--precedence <file>] [--deploy-owner <org>]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SEC_DEFAULT_PLUGIN = "cc-plugin-sec-default@builtin";
export const VALID_ROUTER_MODES = new Set(["off", "shadow", "live"]);
export const VALID_ROUTER_STRATEGIES = new Set(["subagents-only", "balanced", "aggressive"]);
export const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const FORBIDDEN_PROD_REFS = new Set(["main", "master", "head", "latest"]);

const ROUTER_PLUGIN_RE = /^(?:router|model-router)@/;
const SAMPLE_MARKETPLACE_REPO = "org/model-router";
const SAMPLE_OWNERS = new Set(["org", "your-org", "example-org"]);
const GITHUB_OWNER_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const GITHUB_REPO_RE = /^[a-z0-9_.-]{1,100}$/i;
const FABLE_RE = /\bfable\b/i;
const PROSE_OR_DENY_KEYS = new Set([
  "policyNote",
  "description",
  "notes",
  "comment",
  "$comment",
  "blockedModels",
  "deniedModels",
  "excludedModels",
  "approvalGroup",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function findFableReferences(node, currentPath, hits) {
  if (typeof node === "string") {
    if (FABLE_RE.test(node)) {
      hits.push(`${currentPath} = ${JSON.stringify(node)}`);
    }
    return;
  }

  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      findFableReferences(item, `${currentPath}[${index}]`, hits);
    });
    return;
  }

  if (isPlainObject(node)) {
    for (const [key, val] of Object.entries(node)) {
      if (PROSE_OR_DENY_KEYS.has(key)) {
        continue;
      }
      const nextPath = `${currentPath}.${key}`;
      if (FABLE_RE.test(key) && val === true) {
        hits.push(`${nextPath} = true`);
        continue;
      }
      findFableReferences(val, nextPath, hits);
    }
  }
}

export function lintConfig(config, rawGroupName, { deployOwner } = {}) {
  const groupName = rawGroupName.replace(/\.json$/i, "");
  const errors = [];
  const warnings = [];

  if (!isPlainObject(config)) {
    errors.push(`[${groupName}] Root config must be a JSON object.`);
    return { groupName, errors, warnings };
  }

  const requireDeployOwner = deployOwner !== undefined;
  const validDeployOwner = requireDeployOwner && typeof deployOwner === "string" &&
    GITHUB_OWNER_RE.test(deployOwner) && !SAMPLE_OWNERS.has(deployOwner.toLowerCase());
  if (requireDeployOwner && !validDeployOwner) {
    errors.push(`[Deploy][${groupName}] --deploy-owner must name the actual GitHub organization that owns your marketplace.`);
  }

  // Rule 1: prependPlugins must exist and index 0 MUST be cc-plugin-sec-default@builtin
  if (!Array.isArray(config.prependPlugins) || config.prependPlugins.length === 0) {
    errors.push(
      `[Rule 1][${groupName}] prependPlugins must be a non-empty array with "${SEC_DEFAULT_PLUGIN}" at index 0.`
    );
  } else {
    if (config.prependPlugins[0] !== SEC_DEFAULT_PLUGIN) {
      errors.push(
        `[Rule 1][${groupName}] prependPlugins[0] must be "${SEC_DEFAULT_PLUGIN}" (found ${JSON.stringify(config.prependPlugins[0])}). Security guard must never run behind router.`
      );
    }
    const seen = new Set();
    for (const pluginId of config.prependPlugins) {
      if (seen.has(pluginId)) {
        errors.push(`[Rule 1][${groupName}] Duplicate entry "${pluginId}" in prependPlugins.`);
      }
      seen.add(pluginId);
    }
  }

  // Rule 2: pluginConfigs["cc-plugin-sec-default@builtin"].options.allowManagedModsOnly MUST be true
  const secGuardFlag = config?.pluginConfigs?.[SEC_DEFAULT_PLUGIN]?.options?.allowManagedModsOnly;
  if (secGuardFlag !== true) {
    errors.push(
      `[Rule 2][${groupName}] pluginConfigs["${SEC_DEFAULT_PLUGIN}"].options.allowManagedModsOnly must be strictly true (found ${JSON.stringify(secGuardFlag)}).`
    );
  }

  // Rule 3: Every enabled router@* (or legacy model-router@*) plugin MUST declare valid options.mode in ["off", "shadow", "live"]
  const activeRouterPlugins = new Set();
  if (isPlainObject(config.enabledPlugins)) {
    for (const [pluginId, enabled] of Object.entries(config.enabledPlugins)) {
      if (ROUTER_PLUGIN_RE.test(pluginId) && Boolean(enabled)) {
        activeRouterPlugins.add(pluginId);
      }
    }
  }
  if (Array.isArray(config.prependPlugins)) {
    for (const pluginId of config.prependPlugins) {
      if (typeof pluginId === "string" && ROUTER_PLUGIN_RE.test(pluginId)) {
        activeRouterPlugins.add(pluginId);
      }
    }
  }

  for (const pluginId of activeRouterPlugins) {
    const mode = config?.pluginConfigs?.[pluginId]?.options?.mode;
    if (typeof mode !== "string" || !VALID_ROUTER_MODES.has(mode)) {
      errors.push(
        `[Rule 3][${groupName}] Enabled router plugin "${pluginId}" must declare pluginConfigs["${pluginId}"].options.mode in ["off", "shadow", "live"] (found ${JSON.stringify(mode)}).`
      );
    }

    const strategy = config?.pluginConfigs?.[pluginId]?.options?.strategy;
    if (
      strategy !== undefined &&
      (typeof strategy !== "string" || !VALID_ROUTER_STRATEGIES.has(strategy))
    ) {
      errors.push(
        `[Rule 3][${groupName}] Enabled router plugin "${pluginId}" options.strategy must be in ["subagents-only", "balanced", "aggressive"] (found ${JSON.stringify(strategy)}).`
      );
    }

    const marketplaceName = pluginId.slice(pluginId.indexOf("@") + 1);
    if (marketplaceName === "builtin") continue;
    const marketplaces = config.extraKnownMarketplaces;
    if (!isPlainObject(marketplaces) || !Object.hasOwn(marketplaces, marketplaceName)) {
      const msg = `Enabled router plugin "${pluginId}" references marketplace "${marketplaceName}" not declared in extraKnownMarketplaces.`;
      (requireDeployOwner ? errors : warnings).push(`[${requireDeployOwner ? "Deploy" : "Rule 3"}][${groupName}] ${msg}`);
      continue;
    }

    const source = marketplaces[marketplaceName]?.source;
    const repo = source?.repo;
    if (typeof repo === "string" && repo.toLowerCase() === SAMPLE_MARKETPLACE_REPO) {
      (requireDeployOwner ? errors : warnings).push(
        `[Deploy][${groupName}] Marketplace "${marketplaceName}" still uses the sample "${SAMPLE_MARKETPLACE_REPO}". Set it to your organization-owned GitHub repo and verify its ref before upload.`
      );
      continue;
    }

    if (requireDeployOwner && validDeployOwner) {
      const parts = typeof repo === "string" ? repo.split("/") : [];
      if (source?.source !== "github" || parts.length !== 2 ||
          parts[0].toLowerCase() !== deployOwner.toLowerCase() || !GITHUB_REPO_RE.test(parts[1]) ||
          parts[1] === "." || parts[1] === "..") {
        errors.push(`[Deploy][${groupName}] Marketplace "${marketplaceName}" must use a GitHub repository owned by "${deployOwner}" (found ${JSON.stringify(repo)}).`);
      }
      if (typeof source?.ref !== "string" || !source.ref || source.ref !== source.ref.trim()) {
        errors.push(`[Deploy][${groupName}] Marketplace "${marketplaceName}" must explicitly declare its GitHub ref.`);
      }
    }
  }

  // Also validate any router@* or model-router@* block present in pluginConfigs even if not enabled
  if (isPlainObject(config.pluginConfigs)) {
    for (const [pluginId, pluginCfg] of Object.entries(config.pluginConfigs)) {
      if (ROUTER_PLUGIN_RE.test(pluginId) && !activeRouterPlugins.has(pluginId)) {
        const mode = pluginCfg?.options?.mode;
        if (mode !== undefined && (typeof mode !== "string" || !VALID_ROUTER_MODES.has(mode))) {
          errors.push(
            `[Rule 3][${groupName}] pluginConfigs["${pluginId}"].options.mode must be in ["off", "shadow", "live"] (found ${JSON.stringify(mode)}).`
          );
        }
        const strategy = pluginCfg?.options?.strategy;
        if (
          strategy !== undefined &&
          (typeof strategy !== "string" || !VALID_ROUTER_STRATEGIES.has(strategy))
        ) {
          errors.push(
            `[Rule 3][${groupName}] pluginConfigs["${pluginId}"].options.strategy must be in ["subagents-only", "balanced", "aggressive"] (found ${JSON.stringify(strategy)}).`
          );
        }
      }
    }
  }

  // Rule 4: Production configs (prod-*) MUST NOT point marketplace refs to main/master; must pin semver tag vX.Y.Z
  if (groupName.startsWith("prod-")) {
    const marketplaces = config.extraKnownMarketplaces;
    if (isPlainObject(marketplaces)) {
      for (const [mktName, mktConfig] of Object.entries(marketplaces)) {
        const ref = mktConfig?.source?.ref ?? mktConfig?.ref;
        if (typeof ref !== "string" || ref.trim() === "") {
          errors.push(
            `[Rule 4][${groupName}] Production marketplace "${mktName}" must pin an immutable semver tag ref (e.g. "v0.1.0"); ref is missing.`
          );
        } else if (FORBIDDEN_PROD_REFS.has(ref.trim().toLowerCase())) {
          errors.push(
            `[Rule 4][${groupName}] Production marketplace "${mktName}" must NOT point to moving branch "${ref}". Pin an immutable semver tag (e.g. "v0.1.0").`
          );
        } else if (!SEMVER_TAG_RE.test(ref.trim())) {
          errors.push(
            `[Rule 4][${groupName}] Production marketplace "${mktName}" ref "${ref}" is not a valid immutable semver tag (expected pattern vX.Y.Z).`
          );
        }

        if (mktConfig?.autoUpdate === true) {
          errors.push(
            `[Rule 4][${groupName}] Production marketplace "${mktName}" must not set autoUpdate=true.`
          );
        }
      }
    }
  }

  // Rule 5: No config may default to or auto-route to fable
  if (typeof config.model === "string" && FABLE_RE.test(config.model)) {
    errors.push(
      `[Rule 5][${groupName}] Default model must not be "fable" (found ${JSON.stringify(config.model)}).`
    );
  }
  if (typeof config.defaultModel === "string" && FABLE_RE.test(config.defaultModel)) {
    errors.push(
      `[Rule 5][${groupName}] defaultModel must not be "fable" (found ${JSON.stringify(config.defaultModel)}).`
    );
  }
  if (Array.isArray(config.availableModels)) {
    for (const modelName of config.availableModels) {
      if (typeof modelName === "string" && FABLE_RE.test(modelName)) {
        errors.push(
          `[Rule 5][${groupName}] availableModels must not include "${modelName}"; fable must remain gated via explicit entitlements.`
        );
      }
    }
  }
  if (config?.entitlements?.fable?.enabled === true) {
    errors.push(
      `[Rule 5][${groupName}] entitlements.fable.enabled must not be true in managed baseline/router configs.`
    );
  }
  if (config?.entitlements?.fable?.allowAutoRoute === true) {
    errors.push(
      `[Rule 5][${groupName}] entitlements.fable.allowAutoRoute must not be true; fable cannot be auto-routed.`
    );
  }
  if (isPlainObject(config.pluginConfigs)) {
    const fableHits = [];
    for (const [pluginId, pluginCfg] of Object.entries(config.pluginConfigs)) {
      if (isPlainObject(pluginCfg?.options)) {
        findFableReferences(pluginCfg.options, `pluginConfigs["${pluginId}"].options`, fableHits);
      }
    }
    for (const hit of fableHits) {
      errors.push(
        `[Rule 5][${groupName}] Plugin options must not auto-route or default to "fable" (found ${hit}).`
      );
    }
  }

  // Rule 5b: Guard against explicitly disabling deferred MCP tool search (prevents 100k-300k Turn-1 schema bloat)
  const toolSearchFlag = config?.env?.ENABLE_TOOL_SEARCH;
  if (
    toolSearchFlag === false ||
    (typeof toolSearchFlag === "string" &&
      ["false", "0", "off", "no"].includes(toolSearchFlag.trim().toLowerCase()))
  ) {
    errors.push(
      `[Rule 5][${groupName}] env.ENABLE_TOOL_SEARCH must not be disabled (${JSON.stringify(toolSearchFlag)}); disabling deferred MCP tool loading causes 100k-300k token Turn-1 schema bloat.`
    );
  } else if (toolSearchFlag === undefined || toolSearchFlag === "") {
    warnings.push(
      `[Rule 5][${groupName}] env.ENABLE_TOOL_SEARCH is not set; recommend "auto:5" to defer heavy MCP schemas on Turn 1.`
    );
  }

  return { groupName, errors, warnings };
}

export function lintPrecedence(precedenceData, renderedGroupNames) {
  const errors = [];
  const warnings = [];

  warnings.push(
    "[Rule 6] Multi-group precedence advisory: Claude Enterprise server-managed group configs do NOT merge at runtime. Verify Admin Console group ranking so higher-priority pilot/rollout groups override broader fallback groups."
  );

  if (precedenceData === null || precedenceData === undefined) {
    warnings.push(
      "[Rule 6] Optional group-precedence.json not found. Add group-precedence.json to document and validate multi-group winner-takes-all ranking."
    );
    return { errors, warnings };
  }

  if (!isPlainObject(precedenceData) || !Array.isArray(precedenceData.precedence) || precedenceData.precedence.length === 0) {
    errors.push('[Rule 6] group-precedence.json must contain a non-empty "precedence" array of group names.');
    return { errors, warnings };
  }

  const seen = new Set();
  for (const name of precedenceData.precedence) {
    if (typeof name !== "string" || name.trim() === "") {
      errors.push(`[Rule 6] Invalid group name in group-precedence.json: ${JSON.stringify(name)}.`);
      continue;
    }
    if (seen.has(name)) {
      errors.push(`[Rule 6] Duplicate group "${name}" in group-precedence.json.`);
    }
    seen.add(name);
  }

  const renderedSet = new Set(renderedGroupNames);
  for (const groupName of renderedGroupNames) {
    if (!seen.has(groupName)) {
      warnings.push(
        `[Rule 6] Rendered group "${groupName}" is not ranked in group-precedence.json; multi-group precedence is undocumented for this group.`
      );
    }
  }
  for (const name of seen) {
    if (!renderedSet.has(name)) {
      warnings.push(
        `[Rule 6] Group "${name}" in group-precedence.json has no matching rendered config in dist/.`
      );
    }
  }

  const everyoneIdx = precedenceData.precedence.indexOf("everyone-else");
  if (everyoneIdx !== -1 && everyoneIdx !== precedenceData.precedence.length - 1) {
    warnings.push(
      '[Rule 6] "everyone-else" is not the lowest-precedence entry in group-precedence.json; it would shadow lower-ranked pilot or rollout groups for users in multiple groups.'
    );
  }

  return { errors, warnings };
}

export function lintDist({
  distDir = path.join(__dirname, "dist"),
  precedencePath = path.join(__dirname, "group-precedence.json"),
  deployOwner,
} = {}) {
  const errors = [];
  const warnings = [];
  const results = [];

  if (!fs.existsSync(distDir)) {
    errors.push(`dist directory not found: ${distDir}. Run render.mjs first.`);
    return { ok: false, filesChecked: 0, errors, warnings, results };
  }

  const jsonFiles = fs
    .readdirSync(distDir)
    .filter((name) => name.endsWith(".json"))
    .sort();

  if (jsonFiles.length === 0) {
    errors.push(`No rendered *.json files found in ${distDir}. Run render.mjs first.`);
    return { ok: false, filesChecked: 0, errors, warnings, results };
  }

  const renderedGroupNames = [];
  for (const fileName of jsonFiles) {
    const filePath = path.join(distDir, fileName);
    const groupName = fileName.replace(/\.json$/i, "");
    renderedGroupNames.push(groupName);

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
      const msg = `[${groupName}] Invalid JSON in ${filePath}: ${err.message}`;
      errors.push(msg);
      results.push({ groupName, errors: [msg], warnings: [] });
      continue;
    }

    const res = lintConfig(parsed, groupName, { deployOwner });
    results.push(res);
    errors.push(...res.errors);
    warnings.push(...res.warnings);
  }

  let precedenceData = null;
  if (precedencePath && fs.existsSync(precedencePath)) {
    try {
      precedenceData = JSON.parse(fs.readFileSync(precedencePath, "utf8"));
    } catch (err) {
      errors.push(`[Rule 6] Invalid JSON in ${precedencePath}: ${err.message}`);
      return { ok: false, filesChecked: jsonFiles.length, errors, warnings, results };
    }
  }

  const precResult = lintPrecedence(precedenceData, renderedGroupNames);
  errors.push(...precResult.errors);
  warnings.push(...precResult.warnings);

  return {
    ok: errors.length === 0,
    filesChecked: jsonFiles.length,
    errors,
    warnings,
    results,
  };
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dist" && argv[i + 1]) {
      options.distDir = path.resolve(argv[++i]);
    } else if (arg === "--precedence" && argv[i + 1]) {
      options.precedencePath = path.resolve(argv[++i]);
    } else if (arg === "--deploy-owner" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      options.deployOwner = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log("Usage: node lint.mjs [--dist <dir>] [--precedence <file>] [--deploy-owner <org>]");
      process.exit(0);
    }

    const report = lintDist(options);

    for (const warning of report.warnings) {
      console.warn(`WARN:  ${warning}`);
    }
    for (const error of report.errors) {
      console.error(`FAIL:  ${error}`);
    }

    if (report.ok) {
      console.log(
        `PASS: Linted ${report.filesChecked} rendered managed-settings config(s) with 0 security violations (${report.warnings.length} advisory warning(s)).`
      );
      process.exit(0);
    }

    console.error(
      `FAILED: Found ${report.errors.length} security/governance violation(s) across ${report.filesChecked} config(s).`
    );
    process.exit(1);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main();
}
