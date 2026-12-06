#!/usr/bin/env node
/**
 * Phase 0 fleet readiness checker for Enterprise Claude Code model router rollout.
 *
 * Verifies:
 *   - claude --version >= 2.1.324 (required so remote-marketplace mods count as
 *     organization-owned under allowManagedModsOnly)
 *   - node --version   >= 22.18.0
 *   - git --version    installed and parseable
 *
 * Usage:
 *   node infra/managed-settings/check-fleet.mjs         # human summary + JSON block
 *   node infra/managed-settings/check-fleet.mjs --json  # pure JSON output
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

export const CLAUDE_MIN_VERSION = "2.1.324";
export const NODE_MIN_VERSION = "22.18.0";

const SEMVER_EXTRACT_RE = /v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export function parseSemver(input) {
  if (typeof input !== "string") {
    return null;
  }
  const match = input.match(SEMVER_EXTRACT_RE);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ?? null;
  const raw = prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, raw };
}

function comparePrerelease(aPre, bPre) {
  if (aPre === bPre) return 0;
  if (aPre === null) return 1; // stable > prerelease
  if (bPre === null) return -1;

  const aParts = aPre.split(".");
  const bParts = bPre.split(".");
  const len = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < len; i += 1) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const aSeg = aParts[i];
    const bSeg = bParts[i];
    if (aSeg === bSeg) continue;

    const aNum = /^\d+$/.test(aSeg);
    const bNum = /^\d+$/.test(bSeg);
    if (aNum && bNum) {
      return Number(aSeg) > Number(bSeg) ? 1 : -1;
    }
    if (aNum !== bNum) {
      return aNum ? -1 : 1;
    }
    return aSeg > bSeg ? 1 : -1;
  }

  return 0;
}

export function compareSemver(aInput, bInput) {
  const a = typeof aInput === "string" ? parseSemver(aInput) : aInput;
  const b = typeof bInput === "string" ? parseSemver(bInput) : bInput;
  if (!a || !b) {
    throw new Error(`Cannot compare invalid semver values: ${JSON.stringify(aInput)} vs ${JSON.stringify(bInput)}`);
  }

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function isVersionAtLeast(actual, floor) {
  const parsedActual = typeof actual === "string" ? parseSemver(actual) : actual;
  const parsedFloor = typeof floor === "string" ? parseSemver(floor) : floor;
  if (!parsedActual || !parsedFloor) {
    return false;
  }
  return compareSemver(parsedActual, parsedFloor) >= 0;
}

function defaultExecCommand(command, args) {
  try {
    const stdout = execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32",
    });
    return { ok: true, output: stdout.trim() };
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : "";
    const stdout = err?.stdout ? String(err.stdout).trim() : "";
    return {
      ok: false,
      output: stdout,
      error: stderr || err.message,
    };
  }
}

export function evaluateFleet({ execCommand = defaultExecCommand } = {}) {
  const claudeExec = execCommand("claude", ["--version"]);
  const claudeParsed = claudeExec.ok ? parseSemver(claudeExec.output) : null;
  const claudeOk = Boolean(claudeParsed && isVersionAtLeast(claudeParsed, CLAUDE_MIN_VERSION));

  const nodeExec = execCommand("node", ["--version"]);
  const nodeParsed = nodeExec.ok ? parseSemver(nodeExec.output) : null;
  const nodeOk = Boolean(nodeParsed && isVersionAtLeast(nodeParsed, NODE_MIN_VERSION));

  const gitExec = execCommand("git", ["--version"]);
  const gitParsed = gitExec.ok ? parseSemver(gitExec.output) : null;
  const gitOk = Boolean(gitExec.ok && gitParsed);

  const checks = {
    claude: {
      ok: claudeOk,
      detected: claudeParsed?.raw ?? null,
      required: `>=${CLAUDE_MIN_VERSION}`,
      raw: claudeExec.output || null,
      ...(claudeOk
        ? {}
        : {
            reason: !claudeExec.ok
              ? `Unable to execute "claude --version": ${claudeExec.error ?? "unknown error"}`
              : !claudeParsed
                ? `Could not parse semver from "${claudeExec.output}"`
                : `Detected ${claudeParsed.raw} is below minimum floor ${CLAUDE_MIN_VERSION} (required for remote-marketplace org-owned mods under allowManagedModsOnly).`,
          }),
    },
    node: {
      ok: nodeOk,
      detected: nodeParsed?.raw ?? null,
      required: `>=${NODE_MIN_VERSION}`,
      raw: nodeExec.output || null,
      ...(nodeOk
        ? {}
        : {
            reason: !nodeExec.ok
              ? `Unable to execute "node --version": ${nodeExec.error ?? "unknown error"}`
              : !nodeParsed
                ? `Could not parse semver from "${nodeExec.output}"`
                : `Detected ${nodeParsed.raw} is below minimum floor ${NODE_MIN_VERSION}.`,
          }),
    },
    git: {
      ok: gitOk,
      detected: gitParsed?.raw ?? null,
      required: "installed",
      raw: gitExec.output || null,
      ...(gitOk
        ? {}
        : {
            reason: !gitExec.ok
              ? `Unable to execute "git --version": ${gitExec.error ?? "unknown error"}`
              : `Could not parse git version from "${gitExec.output}"`,
          }),
    },
  };

  const ready = checks.claude.ok && checks.node.ok && checks.git.ok;

  return {
    ready,
    phase: "phase-0-fleet-readiness",
    policy: `Claude Code >= ${CLAUDE_MIN_VERSION} is required so remote-marketplace mods count as organization-owned under allowManagedModsOnly.`,
    checks,
  };
}

export function formatHumanReport(report) {
  const lines = [
    "=== Phase 0 Fleet Readiness Summary ===",
    `Status: ${report.ready ? "READY" : "NOT READY"}`,
    `Policy: ${report.policy}`,
    "",
  ];

  for (const [tool, info] of Object.entries(report.checks)) {
    const badge = info.ok ? "PASS" : "FAIL";
    const detected = info.detected ?? "missing";
    lines.push(`  [${badge}] ${tool.padEnd(7)} detected=${detected.padEnd(10)} required=${info.required}`);
    if (info.reason) {
      lines.push(`         -> ${info.reason}`);
    }
  }

  return lines.join("\n");
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    console.log("Usage: node check-fleet.mjs [--json]");
    process.exit(0);
  }

  const report = evaluateFleet();
  if (args.has("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
    console.log("");
    console.log(JSON.stringify(report, null, 2));
  }

  process.exit(report.ready ? 0 : 1);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main();
}
