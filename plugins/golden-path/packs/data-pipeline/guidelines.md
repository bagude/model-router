# Company Golden Path: Data Pipeline / ETL Job

Approved stack: **Python + Polars / DuckDB** (and **dbt** for warehouse SQL transforms).

## Mandatory Requirements
- Pipelines must be **idempotent** (safe to re-run for the same partition/date without duplicating rows).
- Include explicit input/output schema validation and row-count sanity assertions.
- Never commit raw production CSVs/Parquet extracts or database credentials into git.
- Record data sources, schedule cadence, and destination tables in `.claude/brief.md`.
