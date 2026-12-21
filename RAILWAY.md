# Deploying on Railway

Branch `railway-deploy` adds what the Replit export lacked for a non-Replit host:

- `Dockerfile` + `railway.json`: one image, two services (`SERVICE_ROLE=api` default, `SERVICE_ROLE=worker`).
- The API serves the built members portal at `/members/` (single origin, no extra static host).
- `artifacts/api-server/src/lib/objectStorage.ts`: plain Google Cloud Storage via `GCS_*` env vars when set
  (falls back to the Replit sidecar on Replit). `GCS_BUCKET_NAME` also defaults `DEFAULT_OBJECT_STORAGE_BUCKET_ID`,
  `PRIVATE_OBJECT_DIR` (`/<bucket>/.private`) and `PUBLIC_OBJECT_SEARCH_PATHS` (`/<bucket>/public`).
- `TRUST_PROXY` env (set `1` on Railway) so rate limits and IPs use `X-Forwarded-For`.

NOTE: the live login is **Clerk** (see `app.ts`, `lib/auth-compat.ts`), not Replit OIDC as README-EXPORT.md says.
The Replit-managed Clerk tenant cannot be reused: create your own Clerk application.

## Services (same repo, same Dockerfile)
1. **web**: `SERVICE_ROLE=api`, public domain, health check `/api/healthz` (set on the web service in the Railway dashboard only; the worker has no HTTP health route).
2. **worker**: `SERVICE_ROLE=worker`, no public domain. Give it >= 2 GB RAM (sharp, ffmpeg, Remotion).
3. **Postgres** plugin with pgvector, then once: `CREATE EXTENSION IF NOT EXISTS vector;` and
   `pnpm --filter @workspace/db run push-force` (run from a one-off shell with `DATABASE_URL` set).

## Variables (both web and worker unless noted)
| Variable | Value |
|---|---|
| `DATABASE_URL` | Railway Postgres reference |
| `SESSION_SECRET` | long random string |
| `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` | from your Clerk app |
| `VITE_CLERK_PUBLISHABLE_KEY` | same publishable key (web only, needed at build time) |
| `ADMIN_EMAILS` | comma separated admin emails |
| `PUBLIC_APP_URL`, `PUBLIC_URL` | your public origin, e.g. `https://xxx.up.railway.app` |
| `TRUST_PROXY` | `1` |
| `OPENAI_API_KEY` | OpenAI key |
| `AI_INTEGRATIONS_OPENAI_API_KEY` | same OpenAI key |
| `AI_INTEGRATIONS_OPENAI_BASE_URL` | `https://api.openai.com/v1` |
| `GCS_BUCKET_NAME`, `GCS_PROJECT_ID`, `GCS_CLIENT_EMAIL`, `GCS_PRIVATE_KEY` | Google Cloud Storage service account |
| `ROOM30_API_KEY` | key Viktor sends as `x-api-key` |
| `VIKTOR_SLACK_WEBHOOK_URL` | Slack webhook for new influencer jobs |
| `RESEND_API_KEY` | outbound email |
| `HIGGSFIELD_KEY_ID`/`HIGGSFIELD_KEY_SECRET`, `GEMINI_API_KEY` | only if using the internal influencer pipeline |

Leave `INFLUENCER_INTERNAL_PIPELINE_ENABLED` unset so Viktor keeps generating through the external API.

## Known caveats
- `attached_assets/*.zip` are Git LFS objects; confirm the DFY files are real on Railway, not LFS pointers.
- Not tested on Linux/Docker yet: the API bundle compiled locally, the portal vite build could not run on Windows.
