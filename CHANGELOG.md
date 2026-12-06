# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-06

### Added
- **golden-path plugin**: Plug-and-play company golden-path enforcer & auto-scaffolder ([#8](https://github.com/bagude/model-router/pull/8))
  - Layered folder auto-discovery from built-in starter packs, `~/.claude/golden-path/packs/`, and repo-local `.golden-path/packs/`
  - Turn-1 intent routing with configurable enforcement modes (`enforce`, `advise`, `off`)
  - `/init-pack` and `/stack-check` skills
- **app-builder-guard plugin**: End-to-end non-dev App Builder Guardrail Suite ([#9](https://github.com/bagude/model-router/pull/9))
  - Phase 1: Plain-English spec-first plan gate
  - Phase 2: Secret/PII/auth shield with automatic undo checkpoints
  - Phase 3: Live build verification & IT handoff
  - `/undo` and `/ship` skills

### Fixed
- Windows PowerShell compatibility guards, bundle refresh, configDir merge, deploy tool gate, and per-step context improvements ([#10](https://github.com/bagude/model-router/pull/10))
- Deployment verification, undo restore functionality, and shadow worker telemetry (commit 5c06fdf)

## [0.2.2] - 2026-12-03

### Added
- Low-effort classifier with flat tool.call subagent routing
- MCP-hub progressive-disclosure Meta-MCP gateway

### Fixed
- Claude Code 2.1.333 flat tool.call Agent event shape support ([#7](https://github.com/bagude/model-router/pull/7))
- Classifier effort level and timeout adjustments ([#6](https://github.com/bagude/model-router/pull/6))

## [0.2.1] - 2026-12-03

### Added
- Deferred MCP tool search baseline
- SessionStart MCP directory injection
- `/context-audit` skill ([#4](https://github.com/bagude/model-router/pull/4))

## [0.2.0] - 2026-12-03

### Added
- Cache-safe effort modulation (`low`/`medium`/`high`)
- Subagent model routing
- totalContextTokens tracking
- Active context-hygiene nudges ([#3](https://github.com/bagude/model-router/pull/3))

### Fixed
- Shadow telemetry now reports the real model ([#2](https://github.com/bagude/model-router/pull/2))
- Telemetry records reach collector and JSONL writes to disk ([#1](https://github.com/bagude/model-router/pull/1))

## [0.1.0] - 2026-12-02

### Added
- Initial public release of model-router plugin
- Basic routing functionality with telemetry
