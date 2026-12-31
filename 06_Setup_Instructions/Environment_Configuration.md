# Environment Configuration — SAMADHAN.AI

Every variable the server reads, taken from `process.env` references in
`server/src/`. **Variable names and purposes only.** No real value, key, token
or password appears anywhere in this document or anywhere else in this
repository.

Configuration lives in `server/.env`, which is gitignored. Start from
`server/.env.example`.

> **The application runs with none of these set.** Every variable below is
> optional unless the table says otherwise. Where a value is absent the system
> degrades to a documented, honest behaviour — it never silently substitutes a
> guess.

---

## 1. Core server

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | no | `4000` | Port the API listens on |
| `NODE_ENV` | no | — | `test` switches the database isolation helper on; `production` for a deployment |
| `DATABASE_PATH` | no | `server/data/samadhan.db` | SQLite file location. Relative paths resolve from the server directory. |
| `CLIENT_ORIGINS` | no | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated CORS allowlist. Add your deployed frontend origin here. |
| `SESSION_TTL_MS` | no | 7 days | How long a session token stays valid |
| `SLA_SWEEP_MS` | no | `60000` | Interval of the escalation and follow-up sweep |

## 2. First administrator

Used **only while no administrator account exists**. After the first boot they
are ignored.

| Variable | Required | Purpose |
|---|---|---|
| `ADMIN_NAME` | no | Display name for the seeded administrator |
| `ADMIN_EMAIL` | no | Sign-in address for the seeded administrator |
| `ADMIN_PASSWORD` | **recommended** | The administrator's password. **If unset, the API generates a random one and prints it once to the server console** — capture it from there or you will have to delete the database and start again. |

```env
# example placeholders - replace with your own values
ADMIN_NAME=Samadhan Administrator
ADMIN_EMAIL=admin@example.invalid
ADMIN_PASSWORD=choose-a-long-unique-password
```

> Never commit a real password. `server/.env` is gitignored for this reason.

## 3. Language model (optional)

Any OpenAI-compatible endpoint, which includes a local Ollama.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `LLM_API_KEY` | no | empty | Credential. **Empty disables model features entirely.** |
| `LLM_BASE_URL` | no | `https://api.openai.com/v1` | Endpoint. For Ollama: `http://localhost:11434/v1` |
| `LLM_MODEL` | no | `gpt-4o-mini` | Model name |
| `LLM_TIMEOUT_MS` | no | `15000` | Per-request timeout |
| `LLM_MAX_CONCURRENT` | no | `4` | Concurrency cap |

```env
# local Ollama
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=llama3.2
LLM_API_KEY=ollama
```

**Without a model:** the rule engine classifies and reports *no confidence*
rather than inventing a score, and every drafted resolution is refused at policy
rule `G6` with the refusal written to the audit log.

## 4. Embeddings and retrieval (optional)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `EMBEDDING_API_KEY` | no | empty | Credential for the embedding endpoint |
| `EMBEDDING_BASE_URL` | no | — | Endpoint. For Ollama: `http://localhost:11434/v1` |
| `EMBEDDING_MODEL` | no | — | e.g. `nomic-embed-text` |
| `EMBEDDING_DIM` | no | — | Vector dimension; must match the model |
| `EMBEDDING_API_STYLE` | no | — | Request shape where a provider differs |
| `EMBEDDING_TIMEOUT_MS` | no | — | Per-request timeout |
| `EMBEDDING_MAX_CONCURRENT` | no | — | Concurrency cap |
| `RETRIEVAL_MAX_RESULTS` | no | — | Results returned per search |
| `RETRIEVAL_CANDIDATES` | no | — | Candidates considered before fusion |
| `RETRIEVAL_MIN_SIMILARITY` | no | — | Floor below which a match is discarded |
| `RETRIEVAL_RRF_K` | no | — | Reciprocal-rank-fusion constant |
| `RETRIEVAL_SEMANTIC_SCAN` | no | — | Semantic scan budget |

**Without embeddings:** hybrid retrieval degrades to lexical search **and
reports in its own response that it did** — it does not quietly return worse
results.

## 5. Official policy datasets

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATASET_DIR` | no | repository root | Where the official CSVs are read from |
| `DATASET_AUTOLOAD` | no | `false` | `true` loads the datasets at boot instead of through the admin interface |
| `POLICY_UPDATES_DIR` | no | — | Directory of versioned policy updates (V1–V4) |
| `POLICY_AUTO_RESOLUTION_THRESHOLD` | no | — | Confidence floor below which auto-resolution is refused |

## 6. Evidence storage

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `EVIDENCE_DIR` | no | `server/data/evidence` | Where uploaded photographs are stored |
| `EVIDENCE_MAX_BYTES` | no | — | Per-file size cap |
| `EVIDENCE_MAX_PER_COMPLAINT` | no | — | How many files one complaint may carry |

## 7. Duplicate detection

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DUPLICATE_WINDOW_DAYS` | no | — | How far back a candidate may be |
| `DUPLICATE_MIN_SCORE` | no | — | Similarity floor for a suggestion |
| `DUPLICATE_MAX_CANDIDATES` | no | — | Candidates compared per complaint |

Duplicates are only ever *suggested*. No setting causes an automatic merge.

## 8. Rate limiting

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `RATE_LIMIT_CREDENTIAL` | no | `20` | Requests per window on credential routes |
| `RATE_LIMIT_CREDENTIAL_WINDOW_MS` | no | — | That window |
| `RATE_LIMIT_EXPENSIVE` | no | `30` | Requests per window on expensive routes |
| `RATE_LIMIT_EXPENSIVE_WINDOW_MS` | no | — | That window |
| `RATE_LIMIT_GLOBAL` | no | — | Global cap |
| `RATE_LIMIT_GLOBAL_WINDOW_MS` | no | — | That window |
| `RATE_LIMIT_MAX_KEYS` | no | — | Bound on the key table, so the limiter cannot grow without limit |

## 9. Observability — Langfuse (optional)

| Variable | Required | Purpose |
|---|---|---|
| `LANGFUSE_ENABLED` | no | Master switch |
| `LANGFUSE_BASE_URL` | no | Langfuse instance URL |
| `LANGFUSE_PROJECT_ID` | no | Project identifier |
| `LANGFUSE_SECRET_KEY` | no | **Credential — never commit** |
| `LANGFUSE_ENVIRONMENT` | no | Environment tag on exported traces |
| `LANGFUSE_RELEASE` | no | Release tag on exported traces |
| `LANGFUSE_TIMEOUT_MS` | no | Export timeout |

**Without credentials:** tracing is still instrumented throughout the pipeline;
every span is simply dropped at export. There is no cost to a request and no
behaviour change.

**What is exported:** a fixed allowlist of 47 scalar attributes. No free text,
no complaint text, no citizen name, e-mail or phone. A reference number is
exported only to correlate a trace with an audit row, and is dropped entirely
when identity hiding applies to the category.

## 10. External chatbot webhook (optional)

| Variable | Required | Purpose |
|---|---|---|
| `CHATBOT_WEBHOOK_URL` | no | External assistant endpoint |
| `CHATBOT_WEBHOOK_TOKEN` | no | **Credential — never commit** |
| `CHATBOT_TIMEOUT_MS` | no | Request timeout |

The in-process conversational intake works without any of these.

## 11. Test-only

| Variable | Purpose |
|---|---|
| `NODE_TEST_CONTEXT` | Set by the Node test runner; read, never written by the project |
| `SAMADHAN_ALLOW_APP_DB` | An explicit opt-in that the isolation helper **strips** from the test process. It exists so the suite can prove it is stripped. |

---

## 12. External credentials — summary for evaluators

| Capability | Credential needed | Behaviour without it |
|---|---|---|
| Core application, all three roles | **none** | Fully functional |
| Complaint intake, routing, tasks, escalation | **none** | Fully functional |
| Automated test suite | **none** | Runs green |
| Model classification | `LLM_API_KEY` *(or a local Ollama)* | Rule engine classifies, reports no confidence |
| Drafted resolutions | same | Refused at rule `G6`; the refusal is audited |
| Semantic search | embedding endpoint | Lexical only, and says so |
| Trace export | `LANGFUSE_SECRET_KEY` | Instrumented, exports nothing |

**Nothing in this repository requires a paid credential to evaluate.** A local
Ollama covers every model-dependent feature at no cost.

---

## 13. Security notes

- `server/.env` is gitignored; no credential is committed.
- Secrets are read from the environment only. They are never written to the
  database, the audit log or a trace — the audit record is built from a fixed
  allowlist with no field a secret could occupy.
- Error messages name the offending **field**, never the value, so an injected
  payload cannot reach a log through an exception message.
- If you rotate a credential, restart the API — values are read at boot.
