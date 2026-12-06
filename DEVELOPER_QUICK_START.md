# Orgo Teammates — Developer Quick Start

> Concise onboarding guide. For full architectural details, ER diagrams, and API tables, see [PROJECT_DOCUMENTATION.md](PROJECT_DOCUMENTATION.md).

---

## 1. Project Overview
**Orgo Teammates** is a self-hosted runtime for AI teammates (**Bots**). Each Bot has its own instructions, durable memory, scheduled routines, connected apps (via **Composio**), and a live Linux desktop screen (via **Orgo** + **noVNC**). LLM inference runs through **NVIDIA NIM** (with an automatic fallback model on NVIDIA NIM).

---

## 2. Tech Stack
- **Frontend (`web/`):** React 18, TypeScript, Vite 8, Zustand 5, `@novnc/novnc`, `react-markdown`.
- **Backend (`server/`):** Node.js (>=22), TypeScript, Hono, SQLite (`better-sqlite3` in WAL mode), `ws` (VNC relay), `croner` (cron routines), `openai` SDK (pointed at NVIDIA NIM).
- **External APIs:** NVIDIA NIM (`integrate.api.nvidia.com/v1`), Orgo (`orgo.ai/api`), Composio (`@composio/core`), optional xAI (`voice.ts`).

---

## 3. Folder Structure
```text
orgo-teammates-main/
├── server/src/
│   ├── index.ts          # Server entry point (Hono, CSRF, static web/dist, VNC, schedulers)
│   ├── env.ts            # Environment variable configuration
│   ├── types.ts          # Shared TypeScript contracts (@shared/types)
│   ├── db.ts, db-config.ts, store.ts  # SQLite schema & data access
│   ├── routes*.ts        # REST & SSE API routes
│   ├── agent/            # llm.ts, loop.ts, tools.ts, prompt.ts, memory.ts, history.ts, rooms.ts, subagents.ts
│   ├── computer.ts, orgo.ts, vnc.ts, idle.ts  # Orgo VMs, screens, VNC relay, hibernation
│   └── composio.ts, triggers.ts, routines.ts, proactive.ts, voice.ts
├── web/src/
│   ├── main.tsx, App.tsx # Entry point & auth gate
│   ├── store.ts          # Main Zustand store + SSE event handler
│   ├── components/       # Sidebar, ChatView, Transcript, Cards, DetailsPanel, ComputerViewer, Modals
│   └── lib/              # api.ts, configApi.ts, events.ts
├── Dockerfile            # Production container build
└── .env.example          # Environment variable template
```

---

## 4. Setup Instructions
1. **Install Node.js >= 22** (Node 22 LTS recommended).
2. **Install dependencies:**
   ```bash
   npm ci
   ```
3. **Create `.env` from `.env.example`** and fill in:
   - `NVIDIA_API_KEY`
   - `COMPOSIO_API_KEY` *(needs `session_management` write access)*
   - `ORGO_API_KEY` & `ORGO_WORKSPACE_ID`
   - `SESSION_SECRET` *(e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - Leave `DEV_LOGIN=1` for local email sign-in.

---

## 5. Important Commands
| Command | Purpose |
|---|---|
| `npm run typecheck` | Typecheck both `server` and `web` |
| `npm run build` | Build `web/dist` and `server/dist` |
| `npm start` | Run the built server (`http://localhost:8787`) |
| `npm run dev -w server` | Start server in watch mode (`tsx watch`) |
| `npm run dev -w web` | Start Vite dev server (`http://localhost:5173`, proxies `/api` to `:8787`) |

*(Tip: On Windows with Node 26, if `tsx watch` hangs, run `npm run build && npm start` for the server alongside `npm run dev -w web`.)*

---

## 6. Important Files to Read First
1. [`server/src/types.ts`](server/src/types.ts) — Shared types (`Bot`, `Row`, `CardBody`, `ServerEvent`).
2. [`server/src/db.ts`](server/src/db.ts) — SQLite schema.
3. [`server/src/index.ts`](server/src/index.ts) — Server startup and background jobs.
4. [`server/src/agent/loop.ts`](server/src/agent/loop.ts) — Per-Bot serial queue, streaming, tool approvals.
5. [`server/src/agent/llm.ts`](server/src/agent/llm.ts) — NVIDIA NIM Chat Completions + fallback.
6. [`web/src/store.ts`](web/src/store.ts) — Frontend state and SSE updates.

---

## 7. Main Workflows
- **Chat Turn:** `Composer.tsx` → `POST /api/bots/:id/messages` → `enqueue()` in `agent/loop.ts` → `streamChatCompletion()` in `agent/llm.ts` → `updateRow()` → `hub.emit()` → `GET /api/events` (SSE) → `store.ts` → `Transcript.tsx`.
- **Tool Approval:** Mutating Composio tool calls pause `runTurn()`, save `pending_turns`, post an `approval` card, and resume when `POST /api/approvals/:id` is called.
- **Live Desktop:** `ComputerViewer.tsx` (`noVNC`) → WebSocket `/api/bots/:id/screen` → `vnc.ts` (server-side RFB auth) → Orgo VM.

---

## 8. How to Start Development
1. Run `npm run typecheck` and `npm run build` to verify your baseline.
2. Start the server (`npm start` or `npm run dev -w server`) and frontend (`npm run dev -w web`).
3. Open `http://localhost:5173` and sign in with the local email form (`DEV_LOGIN=1`).
4. Pick a small task: e.g., inspect `server/src/agent/tools.ts` to see how tools are defined, or `web/src/components/ChatView.tsx` to see how transcripts render.
