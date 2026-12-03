# Phase 2: Company Auth, Secrets & Data Storage Rules

Customize this file at `.app-builder-guard/auth-and-data.md` (or `~/.claude/app-builder-guard/auth-and-data.md`) with your company's real SSO middleware and database standards.

- **Secrets & API Keys:** Never hardcode API keys, tokens, passwords, or database credentials in source code. Always read them from environment variables (`process.env.*` / `os.environ`) and document every required variable with safe placeholder values in `.env.example`. Ensure `.env` is listed in `.gitignore`.
- **Authentication:** Never build custom username/password tables or hardcoded admin passwords (e.g., `password === "admin123"`). For local prototyping, use a clearly labeled dev-mode session stub gated behind `NODE_ENV === "development"` and leave a clean middleware seam for company SSO (OIDC / Entra ID / Okta).
- **Data Storage:** Never persist shared team/business data in browser `localStorage` or tracked JSON files inside the repo. Use an approved database (e.g., PostgreSQL) or local SQLite strictly inside a gitignored `data/` folder for local dev with a clear schema migration path.
- **Customer / Employee Data:** Never commit raw `.csv`, `.xlsx`, or database dumps containing real customer or employee PII into the repository. Use synthetic mock fixtures for development and testing.
