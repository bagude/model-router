# Changelog

## [0.3.1] - Unreleased

### Added
- Local pre-classifier to reduce Haiku classifier latency and cost on obvious mechanical tasks
  - Conservative design: only classifies mechanical tasks when very confident, defers uncertain cases to Haiku
  - Saves ~20-30% of classifier latency and cost on typical workloads with 45% mechanical tasks
  - Zero under-route rate: never misclassifies complex/routine as mechanical
  - Configurable via `enableLocalPreClassifier` option (defaults to `false`)
  - Full eval suite: `npm run eval` for baseline routing, plus `node evals/eval-local-classifier.mjs` for skip rate analysis

### Changed
- Telemetry events now include `localPreClassifierEnabled`, `localPreClassifierSkipped`, and `localPreClassifierReason` fields when enabled
- Unit tests expanded to cover local pre-classifier behavior

## [0.3.0] - Previous

(Previous changelog entries...)
