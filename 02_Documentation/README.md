# SAMADHAN.AI — Documentation Index

> This is the **submission documentation index**. The full project README —
> 895 lines covering every API route, the data model, the architecture and the
> security model — is at the repository root: [`../README.md`](../README.md).
> It was not replaced or trimmed to produce this folder.

---

## What this project is

An agentic AI grievance redressal system for municipal complaints, built around
one principle: **the system decides nothing that affects a citizen on its own.**
It classifies, routes, drafts, flags and escalates; an authorised officer
resolves, rejects or sets aside. Where it cannot establish a fact, it records
that it could not, and refuses — it never substitutes a plausible guess.

| | |
|---|---|
| **Backend** | Node.js + Express 5 + `node:sqlite` — 134 modules, 18 routers |
| **Frontend** | React 19 + Vite 8 — citizen, officer and admin surfaces |
| **Database** | SQLite, schema version 7, 25 tables |
| **Tests** | 181 files, 5,632 assertions — `node:test`, zero test dependencies |
| **Extensions** | All seven implemented, plus multi-category routing |

---

## Submission folder map

| Folder | Contents |
|---|---|
| `01_Source_Code/` | **See the note below** |
| `02_Documentation/` | This index, `Project_Overview.pdf`, `Architecture_Diagram.png` |
| `03_Demo/Screenshots/` | Empty — see `SCREENSHOT_CHECKLIST.md` for what to capture |
| `04_Test_Cases/` | `Test_Cases.pdf` and synthetic `Sample_Test_Data/` |
| `05_Presentation/` | Not included in this pass |
| `06_Setup_Instructions/` | `Installation_Guide.md`, `Requirements.txt`, `Environment_Configuration.md` |

### Note on `01_Source_Code/`

The source has **not** been moved into a `01_Source_Code/` folder. Doing so
would rewrite every import path, every build configuration and every test path
in a working, tested codebase days before judging — a large and entirely
avoidable risk. The source is at the repository root in its conventional
layout, which maps onto the requested structure as:

| Requested | Actual location |
|---|---|
| `01_Source_Code/Frontend/` | [`../src/`](../src/) — React application |
| `01_Source_Code/Backend/` | [`../server/src/`](../server/src/) — Express API, agents, policy |
| `01_Source_Code/Database/` | [`../server/src/data/`](../server/src/data/) — schema, migrations, queries |
| `01_Source_Code/Other_Files/` | [`../shared/`](../shared/), [`../public/`](../public/), [`../hackfusion-data/`](../hackfusion-data/) |

---

## Documents in this folder

### `Project_Overview.pdf` — 9 pages

Problem statement, solution, objectives, architecture, technology stack, the
agentic workflow and policy gate, the database, **all seven extensions with the
modules that implement them and their test results**, security and the human
approval model, expected impact, and a frank list of limitations.

### `Architecture_Diagram.png` — 2415 × 2777

Five layers: clients, API, agent pipeline, policy, data and local AI. Every box
names a component that exists in the source tree. Nothing planned-only is drawn.

---

## The seven extensions — where to look

| # | Extension | Implementation | Tests |
|---|---|---|---|
| 01 | Dynamic policy intake questions | `server/src/policy/answerIntake.js`, `answerValidation.js`, `data/answerStore.js` | 125 / 125 |
| 02 | Adversarial input defence | `server/src/policy/injectionScan.js`, `securityEvents.js` | 128 / 128 |
| 03 | Linked department tasks | `server/src/policy/taskGraph.js`, `data/taskStore.js`, `routes/tasks.js` | 154 / 154 |
| 04 | Field verification and evidence | `server/src/evidence/service.js`, `policy/evidenceRelease.js`, `routes/verification.js` | 215 / 215 |
| 05 | Citizen silence follow-up | `server/src/policy/citizenSilence.js`, `agents/silenceFollowUp.js` | 65 / 65 |
| 06 | Recurring hotspots and insights | `server/src/policy/recurrencePattern.js`, `routes/insights.js` | 80 / 81 † |
| 07 | Ownership escalation ladder | `server/src/policy/ownershipLadder.js`, `agents/ownershipEscalation.js`, `agents/taskOwnershipEscalation.js` | 86 / 86 |
| — | Multi-category / multi-department routing | `server/src/policy/issueOrchestration.js`, `data/issueStore.js`, `issueView.js` | 87 / 87 |

† One date-dependent fixture failure, unrelated to the feature.
See `Project_Overview.pdf` §11.

---

## Honest status

Stated here rather than buried, because it is what an evaluator needs first.

- **No runtime verification.** Nothing in this documentation was checked against
  a running server. All evidence is the source tree plus the automated suite.
- **Three known test failures** out of 5,632 assertions: two password-validation
  UI assertions owned by another contributor and deliberately not modified, and
  one fixture whose hardcoded date fell outside a rolling 90-day window on
  31 December 2026.
- **Screenshots not captured.** The folder is empty with a checklist, rather
  than filled with mockups.
- **Several capabilities are inert without optional setup** — drafted
  resolutions need a model, semantic search needs embeddings, insights need the
  official CSVs loaded. In each case the application reports the degradation
  instead of appearing to work. See `Project_Overview.pdf` §11 and
  `../06_Setup_Instructions/Environment_Configuration.md` §12.
- **No credential is required** to run the application or the test suite.
