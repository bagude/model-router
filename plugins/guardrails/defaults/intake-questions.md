# Phase 1: Plain-English App Discovery Questions

Before writing any application code, ask the user these 4–5 jargon-free questions (skip any they already answered) and summarize the answers into `.claude/plan.md`:

1. **Who will use this app?** (Just you, your immediate team, the whole company, or external customers?)
2. **What are the 2–3 core actions a user takes?** (For example: submit a request, review & approve it, export a report.)
3. **Where does the data live, and is any of it sensitive?** (Internal operational data, customer PII, financial numbers, or public info?)
4. **Does it need company login (SSO) or role permissions?** (e.g., viewer vs. approver vs. admin.)
5. **Any must-have integrations?** (Excel/CSV export, Slack/email notifications, existing company API or database?)

Once answered, write a crisp 1-page `.claude/plan.md` covering:
- **Goal & Users**
- **Screens & User Flow**
- **Data & Auth Approach** (aligned with company `auth-and-data.md`)
- **Out of Scope for v1**

Then ask the user: **"Does this plan look right? Reply 'looks good' and I'll start building."**
