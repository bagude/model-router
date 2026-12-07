# Company Golden Path: Web Application

Our infrastructure deploys **only two** web application frameworks:

1. **Next.js (TypeScript, App Router)** — for rich interactive UIs, dashboards, and portals.
   - Scaffold: `npx create-next-app@latest . --ts --tailwind --eslint --app --no-src-dir`
   - Required route: `GET /api/health` returning `{ "status": "ok" }`
2. **FastAPI + Jinja2/HTMX (Python)** — for Python-first internal tools and data-backed admin panels.
   - Scaffold: `uv init && uv add fastapi uvicorn jinja2`
   - Required route: `GET /health` returning `{ "status": "ok" }`

## Mandatory Startup Workflow (New / Greenfield Projects)
1. **Ask the user first** if they haven't explicitly picked between **Next.js** and **FastAPI + Jinja2/HTMX** before creating project files.
2. **Never scaffold unapproved frameworks** (Vite, Create React App, Express, Flask, Django, Streamlit, SvelteKit, Astro).
3. **Include deployment essentials from Turn 1:**
   - Health check endpoint (`/api/health` or `/health`).
   - Configuration via environment variables only (zero hardcoded secrets or local SQLite paths in production).
   - Stamp `.claude/brief.md` with: Goal, Chosen Stack, Auth/Data Dependencies, and Deploy Contract so future sessions stay aligned automatically.
