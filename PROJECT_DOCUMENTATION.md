# Orgo Teammates — Complete Project Documentation

> **Audience:** New developers, contributors, and technical reviewers onboarding onto **Orgo Teammates**.
> **Scope:** Grounded strictly in the existing source code of this repository (`server/`, `web/`, `docs/`, `tests/`, and root configuration files).

---

## 1. Project Overview

### What is this project?
**Orgo Teammates** is an open-source, self-hosted web application and AI agent runtime where users create and manage AI teammates called **Bots**. Each Bot has its own personality, instructions, durable memory, scheduled routines, connected third-party apps, and its own live Linux desktop screen.

### What problem does it solve?
Standard AI chatbots only reply with text in a single chat window. They cannot:
- Operate a real web browser or Linux desktop on their own.
- Maintain separate personalities, memories, and roles across a team of assistants.
- Pause safely for human approval before taking sensitive external actions (like sending an email or modifying a repository).
- Run scheduled background work or react to external app events automatically.

Orgo Teammates solves this by combining an LLM agent loop, cloud Linux computers, OAuth app integrations, approval gates, and a real-time chat + desktop-viewing UI into one cohesive system.

### Why was it developed & who are its intended users?
It was developed as an open-source, self-hosted AI teammate platform built on public APIs. Its intended users are:
- **Developers and power users** who want to run their own AI teammates using their own API keys and local SQLite storage.
- **Individuals and small teams** who want AI assistants that can browse websites, run shell commands, manage files, connect to SaaS apps, collaborate in group chats, and talk over voice.

### Major Objectives & Key Features
1. **Multi-Bot Team Management:** Create multiple Bots with custom names, roles, instructions, thinking effort levels, avatars, and voice settings. Designate one Bot as the primary point of contact.
2. **Cloud Linux Computers (Orgo):** Each user gets an Orgo Linux VM with up to 4 concurrent Bot desktop screens (X11 displays), Chrome, and a root shell. Users can watch live or take control via an embedded noVNC viewer.
3. **Connected Apps (Composio):** Connect 1,000+ third-party apps (Gmail, Slack, GitHub, etc.). Read-only actions execute automatically; write/mutating actions pause for human approval (**Allow**, **Always allow**, or **Don't allow**).
4. **Team Collaboration:** Bots can message each other (`send_to_bot`), spawn hidden child subagents (`spawn_subagent`), and participate in multi-Bot group chats (`kind='room'`) using `@mentions`.
5. **Memory & Compaction:** Bots store explicit memories (`remember` / `recall`), automatically extract durable facts when chats go idle, and compact long conversation histories.
6. **Routines, Event Triggers & Check-ins:** Schedule recurring cron jobs, react to Composio app events, and receive proactive check-ins from the primary Bot.
7. **Voice Support (Optional):** Supports realtime voice calls, TTS previews, and speech-to-text dictation when `XAI_API_KEY` is configured.

### Beginner Summary
In one paragraph: **Orgo Teammates** is a React web app connected to a Node.js backend. When you send a message to a Bot, the backend loads that Bot's system prompt, memories, skills, and chat history from a local SQLite database, streams a response from **NVIDIA NIM** (with a fallback model on NVIDIA NIM), runs any requested computer, shell, memory, or Composio app tools, pauses for your approval on sensitive actions, and streams every update back to your browser in real time over Server-Sent Events (SSE).

### Real-World Example
1. You sign in and create a Bot named **"Researcher"** with instructions to monitor competitor updates.
2. You ask Researcher: *"Check example.com in Chrome, save a summary report to my Library, and email it to me every Monday at 9 AM."*
3. Researcher wakes your Orgo Linux VM, opens Chrome on its own desktop screen, takes screenshots, writes the report with `save_file` (which appears in the **Library** tab), creates a cron routine with `create_routine`, and pauses with an **Approval Card** before sending the email via Composio Gmail.

---

## 2. Technology Stack

| Technology | Purpose | Where It Is Used | Why It Is Used |
|---|---|---|---|
| **React 18** | Frontend UI framework | `web/src/` | Component-based reactive UI for chat, modals, settings, and viewers |
| **TypeScript** | Static typing | `server/src/`, `web/src/` | Shared API types (`server/src/types.ts` imported as `@shared/types`) and compile-time safety |
| **Vite 8** | Frontend bundler & dev server | `web/vite.config.ts` | Fast HMR in development, `/api` proxy, and ES2022 production builds |
| **Zustand 5** | Frontend state management | `web/src/store.ts`, `web/src/configStore.ts` | Lightweight reactive store for bots, transcripts, live state, and modals |
| **@novnc/novnc** | Browser VNC client | `web/src/components/ComputerViewer.tsx` | Renders the remote Linux desktop in the browser over WebSockets |
| **react-markdown + remark-gfm** | Markdown rendering | `web/src/components/Markdown.tsx` | Renders formatted Bot replies, tables, and code blocks |
| **lucide-react** | UI icons | `web/src/components/` | Consistent vector icons across the UI |
| **Node.js (>=22)** | Backend runtime | `server/` | Runs the HTTP/SSE/WebSocket server and native `--env-file` support |
| **Hono** | Backend web framework | `server/src/index.ts`, `routes*.ts` | Lightweight, fast routing, CSRF middleware, cookie helpers, and SSE streaming |
| **better-sqlite3** | Embedded SQLite database | `server/src/db.ts` | Synchronous, fast local persistence in WAL mode (`data/teammates.db`) |
| **openai** (SDK) | LLM API client | `server/src/agent/llm.ts` | Talks to NVIDIA NIM's OpenAI-compatible `/v1/chat/completions` endpoint |
| **ws** | WebSocket server | `server/src/vnc.ts` | Relays VNC RFB traffic between noVNC in the browser and Orgo websockify |
| **croner** | Cron job scheduler | `server/src/routines.ts` | Schedules timezone-aware recurring Bot routines |
| **@composio/core** | App integrations & OAuth | `server/src/composio.ts`, `triggers.ts` | Google sign-in, 1,000+ app connectors, tool execution, and event triggers |
| **Orgo REST API** | Cloud Linux VMs & screens | `server/src/orgo.ts`, `computer.ts` | Provisions VMs, manages up to 4 screens, executes mouse/keyboard/bash actions |
| **Docker** | Containerization | `Dockerfile`, `.dockerignore` | Packages Node 22, native `better-sqlite3` build tools, `web/dist`, and `server/dist` |
| **Playwright** | End-to-end testing | `tests/e2e.mjs`, `tests/voice-call.mjs` | Automated browser and voice integration scripts |

### Unfamiliar Technologies Explained Simply
- **Server-Sent Events (SSE):** A one-way HTTP connection kept open by the server (`GET /api/events`) so the backend can push live updates (streaming text, tool progress, computer status) to the browser without the browser polling repeatedly.
- **noVNC / RFB:** VNC is a remote-desktop protocol (RFB). `noVNC` is a JavaScript client that draws the remote Linux screen onto an HTML `<canvas>` using WebSockets.
- **SQLite WAL Mode:** Write-Ahead Logging lets SQLite handle concurrent reads while writing, making local database access fast and reliable.

---

## 3. Complete Project Structure

```text
orgo-teammates-main/
├── .dockerignore                  # Excludes node_modules, .env, data/, dist/ from Docker builds
├── .env.example                   # Template for required & optional environment variables
├── Dockerfile                     # Production Docker image (builds web + server, runs npm start)
├── package.json                   # Monorepo workspaces ("server", "web") and top-level scripts
├── README.md                      # Project introduction and quick start
├── SECURITY.md                    # Security model, exposure rules, and deployment checklist
├── docs/
│   ├── ARCHITECTURE.md            # High-level architecture and tuning knobs
│   ├── orgo-builder-guide.md      # Orgo API integration notes
│   └── xai-and-composio.md        # Legacy xAI + Composio integration notes
├── server/
│   ├── package.json               # Server dependencies & scripts (dev, build, start, typecheck)
│   ├── tsconfig.json              # TypeScript config for Node ESM output (dist/)
│   └── src/
│       ├── index.ts               # Server entry point: Hono app, CSRF, static serving, VNC, schedulers
│       ├── env.ts                 # Environment variable loader & validation
│       ├── types.ts               # Shared TypeScript contracts (also imported by web as @shared/types)
│       ├── db.ts                  # SQLite connection (WAL mode) & core table schemas
│       ├── db-config.ts           # Idempotent schema migrations for skills, memories, compactions
│       ├── store.ts               # Data access helpers, transcript row CRUD, live state, SSE emission
│       ├── routes.ts              # Auth, SSE, bots, messages, approvals, routines, tasks, computer, apps
│       ├── routes-config.ts       # Bot settings, skills, memory maintenance, library files, screen reset
│       ├── routes-proactive.ts    # /api/checkins endpoints
│       ├── routes-rooms.ts        # /api/rooms group chat endpoints
│       ├── composio.ts            # Composio SDK wrapper (catalog, sessions, connect, execute, Google auth)
│       ├── orgo.ts                # Orgo REST API client (VMs, screens, screenshot, bash, mouse/key)
│       ├── computer.ts            # VM lifecycle, LRU screen leasing (max 4), profile/library paths
│       ├── vnc.ts                 # WebSocket VNC relay with server-side auth & watch-mode filtering
│       ├── idle.ts                # Idle VM hibernation watcher (default 20 min)
│       ├── routines.ts            # Croner scheduler for recurring routines
│       ├── proactive.ts           # Primary Bot scheduled check-in ticker
│       ├── triggers.ts            # Composio realtime event trigger subscription
│       ├── voice.ts               # Optional xAI Realtime Voice, TTS, STT + call summarization
│       ├── lib/
│       │   ├── auth.ts            # Cookie session management & requireUser middleware
│       │   ├── des.ts             # VNC DES challenge-response encryption + self-test
│       │   ├── hub.ts             # In-memory per-user SSE pub/sub event bus
│       │   └── ids.ts             # Prefixed ID generator & SHA-256 helper
│       └── agent/
│           ├── llm.ts             # NVIDIA NIM OpenAI-compatible Chat Completions + fallback client
│           ├── loop.ts            # Per-bot serial queue, streaming turn loop, tool/approval handling
│           ├── tools.ts           # 30 built-in tools + Composio tool runner + approval policy engine
│           ├── prompt.ts          # Dynamic system prompt builder (team, memories, skills, routines)
│           ├── history.ts         # Repairs orphaned tool calls in llm_items
│           ├── memory.ts          # Summary compaction & idle memory consolidation
│           ├── subagents.ts       # Hidden child Bots (up to 4 per parent)
│           └── rooms.ts           # Group chat routing (@mentions & post_to_group)
├── web/
│   ├── index.html                 # HTML shell
│   ├── package.json               # Frontend dependencies & Vite scripts
│   ├── tsconfig.json              # TypeScript config with @shared/* path alias
│   ├── vite.config.ts             # Vite config, @shared alias, /api proxy (with WS)
│   └── src/
│       ├── main.tsx               # React root mount + CSS imports
│       ├── App.tsx                # Auth gate (<SignIn /> vs <Shell />), global shortcuts, OAuth listener
│       ├── store.ts               # Main Zustand store (auth, bots, transcripts, SSE events, modals)
│       ├── configStore.ts         # Zustand store for settings/tasks UI layer
│       ├── avatar/                # Procedural SVG Bot avatars (BotAvatar.tsx, shapes.ts)
│       ├── components/            # Core UI: Sidebar, ChatView, Transcript, Composer, DetailsPanel, ComputerViewer, etc.
│       │   ├── cards/Cards.tsx    # Interactive transcript cards (Approval, Question, Connect, Draft)
│       │   ├── config/            # Settings & Library views (ConfigLayer, BotSettingsModal, AppSettings, TasksView, LibraryTab)
│       │   └── modals/            # CreateBotModal, CreateGroupModal, ConnectAppsModal, SearchModal
│       ├── lib/                   # api.ts, configApi.ts, events.ts, colors.ts, prefs.ts, phrases.ts, time.ts
│       ├── voice/                 # WebRTC/WebSocket xAI realtime voice client, audio worklet, dictation
│       └── styles/                # Modular CSS files (tokens, base, shell, chat, cards, config, details, modals, viewer, voice)
└── tests/
    ├── e2e.mjs                    # Playwright end-to-end integration test suite
    └── voice-call.mjs             # Playwright two-way voice test harness
```

### Which Files Should a New Developer Understand First?
1. [`server/src/types.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/types.ts) — Defines the exact data structures shared between backend and frontend.
2. [`server/src/index.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/index.ts) — Shows how the server boots, mounts routes, serves `web/dist`, and starts background services.
3. [`server/src/agent/loop.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/agent/loop.ts) — Core AI execution loop.
4. [`web/src/App.tsx`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/App.tsx) and [`web/src/store.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/store.ts) — Frontend entry point and state/SSE synchronization.

---

## 4. System Architecture

Orgo Teammates uses a **single-backend, single-SPA** architecture:
- The **Frontend (`web/`)** communicates with the **Backend (`server/`)** over HTTP JSON (`/api/*`), Server-Sent Events (`/api/events`), and WebSockets (`/api/bots/:id/screen`).
- In production, the Hono server in `server/src/index.ts` also serves the built static frontend from `web/dist/`.

```mermaid
flowchart TD
    U["User (Browser)"] --> FE["React + Zustand Frontend (web/)"]
    FE -->|"HTTP JSON (/api/*)"| API["Hono API Server (server/src/routes*.ts)"]
    FE -->|"SSE Stream (GET /api/events)"| HUB["Event Hub (server/src/lib/hub.ts)"]
    FE -->|"WebSocket RFB (/api/bots/:id/screen)"| VNC["VNC Relay (server/src/vnc.ts)"]

    API --> AUTH["Cookie Auth & CSRF (lib/auth.ts)"]
    API --> LOOP["Agent Loop (agent/loop.ts)"]
    API --> DB[("SQLite WAL (data/teammates.db)")]

    LOOP -->|"Chat Completions (Stream)"| LLM["NVIDIA NIM API (agent/llm.ts)"]
    LOOP --> TOOLS["Tool Runner (agent/tools.ts)"]
    TOOLS --> ORGO["Orgo Cloud Computers (orgo.ts / computer.ts)"]
    TOOLS --> COMP["Composio Apps & OAuth (composio.ts)"]
    VNC -->|"Authenticated RFB"| ORGO

    HUB -->|"Pushes row/live/roster/computer events"| FE
    SCHED["Schedulers: croner, triggers, proactive, idle, memory"] --> LOOP
    SCHED --> DB
```

---

## 5. Frontend Architecture

### How the Frontend Works
- **Entry Point:** [`web/src/main.tsx`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/main.tsx) imports global CSS stylesheets and renders `<App />`.
- **Routing / Views:** There is no URL router (`react-router` is not used). Navigation is state-driven via Zustand (`useStore` for `selectedBotId`, `modal`, `viewerOpen`, and `useConfigUI` for `view: 'chat' | 'tasks'`, Bot settings modal, and App settings modal).
- **State Management:**
  - [`web/src/store.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/store.ts) holds `user`, `bots`, `live` (per-Bot running/activity state), `transcripts` (keyed by `botId` and `seq`), `routines`, `computer` status, and UI flags.
  - [`web/src/configStore.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/configStore.ts) manages the configuration UI state (Tasks view, Bot settings tabs, App settings).
- **Real-time Sync:** [`web/src/lib/events.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/lib/events.ts) opens a single `EventSource('/api/events')` and dispatches incoming `ServerEvent` payloads to `useStore.getState().handleEvent(ev)`, upserting rows by `seq` and `updatedSeq`.
- **Styling:** Modular plain CSS files in `web/src/styles/` using CSS custom properties (`tokens.css`).

| Component / Module | File Location | Responsibility | Connected Components |
|---|---|---|---|
| `App` / `Shell` | `web/src/App.tsx` | Auth check, `<SignIn />` vs `<Shell />`, global keyboard shortcuts, OAuth popup listener | `Sidebar`, `ChatView`, `TasksView`, `DetailsPanel`, Modals, `ComputerViewer`, `ConfigLayer` |
| `SignIn` | `web/src/components/SignIn.tsx` | Google OAuth button and local `DEV_LOGIN` email form | `api.devLogin`, `/api/auth/google/start` |
| `Sidebar` | `web/src/components/Sidebar.tsx` | Bot & group roster, unread badges, live indicators, navigation | `BotAvatar`, `CreateBotModal`, `CreateGroupModal`, `SearchModal` |
| `ChatView` | `web/src/components/ChatView.tsx` | Active Bot/room header, voice call bar, transcript list, message composer | `Transcript`, `Composer`, `VoiceCallBar`, `MembersCard` |
| `Transcript` | `web/src/components/Transcript.tsx` | Renders `message`, `tool-call`, `card`, `event`, and `notice` rows | `Markdown`, `ActivityLine`, `Cards` |
| `Cards` | `web/src/components/cards/Cards.tsx` | Interactive UI for `approval`, `question`, `connect`, and `draft` cards | `api.approve`, `api.answer`, `api.dismiss`, `ToolkitLogo` |
| `DetailsPanel` | `web/src/components/DetailsPanel.tsx` | Right-hand panel for computer preview, activity/tasks, routines, and files | `ComputerViewer`, `LibraryTab`, `BotSettingsModal` |
| `ComputerViewer` | `web/src/components/ComputerViewer.tsx` | Fullscreen `@novnc/novnc` RFB viewer with Watch vs. Take Control modes | `ws(s)://<host>/api/bots/:id/screen` |
| `ConfigLayer` | `web/src/components/config/ConfigLayer.tsx` | Renders `BotSettingsModal` and `AppSettings` overlays | `BotSettingsModal`, `AppSettings`, `LibraryTab` |

```mermaid
flowchart TD
    Main["main.tsx"] --> App["App.tsx"]
    App -->|"Not authenticated"| SignIn["SignIn.tsx"]
    App -->|"Authenticated"| Shell["Shell (App.tsx)"]
    Shell --> Sidebar["Sidebar.tsx"]
    Shell --> MainArea["ChatView.tsx or TasksView.tsx"]
    Shell --> Details["DetailsPanel.tsx (optional)"]
    Shell --> Modals["CreateBot / CreateGroup / Search / ConnectApps"]
    Shell --> Viewer["ComputerViewer.tsx (noVNC)"]
    Shell --> Config["ConfigLayer.tsx (Bot & App Settings)"]
    MainArea --> Transcript["Transcript.tsx"]
    MainArea --> Composer["Composer.tsx"]
    MainArea --> VoiceBar["VoiceCallBar.tsx"]
    Transcript --> Cards["Cards.tsx (Approval / Question / Connect / Draft)"]
```

---

## 6. Backend Architecture

### Server Initialization (`server/src/index.ts`)
1. Runs `desSelfTest()` to verify VNC DES challenge-response encryption works.
2. Runs schema extensions `initSubagents()` and `initRooms()`.
3. Creates the Hono app, applies `csrf({ origin: env.trustedOrigins })` to `/api/*`, mounts `/api/health`, `/api/checkins`, `/api/rooms`, `api` (`routes.ts`), and `configApi` (`routes-config.ts`).
4. If `web/dist/` exists, serves static assets and falls back to `index.html`.
5. Starts the HTTP server on `env.host:env.port` and attaches the WebSocket VNC relay (`attachVncRelay`).
6. Unless `TEAMMATES_NO_SCHEDULER=1`, initializes `initRoutines`, `initTriggers`, and `initProactive`.
7. Starts `startIdleWatcher()` and `startMemoryConsolidation()`.

| Backend Module | File Location | Responsibility |
|---|---|---|
| Entry Point | `server/src/index.ts` | Hono setup, CSRF, static serving, VNC attach, background job startup |
| Environment | `server/src/env.ts` | Loads & validates `.env` / `process.env` variables and `TEAMMATES_*` / `GROKBOT_*` knobs |
| Auth & Sessions | `server/src/lib/auth.ts` | Cookie sessions (`teammates_session`), `requireUser` middleware |
| Event Hub | `server/src/lib/hub.ts` | In-memory per-user pub/sub feeding SSE connections |
| Database & Store | `server/src/db.ts`, `db-config.ts`, `store.ts` | SQLite setup, migrations, transcript row versioning, live state tracking |
| Routes | `server/src/routes.ts`, `routes-config.ts`, `routes-proactive.ts`, `routes-rooms.ts` | REST + SSE API endpoints |
| Agent Runtime | `server/src/agent/loop.ts`, `llm.ts`, `tools.ts`, `prompt.ts`, `history.ts`, `memory.ts` | Serial per-bot queue, LLM streaming, tool execution, approvals, memory |
| Multi-Bot | `server/src/agent/subagents.ts`, `rooms.ts` | Hidden child subagents and group chat `@mention` dispatching |
| Computers & VNC | `server/src/orgo.ts`, `computer.ts`, `vnc.ts`, `idle.ts` | Orgo VM lifecycle, LRU screen leasing, VNC WebSocket relay, idle suspension |
| Apps & Scheduling | `server/src/composio.ts`, `triggers.ts`, `routines.ts`, `proactive.ts` | Composio connectors, realtime event triggers, cron routines, check-ins |
| Voice | `server/src/voice.ts` | Call summarization (via `llm.ts`) + optional xAI Realtime/TTS/STT proxy |

```mermaid
flowchart LR
    Req["HTTP Request (/api/*)"] --> CSRF["Hono CSRF Middleware"]
    CSRF --> Auth{"Public route?"}
    Auth -->|"/api/health, /api/auth/*, /api/apps/callback"| Handler["Route Handler"]
    Auth -->|"Protected"| RequireUser["requireUser (Cookie -> auth_sessions)"]
    RequireUser -->|"401"| Reject["401 Unauthenticated"]
    RequireUser -->|"Valid User"| Handler
    Handler --> Store["SQLite (db.ts / store.ts)"]
    Handler --> Queue["enqueue() (agent/loop.ts)"]
    Handler --> Hub["hub.emit() -> SSE Clients"]
```

---

## 7. Database Architecture

### Database Engine & Connection
- **Database:** SQLite (`better-sqlite3`) stored at `env.dbPath` (default `data/teammates.db`, with automatic fallback to legacy `data/grokbot.db` if present).
- **Pragmas:** `journal_mode = WAL` and `foreign_keys = ON`.
- **Schema Management:** Core tables are created in `server/src/db.ts`; additive columns and tables are applied idempotently in `server/src/db-config.ts`, `agent/subagents.ts`, `agent/rooms.ts`, `proactive.ts`, and `triggers.ts`.

### Key Tables
- `users`: User accounts (`id`, `email`, `name`, `avatar_url`).
- `auth_sessions`: Active cookie tokens with `expires_at` (30-day TTL).
- `login_attempts`: Short-lived Google OAuth state binding (`provisional_user_id`, `connected_account_id`).
- `bots`: Bots, subagents (`parent_bot_id`, `hidden=1`), and group rooms (`kind='room'`, `members`). Tracks `generation` (conversation reset counter), `next_seq`, `rev`, `unread`, and voice settings.
- `rows`: UI transcript rows (`(bot_id, generation, seq)` PK) with `updated_seq`, `kind`, and JSON `body`.
- `llm_items`: Raw model conversation history items stored separately from UI rows (`store: false` pattern).
- `pending_turns` & `approvals` & `policies`: Paused tool-call batches awaiting user approval, and remembered `always_allow` tool policies.
- `computers` & `screens`: Per-user Orgo VM state and per-Bot screen leases (max 4 active screens).
- `routines`, `tasks`, `memories`, `skills`, `memory_jobs`, `compactions`, `proactivity`, `composio_sessions`: Automation, Bot knowledge, and integration state.

```mermaid
erDiagram
    users ||--o{ auth_sessions : has
    users ||--o| computers : owns
    users ||--o| composio_sessions : has
    users ||--o{ policies : sets
    users ||--o{ bots : owns

    bots ||--o{ rows : contains
    bots ||--o{ llm_items : stores
    bots ||--o| pending_turns : pauses
    bots ||--o{ approvals : requests
    bots ||--o{ routines : runs
    bots ||--o{ tasks : tracks
    bots ||--o{ memories : remembers
    bots ||--o{ skills : uses
    bots ||--o| screens : leases
    bots ||--o| memory_jobs : consolidates
    bots ||--o{ compactions : logs
```

---

## 8. Complete Application Workflows

### Workflow 1: User Chat & AI Agent Turn (with Tool Calling & Approvals)
1. **Trigger:** User types a message in `Composer.tsx` and submits.
2. **Frontend:** Calls `api.send(botId, text)` (`POST /api/bots/:id/messages`).
3. **Backend Route (`routes.ts`):** Verifies bot ownership, appends the user `message` row to `rows`, and calls `enqueue(botId, { type: 'user', text })` (or `dispatchRoomMessage` if `kind === 'room'`).
4. **Agent Loop (`agent/loop.ts`):**
   - Runs inside the Bot's per-Bot serial queue (`queues` map) so turns never race.
   - Calls `maybeCompact()` (`agent/memory.ts`), repairs orphaned tool calls (`repairHistory()`), and builds the system prompt (`systemPrompt()`).
   - Calls `streamChatCompletion()` (`agent/llm.ts`) against **NVIDIA NIM** (`nvidia/nemotron-3.5-super-vl-120b-a12b`, falling back to `nvidia/nemotron-3.5-lightning-30b-a3b` on error).
   - Streams text deltas into a `message` row via `updateRow()`, which emits `row` events over `hub` → SSE → `Transcript.tsx`.
5. **Tool Execution & Approval Gate:**
   - If the model returns `tool_calls`, `processCalls()` checks `policyFor(userId, name, args)`.
   - Built-in computer/shell/memory tools and read-only Composio tools run automatically.
   - Mutating Composio tools (or unknown batches) create an `approval` card row, insert into `approvals` and `pending_turns`, and pause the turn (`waiting_for_you`).
   - When the user clicks **Allow** / **Always allow** / **Don't allow** in `Cards.tsx`, `POST /api/approvals/:id` resolves the approval and enqueues `{ type: 'resume' }`.

```mermaid
flowchart TD
    A["User sends message (Composer.tsx)"] --> B["POST /api/bots/:id/messages"]
    B --> C["Append user row + enqueue(botId)"]
    C --> D["runTurn: compact + repairHistory + systemPrompt"]
    D --> E["streamChatCompletion (NVIDIA NIM + fallback)"]
    E -->|"Text deltas"| F["updateRow() -> hub.emit() -> SSE -> UI"]
    E -->|"Tool calls"| G{"policyFor()"}
    G -->|"allow"| H["Execute tool -> append function_call_output -> loop"]
    G -->|"ask"| I["Post Approval Card + save pending_turns + pause"]
    I -->|"User clicks Allow/Deny"| J["POST /api/approvals/:id -> enqueue(resume)"]
    J --> H
    E -->|"No tool calls"| K["Turn complete -> setLive(idle)"]
```

### Workflow 2: Computer Use & Live Desktop Viewer (noVNC)
1. **Trigger:** A Bot calls `computer_screenshot`, `open_browser`, `shell`, etc., OR the user opens `ComputerViewer.tsx`.
2. **Backend (`computer.ts` & `orgo.ts`):**
   - `ensureComputer(userId)` creates or wakes the user's Orgo Linux VM (up to 4 screens leased LRU per VM).
   - Tool calls execute via Orgo's REST API (`screenshot`, `click`, `type`, `bash`, etc.).
3. **Live Viewer (`vnc.ts` & `ComputerViewer.tsx`):**
   - Browser opens `ws(s)://<host>/api/bots/:id/screen?mode=watch|control`.
   - Server verifies the user's session cookie, fetches the VM's VNC password from Orgo, completes upstream RFB auth (`vncAuthResponse` in `lib/des.ts`), and offers an unauthenticated RFB stream to `noVNC`.
   - In `watch` mode, `WatchFilter` drops keyboard, pointer, and clipboard packets server-side.
   - `idle.ts` tracks open viewers and suspends the VM after 20 minutes of inactivity.

```mermaid
flowchart LR
    B["ComputerViewer.tsx (noVNC)"] -->|"WS /api/bots/:id/screen"| V["vnc.ts"]
    V -->|"Verify cookie + lease screen"| C["computer.ts"]
    V -->|"Fetch VNC password + RFB auth"| O["Orgo Websockify / VM"]
    V -->|"Watch mode: drop input events"| O
    V -->|"Notify viewerOpened/Closed"| I["idle.ts (20m auto-suspend)"]
```

### Workflow 3: Scheduled Routines, Event Triggers & Check-ins
- **Cron Routines (`routines.ts`):** `croner` triggers `runRoutine(id)` on schedule, appending a `routine-run` event row and calling `enqueue(botId, { type: 'routine', ... })`.
- **Event Routines (`triggers.ts`):** Subscribes to `composio.triggers.subscribe(...)` over a persistent connection. Matching events enqueue a routine turn with the third-party payload wrapped as untrusted data.
- **Proactive Check-ins (`proactive.ts`):** Every 60s, checks `proactivity` table for users whose local time matches a configured slot, waking the primary Bot.

---

## 9. API Documentation

All `/api/*` routes (except `/api/health`, `/api/auth/*`, and `/api/apps/callback`) require a valid session cookie (`requireUser`). State-changing `/api/*` routes are protected by Hono's `csrf` middleware.

### Auth & Health
| Method | Endpoint | Purpose | Request Body | Response | Auth |
|---|---|---|---|---|---|
| `GET` | `/api/health` | Server health & active model | — | `{ ok, model }` | Public |
| `GET` | `/api/auth/me` | Current user & devLogin flag | — | `{ user, devLogin }` | Public |
| `GET` | `/api/auth/google/start` | Starts Composio Gmail OAuth | — | Redirect to Google/Composio | Public |
| `GET` | `/api/auth/google/callback` | Completes OAuth & sets cookie | Query: `attempt`, `status` | Redirect to `APP_URL` | Public |
| `POST` | `/api/auth/dev` | Local passwordless login | `{ email, name? }` | `{ ok: true }` | Public (`DEV_LOGIN=1` on localhost) |
| `POST` | `/api/auth/logout` | Clears session cookie | — | `{ ok: true }` | Public |

### Realtime, Bots & Conversations
| Method | Endpoint | Purpose | Request Body | Response | Auth |
|---|---|---|---|---|---|
| `GET` | `/api/events` | Per-user SSE event stream | — | `text/event-stream` | Required |
| `GET` | `/api/bots` | List user's Bots & live state | — | `{ bots, live }` | Required |
| `POST` | `/api/bots` | Create a new Bot | `{ name, avatarShape, avatarColor, mode }` | `{ bot }` | Required |
| `PATCH` | `/api/bots/:id` | Update Bot settings | Partial Bot fields | `{ bot }` | Required |
| `DELETE` | `/api/bots/:id` | Delete a Bot & unschedule routines | — | `{ ok: true }` | Required |
| `POST` | `/api/bots/:id/primary` | Set Bot as primary | — | `{ ok: true }` | Required |
| `POST` | `/api/bots/:id/read` | Mark Bot transcript read | — | `{ ok: true }` | Required |
| `GET` | `/api/bots/:id/rows` | Load transcript rows | Query: `beforeSeq`, `limit` | `{ generation, rows }` | Required |
| `POST` | `/api/bots/:id/messages` | Send message to Bot or room | `{ text }` | `{ row }` | Required |
| `POST` | `/api/bots/:id/interrupt` | Abort active Bot turn | — | `{ ok: true }` | Required |
| `POST` | `/api/bots/:id/fresh` | Increment `generation` (new chat) | — | `{ ok: true }` | Required |
| `POST` | `/api/approvals/:id` | Resolve pending tool approval | `{ decision: 'allow'\|'always'\|'deny' }` | `{ ok: true }` | Required |
| `POST` | `/api/bots/:id/cards/:seq/answer` | Answer a question card | `{ answer }` | `{ ok: true }` | Required |
| `POST` | `/api/bots/:id/cards/:seq/dismiss` | Dismiss/skip a card | — | `{ ok: true }` | Required |

### Config, Skills, Memory, Library, Rooms, Check-ins, Computer, Apps & Voice
| Method | Endpoint | Purpose | Auth |
|---|---|---|---|
| `GET` | `/api/bots/:id/settings` | Bundle of memories, skills, routines, tasks, compaction stats | Required |
| `GET/POST` | `/api/bots/:id/skills` | List or create Bot skills | Required |
| `PATCH/DELETE` | `/api/skills/:id` | Update or delete a skill | Required |
| `POST` | `/api/bots/:id/memories/consolidate` | Run memory consolidation immediately | Required |
| `POST` | `/api/bots/:id/compact` | Compact `llm_items` history (`?force=1`) | Required |
| `GET/DELETE` | `/api/bots/:id/memories`, `/api/memories/:id` | List or delete memories | Required |
| `GET/POST` | `/api/bots/:id/files`, `/api/bots/:id/files/download` | List Library files or export download URL | Required |
| `GET/PATCH/POST/DELETE` | `/api/bots/:id/routines`, `/api/routines/:id`, `/api/routines/:id/run` | Manage and trigger routines | Required |
| `GET` | `/api/tasks`, `/api/bots/:id/tasks` | List tasks | Required |
| `GET/PUT` | `/api/checkins`, `POST /api/checkins/now` | Configure or trigger primary Bot check-ins | Required |
| `GET/POST/PUT` | `/api/rooms`, `/api/rooms/:id/members` | Create group chats and manage members | Required |
| `GET/POST` | `/api/computer`, `/api/computer/details`, `/api/computer/ensure`, `/api/computer/suspend` | VM status, screen leases, wake, suspend | Required |
| `GET/POST` | `/api/bots/:id/screenshot`, `/api/bots/:id/screen/reset` | Fetch screenshot or reset Bot's Chrome/screen | Required |
| `GET/POST/DELETE` | `/api/apps`, `/api/apps/:slug/connect`, `/api/apps/:slug`, `GET /api/apps/callback` | Composio app marketplace & OAuth connections | Required (except callback) |
| `GET/DELETE` | `/api/policies`, `/api/policies/:tool` | View or revoke `always_allow` tool policies | Required |
| `GET/POST` | `/api/voice/options`, `/api/voice/session`, `/api/voice/preview`, `/api/voice/stt`, `/api/voice/calls` | Voice options, realtime session minting, TTS/STT, call logging | Required |

---

## 10. Authentication & Authorization

- **Session Storage:** `auth_sessions` table stores random tokens with a 30-day expiry. Stored in an `HttpOnly`, `SameSite=Lax` cookie (`teammates_session`, with legacy `grokbot_session` accepted). `Secure` is enabled when `SERVER_URL` starts with `https://`.
- **Google Sign-In (`composio.ts` + `routes.ts`):**
  1. `GET /api/auth/google/start` creates a `login_attempts` row and a `login_attempt` cookie, then redirects to Composio's Gmail OAuth flow.
  2. `GET /api/auth/google/callback` verifies the cookie matches `attempt`, calls `googleProfile(caId, attempt.provisional_user_id)` (trying Gmail profile, then Google `oauth2/v2/userinfo`), and calls `findOrCreateUser()`.
- **Account Creation Control (`mayCreateAccount`):**
  - Existing users can always sign in.
  - New users are allowed if `SERVER_URL` is localhost (`openSignup`), OR if their email matches `ALLOWED_EMAILS` (supports exact emails, `@domain`, or `*` wildcard).
- **Dev Login:** `POST /api/auth/dev` only works when `DEV_LOGIN=1` **and** both `HOST` and `SERVER_URL` are loopback/localhost.
- **Authorization:** Every protected route checks `requireUser` and scopes queries by `user_id` (e.g., `ownBot(userId, botId)`).

```mermaid
flowchart TD
    A["User opens App"] --> B["GET /api/auth/me"]
    B -->|"user != null"| C["Render Shell"]
    B -->|"user == null"| D["Render SignIn"]
    D -->|"Google"| E["GET /api/auth/google/start -> Composio OAuth"]
    E --> F["GET /api/auth/google/callback"]
    F --> G{"mayCreateAccount(email)?"}
    G -->|"Yes"| H["createSession() -> Set teammates_session cookie"]
    G -->|"No"| I["Redirect /?login=failed"]
    D -->|"Local Dev Email"| J["POST /api/auth/dev"]
    J --> G
```

---

## 11. External Services & Integrations

1. **NVIDIA NIM (`server/src/agent/llm.ts`)**
   - **Purpose:** Primary and fallback LLM inference (streaming chat completions + tool calling, compaction summaries, memory consolidation, voice call summaries).
   - **SDK/Endpoint:** `openai` SDK pointed at `https://integrate.api.nvidia.com/v1`.
   - **Env Vars:** `NVIDIA_API_KEY`, `NVIDIA_BASE_URL`, `NVIDIA_MODEL`, `NVIDIA_FALLBACK_MODEL`.
2. **Orgo (`server/src/orgo.ts`, `computer.ts`, `vnc.ts`)**
   - **Purpose:** Cloud Linux VMs, multi-screen X11 displays, desktop GUI actions, bash execution, file export, and VNC websockify.
   - **API:** Direct `fetch` calls to `https://www.orgo.ai/api` + WebSocket VNC relay.
   - **Env Vars:** `ORGO_API_KEY`, `ORGO_WORKSPACE_ID`, `ORGO_RAM_GB`, `ORGO_CPU`, `ORGO_RESOLUTION`.
3. **Composio (`server/src/composio.ts`, `triggers.ts`)**
   - **Purpose:** Google sign-in, 1,000+ OAuth app connectors, tool discovery/execution, and realtime event triggers.
   - **SDK:** `@composio/core` (with OpenAI tool formatting).
   - **Env Vars:** `COMPOSIO_API_KEY`.
4. **xAI Voice API (`server/src/voice.ts`) — Optional**
   - **Purpose:** Realtime voice calls (`wss://api.x.ai/v1/realtime`), TTS previews (`/tts`), and STT dictation (`/stt`).
   - **Env Vars:** `XAI_API_KEY`, `XAI_VOICE_MODEL`, `XAI_STT_MODEL`. Without `XAI_API_KEY`, voice endpoints return HTTP `503`.

---

## 12. Environment Variables & Configuration

| Variable | Purpose | Required / Optional | Used In |
|---|---|---|---|
| `NVIDIA_API_KEY` | NVIDIA NIM API key | Required | `server/src/env.ts`, `agent/llm.ts` |
| `NVIDIA_BASE_URL` | NVIDIA NIM base URL (default `https://integrate.api.nvidia.com/v1`) | Optional | `server/src/env.ts` |
| `NVIDIA_MODEL` | Primary model ID (default `nvidia/nemotron-3.5-super-vl-120b-a12b`) | Optional | `server/src/env.ts`, `index.ts` |
| `NVIDIA_FALLBACK_MODEL` | Fallback model ID (default `nvidia/nemotron-3.5-lightning-30b-a3b`) | Optional | `server/src/env.ts`, `agent/llm.ts` |
| `COMPOSIO_API_KEY` | Composio project key (requires `session_management` write access) | Required | `server/src/env.ts`, `composio.ts` |
| `ORGO_API_KEY` | Orgo API key scoped to workspace | Required | `server/src/env.ts`, `orgo.ts` |
| `ORGO_WORKSPACE_ID` | Orgo workspace ID | Required | `server/src/env.ts`, `orgo.ts` |
| `ORGO_RAM_GB`, `ORGO_CPU`, `ORGO_RESOLUTION` | VM sizing (defaults `8`, `2`, `1280x800x24`) | Optional | `server/src/env.ts`, `orgo.ts` |
| `SESSION_SECRET` | Secret string for session setup | Required | `server/src/env.ts` |
| `PORT`, `HOST` | Listen port (`8787`) and host (`127.0.0.1` local, `0.0.0.0` prod) | Optional | `server/src/env.ts`, `index.ts` |
| `APP_URL`, `SERVER_URL` | Frontend and backend public URLs for OAuth/CORS | Required in prod | `server/src/env.ts`, `routes.ts` |
| `DEV_LOGIN` | `1` enables local passwordless email login (localhost only) | Optional | `server/src/env.ts`, `routes.ts` |
| `ALLOWED_EMAILS` | Comma-separated emails, `@domain`, or `*` for sign-ups | Required in prod | `server/src/env.ts`, `routes.ts` |
| `DB_PATH` | SQLite file path (default `data/teammates.db`) | Optional | `server/src/env.ts`, `db.ts` |
| `XAI_API_KEY`, `XAI_VOICE_MODEL`, `XAI_STT_MODEL` | Optional xAI key & models for realtime voice/TTS/STT | Optional | `server/src/env.ts`, `voice.ts` |
| `TEAMMATES_*` (e.g. `IDLE_SUSPEND_MIN`, `COMPACT_CHARS`, `NO_SCHEDULER`) | Runtime tuning knobs (legacy `GROKBOT_*` also read) | Optional | `idle.ts`, `memory.ts`, `index.ts` |

---

## 13. Application Execution Flow

```mermaid
flowchart TD
    Start["User opens app URL"] --> Auth["GET /api/auth/me"]
    Auth -->|"Unauthenticated"| Login["Sign in (Google OAuth or DEV_LOGIN)"]
    Login --> Init["Shell mounts: loadBots() + loadComputer() + startEvents()"]
    Auth -->|"Authenticated"| Init
    Init --> Select["Select primary Bot -> loadRows() + loadRoutines()"]
    Select --> Action["User sends message / opens Desktop Viewer / edits Settings"]
    Action --> Backend["Server processes via Hono + Agent Loop / Orgo / Composio"]
    Backend --> Persist["Persist to SQLite + emit SSE event via hub"]
    Persist --> UI["Zustand upserts state -> React re-renders live"]
```

---

## 14. Installation & Local Setup

1. **Required Software:** Node.js **>= 22** (22 LTS recommended for prebuilt `better-sqlite3` binaries; if using Node 26 on Windows without prebuilts, Visual Studio C++ Build Tools may be needed for `npm ci`), Git.
2. **Clone & Install:**
   ```bash
   git clone <your-repo-url>
   cd orgo-teammates-main
   npm ci
   ```
3. **Configure Environment:**
   - Copy `.env.example` to `.env`.
   - Fill in `NVIDIA_API_KEY`, `COMPOSIO_API_KEY`, `ORGO_API_KEY`, `ORGO_WORKSPACE_ID`, and a random `SESSION_SECRET`.
4. **Typecheck & Build:**
   ```bash
   npm run typecheck
   npm run build
   ```
5. **Run Locally:**
   - **Single-terminal (production build):** `npm start` → open `http://localhost:8787` (remember to set `APP_URL=http://localhost:8787` or use Vite dev).
   - **Dev mode (two terminals):**
     - Terminal 1: `npm run dev -w server` *(Note: on Windows + Node v26, `tsx watch` may hang; use `npm start` or `npx tsx --env-file=.env server/src/index.ts` instead.)*
     - Terminal 2: `npm run dev -w web` → open `http://localhost:5173`.
6. **Common Setup Issues:**
   - **`tsx watch` hangs on Node 26:** Run `npm run build` and `npm start` for the server.
   - **Composio `403 APIKey_InsufficientPermissions`:** Ensure `COMPOSIO_API_KEY` has `session_management` write permission.
   - **Sign-up blocked in prod:** Set `ALLOWED_EMAILS` (e.g. `you@gmail.com` or `*`).

---

## 15. Deployment Architecture

### Existing Deployment Configuration in Repo
- **[`Dockerfile`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/Dockerfile):** Uses `node:22-bookworm-slim`, installs `python3 make g++` for `better-sqlite3`, runs `npm ci` and `npm run build`, sets `HOST=0.0.0.0` and `PORT=8787`, and runs `npm start` (`node --env-file-if-exists=../.env dist/index.js`).
- **Why a persistent container host (Render, Railway, Fly.io, VPS) is required:** The backend uses local SQLite on disk, persistent VNC WebSockets, long-lived SSE streams, and background cron/idle watchers, which cannot run on stateless serverless platforms like Vercel Serverless Functions.
- **Production Requirements:**
  - Mount a persistent disk/volume at `/data` and set `DB_PATH=/data/teammates.db`.
  - Set `HOST=0.0.0.0`, `DEV_LOGIN=0`, `APP_URL=https://<your-domain>`, `SERVER_URL=https://<your-domain>`, and `ALLOWED_EMAILS`.
  - Configure health check at `/api/health`.

---

## 16. Important Business Logic

- **Per-Bot Serial Queue (`agent/loop.ts`):** `queues` ensures only one turn (or manual compaction) runs at a time per Bot, preventing history corruption.
- **Approval Policy Engine (`agent/tools.ts` & `composio.ts`):** `policyFor()` inspects tool names and inner slugs of `COMPOSIO_MULTI_EXECUTE_TOOL`. Built-in tools and read-only Composio slugs (`isReadOnlySlug`) auto-allow; mutating external actions pause and persist `pending_turns` + `approvals`.
- **LRU Screen Leasing (`computer.ts`):** Each user has 1 Orgo VM and up to 4 active X11 screens. When a 5th Bot needs a screen, the least-recently-used idle Bot's screen is recycled.
- **Image Pruning (`agent/loop.ts`):** `pruneImages()` keeps only the last 3 screenshots inline in model input to control token/payload size.
- **Orphaned Tool-Call Repair (`agent/history.ts`):** `repairHistory()` injects synthetic `function_call_output` items if a previous turn crashed mid-tool.
- **Idle Hibernation (`idle.ts`):** Suspends running Orgo VMs after `TEAMMATES_IDLE_SUSPEND_MIN` (default 20m) with no active turns and no open VNC viewers.

---

## 17. Developer's Getting Started Guide

- **Add a new Backend API endpoint:** Add your Hono route in `server/src/routes.ts` (or `routes-config.ts`), ensure `requireUser` and `ownBot` checks are applied, and export any new shared types in `server/src/types.ts`.
- **Add a new Bot Tool:** Define its schema and `impl` in `server/src/agent/tools.ts`, add an entry in `activityFor()` for UI status labels, and decide its approval behavior in `policyFor()`.
- **Add a new Frontend Component:** Create it under `web/src/components/`, connect it to `useStore` (`web/src/store.ts`) or `api` (`web/src/lib/api.ts`), and add styles in `web/src/styles/`.
- **Debugging:** Check server logs for `[agent]`, `[llm]`, `[auth]`, `[computer]`, and `[idle]` prefixes; check browser DevTools Network tab for `/api/events` SSE messages.

---

## 18. Important Files to Understand

| Priority | File | Why It Is Important | What to Understand |
|---|---|---|---|
| 1 | [`server/src/types.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/types.ts) | Shared data contract | `Bot`, `Row`, `CardBody`, `LiveState`, `ServerEvent` |
| 2 | [`server/src/index.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/index.ts) | Server bootstrap | Middleware, route mounting, static serving, schedulers |
| 3 | [`server/src/agent/loop.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/agent/loop.ts) | Core AI runtime | Serial queue, streaming, tool execution, approval pause/resume |
| 4 | [`server/src/agent/llm.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/agent/llm.ts) | LLM provider adapter | NVIDIA NIM primary/fallback and history conversion |
| 5 | [`server/src/agent/tools.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/agent/tools.ts) | Bot capabilities | 30 built-in tools, Composio execution, approval policies |
| 6 | [`server/src/db.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/db.ts) | Persistence layer | SQLite tables, WAL mode, foreign keys |
| 7 | [`server/src/routes.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/routes.ts) | Main HTTP + SSE API | Auth callbacks, SSE `/events`, messaging, approvals |
| 8 | [`web/src/store.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/store.ts) | Frontend state | Transcript upserts and `handleEvent` SSE handler |
| 9 | [`web/src/App.tsx`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/web/src/App.tsx) | Frontend shell | Auth gate, layout, global shortcuts, OAuth popup listener |
| 10 | [`server/src/vnc.ts`](file:///e:/Internship/orgo-teammates-main/orgo-teammates-main/server/src/vnc.ts) | Desktop relay | Server-side VNC auth and watch-mode packet filtering |

---

## 19. Potential Development Areas

### Confirmed Limitations / Dependencies in Current Code
1. **Voice Features Still Depend on xAI (`server/src/voice.ts`):** Realtime voice calls, TTS previews, and STT dictation return `503` unless `XAI_API_KEY` is provided. Replacing these with an alternative voice/TTS/STT provider is an open area if full xAI independence is desired.
2. **No `web_search` / `x_search` Server-Side Tools:** Because the agent loop migrated from xAI Responses API to NVIDIA NIM Chat Completions, server-side search tools were removed; Bots rely on `open_browser` or Composio tools for web access.
3. **Planned Work Noted in `README.md`:** Faster in-VM executor, file-based skills and task recording, local-computer companion, and meeting support.

### Potential Improvements
- **Automated Unit Tests:** `tests/` contains Playwright integration/voice scripts (`e2e.mjs`, `voice-call.mjs`) that hit live providers; there are no fast offline unit tests for `agent/llm.ts`, `agent/tools.ts`, or `routes.ts`.
- **Single-Node In-Memory State:** `queues`, `aborts`, `hub`, and `viewers` are in-memory maps, which limits horizontal scaling to a single server instance.

---

## 20. Final Project Understanding Summary

1. **In 5 Simple Points:**
   - Orgo Teammates lets users create AI teammates (**Bots**) with their own instructions, memories, and Linux desktops.
   - The React + Zustand frontend displays chats, interactive approval cards, settings, and a live noVNC desktop viewer.
   - The Hono + Node.js backend runs a serial agent loop per Bot, streaming from **NVIDIA NIM** and storing state in **SQLite**.
   - Bots act on cloud Linux VMs (**Orgo**) and 1,000+ third-party apps (**Composio**), pausing for user approval on sensitive actions.
   - Background schedulers handle cron routines, event triggers, check-ins, memory consolidation, and idle VM hibernation.
2. **Overall Architecture:** Browser (`web/`) ↔ Hono Server (`server/`) ↔ SQLite (`data/teammates.db`) + NVIDIA NIM + Orgo + Composio.
3. **Most Important Modules:** `agent/loop.ts`, `agent/llm.ts`, `agent/tools.ts`, `routes.ts`, `db.ts`, `computer.ts`, `composio.ts`, `web/src/store.ts`.
4. **Most Important Workflows:** User Chat & Tool/Approval Loop, Orgo Computer & VNC Relay, Google/Composio OAuth, Cron/Event Routines.
5. **Technologies to Understand First:** TypeScript, React + Zustand, Hono, SQLite (`better-sqlite3`), OpenAI Chat Completions streaming + tool calling.
6. **Top 10 Files to Study First:** See Section 18 table.
7. **Suggested Learning Order:** `types.ts` → `db.ts` → `index.ts` + `routes.ts` → `agent/loop.ts` + `agent/llm.ts` + `agent/tools.ts` → `web/src/store.ts` + `web/src/App.tsx`.
8. **3-Day Onboarding Plan:**
   - **Day 1:** Set up `.env`, run the app locally, read `types.ts`, `db.ts`, `index.ts`, and `routes.ts`.
   - **Day 2:** Trace a full chat turn through `web/src/store.ts` → `agent/loop.ts` → `agent/llm.ts` → `agent/tools.ts` → `memory.ts`.
   - **Day 3:** Explore `computer.ts`, `vnc.ts`, `composio.ts`, and `routines.ts`; implement a small UI tweak or custom tool locally.
