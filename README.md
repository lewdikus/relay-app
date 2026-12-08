# Relay — Multi-Agent Studio Orchestrator

A simple, rock-solid project orchestrator built to coordinate **Adam** (Design & Video), **Bob** (Engineering & QA), and **Cami** (Marketing & Sales) across separate computers on your network — without breaking their existing agent folders, skills repo, or shared client repo.

Includes built-in **Yueh (Kynes-pattern)** support and **External CRM / Task Management** adapters (Linear, HubSpot, Notion, Zapier/Make, and universal REST + Webhooks).

## Why it's simple & reliable

- **Zero external databases**: Single-file SQLite (`data/relay.db`) using Node 24's built-in `node:sqlite`.
- **Preserves your existing agent setups**: Each agent computer runs a tiny worker script inside its own working directory (`~/agents/adam`, `~/agents/bob`, `~/agents/cami`) invoking your local CLI (`claude -p`, `gemini -p`, etc.) so all existing `CLAUDE.md`, skills repos, permissions, and shared client repos stay 100% intact.
- **Kynes-pattern Yueh integration**: One static bearer token via 6-character pairing code — no fragile P-256 request signing or outbound polling loops.
- **Never gets stuck**: Every stage can be edited, re-run, skipped, approved, or marked done manually from the web UI or Yueh.

## Quick Start (Main Mac / Hub)

```bash
npm install
npm run build
npm start
```

Open `http://127.0.0.1:4200` (or run `npm run dev` for hot-reloading during development).

### Test Immediately on One Mac (Local Simulator)
Click **"Enable Local Simulator"** in the **Agents** tab (or bottom of the sidebar), create a project, approve the drafted brief, and watch Adam -> Bob -> Cami hand off deliverables end-to-end.

## Connecting Adam, Bob, and Cami on Their Computers

Clone/copy this repo onto each agent's Mac, run `npm install`, and start the worker pointing at this Hub's LAN or Tailscale address (exact copyable commands are shown in the **Agents** tab):

```bash
# On Adam's Mac (Design & Media)
npm run worker -- --agent adam --hub http://<hub-ip>:4200 --cwd ~/agents/adam --clients ~/clients --skills ~/skills --cmd 'claude -p "{{prompt}}"'

# On Bob's Mac (Engineering & QA)
npm run worker -- --agent bob --hub http://<hub-ip>:4200 --cwd ~/agents/bob --clients ~/clients --skills ~/skills --cmd 'claude -p "{{prompt}}"'

# On Cami's Mac (Marketing & Sales)
npm run worker -- --agent cami --hub http://<hub-ip>:4200 --cwd ~/agents/cami --clients ~/clients --skills ~/skills --cmd 'claude -p "{{prompt}}"'
```

## Yueh Integration (Kynes Pattern)

1. Open the **Yueh** tab in Relay and click **Generate Pairing Code** (or create a direct Bearer token).
2. Point Yueh to `http://<hub-ip>:4200/yueh`.
3. Implemented endpoints:
   - `POST /yueh/pair` — One-time code pairing -> static bearer token
   - `GET /yueh/items?cursor=0` — Cursor-based Needs-you asks & `info` news items
   - `POST /yueh/answers` & `POST /yueh/items/:id/answer` — Replay-safe answers (`nonce`)
   - `POST /yueh/projects` — Idempotent project intake (`Idempotency-Key`)
   - `GET /yueh/projects/:id` — Project brief, stages (owner + state), and news
   - `GET /yueh/agents`, `POST /yueh/agents/:id/turns`, `GET /yueh/agents/:id/turns/:tid/events` (long-poll), `POST /yueh/agents/:id/turns/:tid/cancel`, `POST /yueh/files`

## External CRM & Task Tools

Create an API key in **Integrations & Settings** and send JSON payloads with `Authorization: Bearer <key>` to:
- `POST /integrations/v1/projects` (Universal REST API)
- `POST /integrations/webhooks/linear`
- `POST /integrations/webhooks/hubspot`
- `POST /integrations/webhooks/notion`
- `POST /integrations/webhooks/zapier`
