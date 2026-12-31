# Installation Guide — SAMADHAN.AI

Everything below was read from `package.json`, `server/package.json`, the README
and the source tree. Commands were **not executed** while writing this guide, so
the install and startup steps are reproduced from the project's own scripts
rather than from a run that happened here.

---

## 1. Prerequisites

| Requirement | Version | Why |
|---|---|---|
| **Node.js** | **22.5 or newer** | The project uses the built-in `node:sqlite` driver and the `node:test` runner. Neither exists before 22.5. |
| **npm** | 10 or newer | Ships with Node 22+. |
| Git | any | To clone the repository. |

Check what you have:

```bash
node --version      # must print v22.5.0 or higher
npm --version
```

**No database server is required.** SQLite is embedded. There is no Python
component, no native build step and no Docker requirement.

---

## 2. Clone and install

```bash
git clone <repository-url>
cd agentic-grievance-system

# two workspaces, two installs
npm install
npm --prefix server install
```

The root install covers the React frontend and the build tooling. The server
install covers Express, Socket.IO, CORS and the CSV parser — four packages.

---

## 3. Configuration (optional for a first run)

The application starts with **no configuration at all**. Everything below is
optional and each item only activates a capability that is otherwise inert.

```bash
# optional
cp server/.env.example server/.env     # macOS / Linux
Copy-Item server\.env.example server\.env   # PowerShell
```

Then edit `server/.env`. Every variable name, its purpose and whether it is
required are documented in **`Environment_Configuration.md`** in this folder.

> `server/.env` is gitignored. No credential in it will reach GitHub.

**Administrator account.** On first boot the API creates exactly one
administrator. If you set `ADMIN_PASSWORD`, that is used. If you do not, the API
generates a random password and prints it **once** to the server console — copy
it from there. Citizens create their own accounts from the login page.

---

## 4. Database setup

**For a normal run, do nothing.** The schema is created and migrated
automatically when the API boots, and the first boot seeds twelve demonstration
grievances into `server/data/samadhan.db`.

Run the migration explicitly only if you want to prepare the database without
starting the server:

```bash
npm run migrate
```

The migration is forward-only and additive: it reaches **schema version 7**
through seven steps, and no step drops or rewrites a column.

To reset the demo data, stop the API, delete the database file and start again:

```bash
Remove-Item server\data\samadhan.db*    # PowerShell
rm server/data/samadhan.db*             # macOS / Linux
```

---

## 5. Start the application

```bash
npm run dev
```

That starts both processes together:

| Surface | URL |
|---|---|
| Frontend (Vite) | http://localhost:5173 |
| API (Express) | http://localhost:4000 |

Prefer separate terminals:

```bash
npm run dev:web     # Vite only
npm run dev:api     # Express only
```

Open the frontend URL that Vite prints. Sign in as the administrator, or create
a citizen account from **Create citizen account** on the login page.

### Production build

```bash
npm run build       # emits dist/
npm run preview     # serves the built bundle
```

---

## 6. Loading the official policy data

Several capabilities are complete in code but do nothing until the official
datasets are loaded — and the application reports that honestly rather than
appearing to work. The CSVs ship with the repository under `hackfusion-data/`.

| Until loaded | Behaviour |
|---|---|
| Category Master | Policy assessment is observe-only; routing cannot use official categories |
| SLA days | The system never invents a deadline |
| Department Directory | Department names cannot be resolved from codes |
| Historical data | Every department reports `INSUFFICIENT_DATA` rather than looking healthy |

Loading is done through the admin interface (**Policy Versions**), which
activates a version transactionally, or by setting `DATASET_AUTOLOAD=true` and
`DATASET_DIR` before boot.

---

## 7. Local AI model setup (optional)

Without a model the system still runs: the rule engine classifies and reports
**no confidence**, and every drafted resolution is refused at policy rule `G6`
with the refusal written to the audit log. That is the designed behaviour, not a
failure state.

To enable model features with a local Ollama:

```bash
# 1. install Ollama from https://ollama.com

# 2. pull the models you want
ollama pull nomic-embed-text      # embeddings for semantic search
ollama pull llama3.2              # or any chat model you prefer

# 3. confirm it is listening (default port 11434)
curl http://localhost:11434/api/tags
```

Then in `server/.env`:

```env
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=llama3.2
LLM_API_KEY=ollama

EMBEDDING_BASE_URL=http://localhost:11434/v1
EMBEDDING_MODEL=nomic-embed-text
EMBEDDING_DIM=768
```

Ollama exposes an OpenAI-compatible API, which is why the same two variables
work for a hosted provider — change the base URL and the key.

### Knowledge base (RAG)

```bash
npm run migrate
npm --prefix server run kb:ingest     # chunk and store the documents
npm --prefix server run kb:embed      # vector embeddings - needs Ollama
```

Until `kb:ingest` runs, `/api/knowledge/search` returns nothing. Without
`kb:embed`, retrieval degrades to lexical search **and says so in its response**
rather than silently returning worse results.

---

## 8. Running the tests

```bash
cd server
npm test              # the whole suite: 181 files
```

Or one file at a time from the repository root:

```bash
node --test server/tests/ownershipLadder.test.js
```

No environment variable is needed. Tests that would require a model assert the
refusal path instead, so the suite is green without any credential. Every
database-backed test creates its own disposable file; the helper aborts if the
resolved path is not temporary, so the suite cannot touch your real database.

```bash
npm run lint          # oxlint
npm run build         # production build
```

---

## 9. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `node:sqlite` not found, or an `ERR_UNKNOWN_BUILTIN_MODULE` | Node older than 22.5 | Upgrade Node. This is the single most common setup failure. |
| Frontend loads but every API call fails | API not running, or a CORS origin mismatch | Start `npm run dev:api`; check `CLIENT_ORIGINS` includes your Vite URL |
| Port 4000 or 5173 already in use | Another process holds it | Set `PORT` for the API; Vite will offer the next free port |
| Cannot sign in as admin | No password set and the first-boot output was lost | Delete `server/data/samadhan.db*` and start again, or set `ADMIN_PASSWORD` |
| Every department shows `INSUFFICIENT_DATA` | Official history not loaded | Load the datasets — see section 6. This is correct behaviour, not a bug. |
| Drafted resolutions never appear | No model configured | Expected. Check the audit log for the `G6` refusal. See section 7. |
| Knowledge search returns nothing | `kb:ingest` not run | See section 7. |
| Semantic search silently absent | No embeddings | Retrieval reports that it degraded to lexical; run `kb:embed`. |
| Tests fail on a fresh clone | Dependencies not installed in both workspaces | Run **both** installs from section 2. |
| `insightsRoute.test.js:328` fails | A fixture hardcodes 2026-10-01 against a rolling 90-day window | Known issue, unrelated to the feature. See `02_Documentation/Project_Overview.pdf` §11. |

---

## 10. What this guide does not claim

The installation and startup steps above were **not executed** while this
document was written — the application was deliberately not started. They are
transcribed from `package.json`, `server/package.json` and the project README.
If a command behaves differently on your machine, trust the repository scripts
over this page and please correct it here.
