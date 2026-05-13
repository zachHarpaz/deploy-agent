# deploy-agent

Agentic CLI that researches a local JS/TS app and deploys it end-to-end to **Vercel + Neon Postgres**. Built for vibecoders — just Node.js required, no CLIs to pre-install.

## Setup

```bash
npm install
npm run build
export OPENAI_API_KEY=...
npm link    # makes `deploy-agent` available globally
```

## Commands

```bash
deploy-agent doctor --cwd /path/to/app
deploy-agent deploy --cwd /path/to/app
deploy-agent deploy --cwd /path/to/app --production
deploy-agent deploy --cwd /path/to/app --yes --verbose
```

Flags:
- `--cwd <path>` — project directory (default: cwd)
- `--production` — hint the agent to do a prod deploy
- `--yes` — auto-approve non-production, non-destructive risks
- `--reveal` — show secret values in the terminal summary
- `--verbose` — log every tool call
- `--model <model>` — override OpenAI model (default `gpt-4.1`)

## How it works

1. Deterministic scanner (`src/discovery.ts`) reads the project and detects framework, package manager, env vars, Prisma/Drizzle, migrations.
2. An OpenAI tool-calling loop (`src/agent.ts`) drives the deployment: checks auth → links the Vercel project → provisions Neon → pushes env vars (via secret refs, never raw values) → runs migrations → deploys.
3. Provider CLIs (`vercel`, `neonctl`) are invoked via the local binary if present, else via `npx --yes -p <pkg>` so nothing needs pre-installing.
4. The agent calls `finish()` to terminate, which writes:
   - `.deployapp/report.json` — URLs, env var names, Neon project id
   - `.deployapp/secrets.env` — provisioned secrets (gitignored)
   - A terminal summary with deployment URLs and masked env vars

## Supported stack (v1)

- Frameworks: Next.js, Vite, Astro
- App host: Vercel
- Database: Neon Postgres
- Migrations: Prisma, Drizzle

Unsupported (hard-stops with a message): Python / Go / Rust, long-running Node servers (Express/Fastify without a serverless adapter), Docker-only projects.

## Verification

```bash
npm run typecheck
npm run build
npm test
```
