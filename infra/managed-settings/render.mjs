#!/usr/bin/env node
/**
 * Zero-dependency renderer for Claude Enterprise server-managed group settings.
 *
 * Enterprise group configs do NOT merge at runtime: each rendered file in
 * `dist/<group>.json` is a complete, self-contained configuration combining
 * `base.json` with `groups/<group>.overlay.json`.
 *
 * Usage:
 *   node infra/managed-settings/render.mjs           # render all overlays to dist/
 *   node infra/managed-settings/render.mjs --check   # verify dist/ is up to date (CI)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OVERLAY_SUFFIX = ".overlay.json";

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively merges `overlay` onto `base` without mutating either input.
 * - Plain objects are merged key-by-key.
 * - Arrays (e.g. `prependPlugins`) and primitives are replaced wholesale by `overlay`.
 */
export function deepMerge(base, overlay) {
  if (!isPlainObject(base) || !isPlainObject(overlay)) {
    return structuredClone(overlay);
  }

  const merged = {};
  for (const key of Object.keys(base)) {
    merged[key] = structuredClone(base[key]);
  }

  for (const key of Object.keys(overlay)) {
    const baseVal = merged[key];
    const overlayVal = overlay[key];
    if (isPlainObject(baseVal) && isPlainObject(overlayVal)) {
      merged[key] = deepMerge(baseVal, overlayVal);
    } else {
      merged[key] = structuredClone(overlayVal);
    }
  }

  return merged;
}

export function renderGroupConfig(baseConfig, overlayConfig, groupName) {
  const merged = deepMerge(baseConfig, overlayConfig);
  if (isPlainObject(merged.managedSettingsPolicy) && !merged.managedSettingsPolicy.group) {
    merged.managedSettingsPolicy.group = groupName;
  }
  return merged;
}

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
}

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, "\n");
}

export function renderAll({
  basePath = path.join(__dirname, "base.json"),
  groupsDir = path.join(__dirname, "groups"),
  distDir = path.join(__dirname, "dist"),
  check = false,
} = {}) {
  if (!fs.existsSync(basePath)) {
    throw new Error(`Base config not found: ${basePath}`);
  }
  if (!fs.existsSync(groupsDir)) {
    throw new Error(`Groups directory not found: ${groupsDir}`);
  }

  const baseConfig = readJson(basePath);
  const overlayFiles = fs
    .readdirSync(groupsDir)
    .filter((name) => name.endsWith(OVERLAY_SUFFIX))
    .sort();

  if (overlayFiles.length === 0) {
    throw new Error(`No *${OVERLAY_SUFFIX} files found in ${groupsDir}`);
  }

  const renderedEntries = overlayFiles.map((fileName) => {
    const groupName = fileName.slice(0, -OVERLAY_SUFFIX.length);
    const overlayPath = path.join(groupsDir, fileName);
    const overlayConfig = readJson(overlayPath);
    const config = renderGroupConfig(baseConfig, overlayConfig, groupName);
    const outputFile = `${groupName}.json`;
    const outputPath = path.join(distDir, outputFile);
    const serialized = `${JSON.stringify(config, null, 2)}\n`;
    return { groupName, outputFile, outputPath, config, serialized };
  });

  const expectedFiles = new Set(renderedEntries.map((entry) => entry.outputFile));

  if (check) {
    const missing = [];
    const mismatches = [];
    const extra = [];

    if (!fs.existsSync(distDir)) {
      return {
        ok: false,
        check: true,
        checked: 0,
        missing: renderedEntries.map((e) => e.outputFile),
        mismatches,
        extra,
      };
    }

    const existingJsonFiles = fs
      .readdirSync(distDir)
      .filter((name) => name.endsWith(".json"))
      .sort();

    for (const fileName of existingJsonFiles) {
      if (!expectedFiles.has(fileName)) {
        extra.push(fileName);
      }
    }

    for (const entry of renderedEntries) {
      if (!fs.existsSync(entry.outputPath)) {
        missing.push(entry.outputFile);
        continue;
      }
      const actual = normalizeNewlines(fs.readFileSync(entry.outputPath, "utf8"));
      if (actual !== entry.serialized) {
        mismatches.push(entry.outputFile);
      }
    }

    const ok = missing.length === 0 && mismatches.length === 0 && extra.length === 0;
    return {
      ok,
      check: true,
      checked: renderedEntries.length,
      missing,
      mismatches,
      extra,
    };
  }

  fs.mkdirSync(distDir, { recursive: true });

  // Remove stale rendered files that no longer have an overlay
  const removed = [];
  for (const fileName of fs.readdirSync(distDir)) {
    if (fileName.endsWith(".json") && !expectedFiles.has(fileName)) {
      fs.unlinkSync(path.join(distDir, fileName));
      removed.push(fileName);
    }
  }

  const written = [];
  for (const entry of renderedEntries) {
    fs.writeFileSync(entry.outputPath, entry.serialized, "utf8");
    written.push(entry.outputPath);
  }

  return {
    ok: true,
    check: false,
    written,
    removed,
    groups: renderedEntries.map((e) => e.groupName),
  };
}

function parseArgs(argv) {
  const options = { check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      options.check = true;
    } else if (arg === "--dist" && argv[i + 1]) {
      options.distDir = path.resolve(argv[++i]);
    } else if (arg === "--base" && argv[i + 1]) {
      options.basePath = path.resolve(argv[++i]);
    } else if (arg === "--groups" && argv[i + 1]) {
      options.groupsDir = path.resolve(argv[++i]);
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
      console.log("Usage: node render.mjs [--check] [--base <file>] [--groups <dir>] [--dist <dir>]");
      process.exit(0);
    }

    const result = renderAll(options);
    if (result.check) {
      if (result.ok) {
        console.log(`OK: ${result.checked} rendered managed-settings file(s) match dist/.`);
        process.exit(0);
      }
      console.error("DRIFT DETECTED: rendered managed-settings do not match dist/.");
      if (result.missing.length > 0) {
        console.error(`  Missing:    ${result.missing.join(", ")}`);
      }
      if (result.mismatches.length > 0) {
        console.error(`  Outdated:   ${result.mismatches.join(", ")}`);
      }
      if (result.extra.length > 0) {
        console.error(`  Stale:      ${result.extra.join(", ")}`);
      }
      console.error("Run `node infra/managed-settings/render.mjs` to regenerate dist/.");
      process.exit(1);
    }

    console.log(`Rendered ${result.written.length} managed-settings group config(s):`);
    for (const filePath of result.written) {
      console.log(`  - ${path.relative(process.cwd(), filePath)}`);
    }
    if (result.removed.length > 0) {
      console.log(`Removed stale dist file(s): ${result.removed.join(", ")}`);
    }
    process.exit(0);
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
