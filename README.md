# Samadhan — Agentic AI Grievance Redressal System

A working civic grievance platform with a professional React dashboard and a real
Node.js API. Citizens report issues; an agent pipeline triages, routes, escalates,
and drafts responses; human officers keep final control.

![stack](https://img.shields.io/badge/frontend-React%2019%20%2B%20Vite-2563eb)
![stack](https://img.shields.io/badge/backend-Express%205%20%2B%20SQLite-16a34a)

## What works today

- **Citizen portal** (`/user`) with welcome dashboard, complaint counts, history, and quick actions
- **Citizen accounts** with registration, login, profile editing, and password change
- **Role separation**: citizens only see their own complaints; admin APIs reject citizen tokens
- **Complaint submission and tracking** with unique ticket IDs, progress, admin responses, and reopening
- **Notifications** for submission, status changes, escalations, and reopenings
- **AI assistant bridge** for Marathi/Hindi/English intake, forwarded to an n8n or AI-agent webhook (no fake AI)
- **Admin dashboard** with live KPIs, agent pipeline, volume chart, activity feed, and priority queue
- **Grievance workspace** with URL-synced search and status/priority/category filters
- **Case detail** with AI assessment, full timeline, internal notes, status actions, re-triage, and a Resolution Agent draft
- **Intake form** that runs the agent pipeline before the case is shown
- **Agent network** page with a live log from the backend orchestrator
- **Analytics** page with demo history plus a live SQLite snapshot
- **Persistence** in SQLite: cases, timelines, users, sessions, and notifications survive a refresh
- **SLA monitor** that escalates high-risk cases automatically
- **Optional LLM triage** through any OpenAI-compatible endpoint

## Requirements

- Node.js **22.5 or newer** (this project uses the built-in `node:sqlite` module)
- npm 10+

The project was tested on Node 24.18.

## Run locally

```bash
cd C:\projects\agentic-grievance-system

# first time only
npm install
npm --prefix server install

npm run dev
```

`npm run dev` starts **both** servers with concurrently:

- Frontend: <http://localhost:5173>
- API: <http://localhost:4000>

If you prefer separate terminals:

```bash
npm run dev:web   # Vite only
npm run dev:api   # Express only
```

Open the frontend URL printed by Vite. The first API boot seeds 12 demo
grievances into `server/data/samadhan.db`.

### Default accounts

On first boot the API creates a single administrator.
**No password ships with this repository.**

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@samadhan.gov.in` | Set `ADMIN_PASSWORD`, or use the one-time value printed at first boot |

To choose your own, copy `server/.env.example` to `server/.env` and set:

```env
ADMIN_EMAIL=admin@samadhan.gov.in
ADMIN_PASSWORD=your-strong-password
```

If `ADMIN_PASSWORD` is not set, the API generates a random password at first
boot and prints it **once** to the server console. `server/.env` is gitignored,
so your credentials never reach GitHub.

Citizens create their own account from **Create citizen account** on the login
page. `ADMIN_NAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` apply only while no
admin account exists.

### Reset the demo data

Stop the API, delete the database, and restart:

```bash
Remove-Item server\data\samadhan.db*   # PowerShell
npm run dev
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Frontend + API together |
| `npm run dev:web` | Vite dev server only |
| `npm run dev:api` | Express API only (auto-restarts on file changes) |
| `npm run build` | Production frontend build in `dist/` |
| `npm run preview` | Preview the production build |
| `npm run lint` | oxlint static analysis (frontend + server) |
| `npm --prefix server start` | Run the API without watch mode |

## Pages

| Route | Audience | Page | Purpose |
| --- | --- | --- | --- |
| `/login` | Public | Sign in | Account login for citizens and admins |
| `/register` | Public | Register | Create a citizen account |
| `/user` | Citizen | Dashboard | Welcome, complaint counts, recent history, quick actions |
| `/user/complaints` | Citizen | My complaints | Search and filter own complaints |
| `/user/complaints/:id` | Citizen | Complaint detail | Progress, updates, admin response, reopen |
| `/user/new` | Citizen | New complaint | Submit a complaint through the existing intake pipeline |
| `/user/assistant` | Citizen | AI assistant | Conversation bridge plus ticket-ID status lookup |
| `/user/notifications` | Citizen | Notifications | Status and escalation updates |
| `/user/profile` | Citizen | Profile | Edit details and change password |
| `/` | Admin | Dashboard | Live KPIs, agent pipeline, volume chart, priority queue |
| `/grievances` | Admin | Workspace | Search and filter every case |
| `/grievances/new` | Admin | Intake form | Register a complaint and run the pipeline |
| `/grievances/:id` | Admin | Case detail | AI assessment, timeline, notes, actions, draft response |
| `/agents` | Admin | Agent network | Agent cards, workflow, live backend activity log |
| `/analytics` | Admin | Analytics | Trends, priority mix, department scorecard, live snapshot |

## Architecture

```
Browser (React 19 + React Router)
        │  fetch /api/...        (Vite dev proxy → localhost:4000)
        ▼
Express 5 API
        │
        ├── routes/          HTTP validation and responses
        ├── agents/          triage → routing → escalation → resolution
        ├── repository.js    SQL queries in one place
        └── db.js            SQLite schema (node:sqlite)
                │
                ▼
        server/data/samadhan.db
```

### Request flow for a new grievance

1. `POST /api/grievances` validates the form payload.
2. **Triage Agent** classifies category, priority, and sentiment (rules, or an LLM when configured).
3. **Routing Agent** picks the least-loaded officer in the responsible department and maps the SLA.
4. The case and its timeline are written to SQLite in one transaction.
5. Each step appends an entry to `agent_runs`, which powers the Agents page.
6. The React provider stores the returned case, so every page updates immediately.

### SLA monitor

Every 60 seconds the API checks open cases. Overdue cases, and high/critical cases
past 80% of their SLA window, move to **Escalated**, get a timeline event, and are
logged by the Escalation Agent. You can trigger a sweep manually:

```bash
curl -X POST http://localhost:4000/api/agents/sla-sweep
```

## API reference

Base URL: `http://localhost:4000/api`

All endpoints except `/api/auth/*` require a bearer token:
`Authorization: Bearer <token>`. Admin routes additionally require the `admin`
role; citizen routes require the `citizen` role.

### Authentication

| Method | Path | Description |
| --- | --- | --- |
| POST | `/auth/register` | Create a citizen account (`name`, `email`, `phone`, `password`) |
| POST | `/auth/login` | Sign in and receive `{ token, user }` |
| GET | `/auth/me` | Current profile |
| PATCH | `/auth/profile` | Update name/phone |
| PATCH | `/auth/password` | Change password (`currentPassword`, `newPassword`) |
| POST | `/auth/logout` | Revoke the current session token |

### Citizen routes (role: citizen)

| Method | Path | Description |
| --- | --- | --- |
| GET | `/my/summary` | Counts for total, pending, in-progress, resolved, unread notifications |
| GET | `/my/grievances` | The signed-in citizen's complaints |
| GET | `/my/grievances/:id` | One owned complaint with progress and updates |
| POST | `/my/grievances` | Submit a complaint through the existing intake pipeline |
| POST | `/my/grievances/:id/reopen` | Reopen a resolved complaint with a reason |
| GET | `/my/notifications` | List notifications and unread count |
| PATCH | `/my/notifications/:id/read` | Mark one notification read |
| POST | `/my/notifications/read-all` | Mark all notifications read |

### AI assistant bridge (role: citizen)

| Method | Path | Description |
| --- | --- | --- |
| GET | `/chat/status` | Whether the n8n/AI webhook is configured |
| POST | `/chat/message` | Forward a message to the workflow, or look up a ticket ID |

### Admin routes (role: admin)

| Method | Path | Description |
| --- | --- | --- |
| GET | `/grievances` | List cases (`?status=&priority=&category=&q=`) |
| GET | `/grievances/:id` | One case with its timeline |
| POST | `/grievances` | Create a case and run intake agents |
| PATCH | `/grievances/:id/status` | Change status (`status`, `note`) |
| POST | `/grievances/:id/notes` | Add an internal note |
| POST | `/grievances/:id/triage` | Re-analyse and re-route a case |
| POST | `/grievances/:id/resolution-draft` | Draft a citizen update |
| GET | `/agents` | Agent roster with run counts |
| GET | `/agents/runs?limit=25` | Recent orchestrator activity |
| POST | `/agents/sla-sweep` | Run the SLA monitor now |
| GET | `/analytics/summary` | Live counts and averages |

`GET /health` is public. All responses use `{ "data": ... }` and errors use
`{ "error": "...", "code": "..." }`.

Example:

```bash
curl -X POST http://localhost:4000/api/grievances ^
  -H "Content-Type: application/json" ^
  -d "{\"title\":\"Streetlight broken\",\"description\":\"Dark near the school gate\",\"citizen\":\"A Citizen\",\"location\":\"Ward 4\",\"category\":\"Infrastructure\",\"priority\":\"high\",\"channel\":\"Web\"}"
```

## Official policy data

The Category Master is the policy source of truth. Until it is loaded, the
system runs **observe-only**: AI assessments are still recorded, but
category-dependent policy enforcement and SLA escalation do not act. This is
deliberate — the system never invents an SLA, and never escalates on policy
data it cannot verify. The server prints a warning at boot whenever this is the
case.

### Populating it

Load the official CSVs once, at boot:

```bash
# in server/.env, or as environment variables
DATASET_AUTOLOAD=true
DATASET_DIR=C:\path\to\official\csvs   # optional; defaults to the repo root
```

Start the server once with that setting. The startup log reports the outcome.
**After a successful load you can set `DATASET_AUTOLOAD=false` again** — every
boot rebuilds the lookups from the database tables, so the switch is only
needed for the initial population.

### What the loader expects

All three files must be **present**, because the loader validates them together
and its integrity rules are cross-file:

| File | Role |
|---|---|
| `grievance_category_master.csv` | **Required policy lookup.** Categories, SLA days, sensitivity and routing |
| `department_directory.csv` | **Required policy lookup.** Departments and routing targets |
| `mock_grievance_history.csv` | Supporting evidence for retrieval and analysis — **not policy authority** |

Readiness depends only on the two policy lookups having rows.

The `mock_grievance_history.csv` file must exist and contain at least one valid
data row. It may contain only a minimal number of records when no useful
historical data is available, but a header-only file is rejected by the CSV
parser. Whatever rows it does contain must still pass schema and integrity
validation — in particular, every `category_id` and `department_id` must exist
in the two policy lookups. A retrieved historical case never overrides the
Category Master.

### If the load fails

The loader is all-or-none. On any failure — a missing file, a parse error, a
schema error or an integrity violation — **nothing is written**. The reference
tables are not partially populated, and any previously loaded dataset is
preserved exactly as it was. The system stays observe-only.

Check the startup log, which names each failing file and the reason, correct
the dataset, and boot again.

## Optional: real LLM triage

The rule engine is the default so the demo needs no API key. To use a model:

```bash
Copy-Item server\.env.example server\.env
```

Edit `server/.env`:

```env
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

Restart the API. The health endpoint reports `"llmEnabled": true`. If a model
call fails or returns invalid JSON, the pipeline falls back to the rule engine,
so the app keeps working.

## Citizen AI assistant (n8n / AI agent)

The portal never invents AI answers. When `CHATBOT_WEBHOOK_URL` is set, the
backend posts the conversation and the citizen's own complaint summaries to that
workflow and returns the workflow's reply. When it is not set, free-text chat
returns HTTP 503 with code `CHATBOT_NOT_CONFIGURED`, while deterministic
ticket-ID lookups still work from SQLite.

Configure `server/.env`:

```env
CHATBOT_WEBHOOK_URL=https://your-n8n.example.com/webhook/samadhan-chat
CHATBOT_WEBHOOK_TOKEN=optional-bearer-token
CHATBOT_TIMEOUT_MS=20000
```

### Request sent to the workflow

```json
{
  "channel": "samadhan-citizen-portal",
  "sessionId": "session-<userId>",
  "message": "There is no water in my street since yesterday",
  "language": "en",
  "user": { "id": "usr_...", "name": "...", "email": "...", "phone": "..." },
  "complaints": [ { "id": "GRV-2026-1048", "title": "...", "status": "open" } ],
  "history": [ { "role": "user", "text": "..." }, { "role": "assistant", "text": "..." } ]
}
```

### Response expected from the workflow

```json
{
  "reply": "Which street and ward is this in?",
  "language": "en",
  "intent": "intake",
  "missingFields": ["location"],
  "summary": "Water supply interruption reported on MG Road.",
  "readyToSubmit": true,
  "draft": {
    "title": "No water supply on MG Road",
    "description": "No water since yesterday morning.",
    "location": "MG Road, Ward 7",
    "category": "Water Supply",
    "priority": "high"
  },
  "ticketId": "GRV-2026-1048"
}
```

`reply` (or `message`/`output`/`text`) is required. `draft` enables the
confirmation card; the citizen must press **Submit complaint** before anything is
written. `ticketId` lets the workflow attach a status lookup. `category` must be
one of `Infrastructure`, `Water Supply`, `Sanitation`, `Electricity`, or
`Public Safety`; `priority` must be `critical`, `high`, `medium`, or `low`.

## Security and role separation

- Passwords are hashed with Node's built-in `crypto.scryptSync`; plain passwords
  are never stored or returned.
- Sessions are random bearer tokens stored in the `sessions` table with a
  7-day TTL (`SESSION_TTL_MS`). Logout revokes the token.
- Admin endpoints return 401 without a token and 403 for a citizen token.
- Citizen endpoints return 403 for an admin token. Looking up another citizen's
  ticket by ID returns 404 so existence is not leaked.
- Citizen API projections omit internal AI confidence, agent assignments, and
  internal notes. Admin responses and resolution details are exposed deliberately.
- The React admin routes and citizen routes are guarded by role, so a citizen
  cannot open the admin dashboard even by typing its URL.

## Folder structure

```
agentic-grievance-system/
├── index.html                    # HTML shell, fonts, meta
├── package.json                  # frontend scripts + concurrently
├── vite.config.js                # React plugin + /api dev proxy
├── public/favicon.svg
├── shared/
│   └── seedGrievances.js         # demo cases shared by API seed + offline fallback
├── src/
│   ├── main.jsx                  # React entry
│   ├── App.jsx                   # providers + public/citizen/admin routes
│   ├── index.css                 # full design system incl. citizen portal
│   ├── api/client.js             # fetch wrapper, token handling, auth expiry
│   ├── auth/RequireAuth.jsx      # role-based route guard
│   ├── context/
│   │   ├── authStore.js          # auth context object
│   │   ├── AuthContext.jsx       # session, login, register, profile
│   │   ├── useAuth.js            # auth hook
│   │   ├── grievanceStore.js     # admin grievance context object
│   │   ├── GrievanceContext.jsx  # admin API-backed shared state
│   │   └── useGrievances.js      # hook
│   ├── data/mockData.js          # chart series, agent cards, offline activity feed
│   ├── utils/                    # constants and formatting helpers
│   ├── components/               # Layout, Sidebar, Topbar, tables, badges...
│   ├── pages/
│   │   ├── auth/                 # Login, Register
│   │   └── ...                   # admin Dashboard, Grievances, Detail, New, Agents, Analytics
│   └── user/                     # citizen shell, dashboard, complaints, chat, profile
└── server/
    ├── package.json
    ├── .env.example
    ├── data/samadhan.db          # created on first run (ignored by git)
    └── src/
        ├── index.js              # Express app, CORS, auth guards, timer, shutdown
        ├── config.js             # env loading and defaults
        ├── constants.js          # SLA, departments, officer pools
        ├── db.js                 # SQLite connection + schema/migrations
        ├── repository.js         # all SQL queries
        ├── auth.js               # scrypt hashing, sessions, role middleware, admin seed
        ├── citizen.js            # citizen-safe grievance projections
        ├── validation.js         # shared input helpers
        ├── seed.js               # first-run demo seed
        ├── llm.js                # optional OpenAI-compatible adapter
        ├── errors.js             # HttpError helper
        ├── routes/               # auth, my, chat, grievances, agents, analytics
        └── agents/
            ├── triage.js         # classification rules
            ├── routing.js        # workload-based assignment
            ├── escalation.js     # SLA risk detection
            ├── resolution.js     # citizen-update playbooks
            └── pipeline.js       # orchestration
```

## Data model

`grievances` stores one row per case: citizen details, an optional `user_id`
linking it to a registered citizen, category, department, location, status,
priority, channel, SLA hours, due date, AI summary, confidence, tags, and
assignment. `timeline_events` stores the append-only case history. `agent_runs`
is the orchestrator activity log. `users` stores citizen and admin accounts with
scrypt password hashes. `sessions` stores bearer tokens. `notifications` stores
per-citizen updates with read timestamps.

## Verifying the build

```bash
npm run lint     # clean
npm run build    # succeeds; Recharts makes the JS bundle ~810 kB
```

The bundle-size warning is expected for a chart-heavy demo. Split the Analytics
and Dashboard routes with `React.lazy` if you need a smaller initial download.

## Next steps

- Officer role between citizen and admin, with department-scoped queues
- File and photo attachments with object storage
- Duplicate detection and ward-level clustering
- WebSocket or SSE updates instead of a page refresh
- PostgreSQL + migrations for production
- LLM tools with retrieval over department policy documents
- Deployment: API on Render/Fly.io, frontend on Vercel/Netlify, Postgres on Neon
