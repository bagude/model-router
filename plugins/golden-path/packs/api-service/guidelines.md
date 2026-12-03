# Company Golden Path: Backend API / Microservice

Approved stacks for headless backend APIs:
1. **FastAPI (Python)** — default for backend services (`uv init && uv add fastapi uvicorn pydantic`).
2. **Hono (TypeScript / Node)** — for lightweight TypeScript/edge services.

## Mandatory Requirements
- Expose `GET /health` and `GET /ready` endpoints.
- Validate all request/response payloads with typed schemas (Pydantic or Zod).
- Emit structured JSON logs to stdout (no `print()` debugging left in production code).
- Document endpoints, env vars, and deploy target in `.claude/brief.md`.
