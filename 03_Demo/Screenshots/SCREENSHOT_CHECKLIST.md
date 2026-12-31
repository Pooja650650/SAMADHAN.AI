# Screenshot Checklist — to be captured manually

**This folder is empty on purpose.** No screenshot here was generated, mocked or
reconstructed. A mockup presented as evidence of a working feature would be
worse than no screenshot at all, so the folder waits for real captures.

Capture these from the running application:

```bash
npm run dev          # http://localhost:5173
```

Save each as `NN_short-name.png` in this folder, numbered as below so the order
tells the story.

---

## Priority 1 — the seven extensions (judges will look for these)

| # | File name | Screen | What must be visible |
|---|---|---|---|
| 01 | `01_citizen-dashboard.png` | `/user` | Complaint counts, recent complaints, quick actions |
| 02 | `02_complaint-submission.png` | `/user/new` | The form with the category picker populated **from the official master** |
| 03 | `03_ext01-dynamic-questions.png` | Complaint detail | **Ext 01** — the questions the active policy version requires, shown as outstanding |
| 04 | `04_ext02-injection-flagged.png` | Officer case view | **Ext 02** — the security note on a complaint containing an embedded instruction, with the complaint itself intact and its status unchanged |
| 05 | `05_ext03-linked-tasks.png` | Officer case drawer | **Ext 03** — a blocked task with the reason, and what it is waiting on |
| 06 | `06_ext04-evidence-verification.png` | Officer verification panel | **Ext 04** — before/after photographs and the verification outcome |
| 07 | `07_ext05-silence-followup.png` | Complaint timeline | **Ext 05** — a reminder recorded on the timeline, with the complaint still open at its original priority |
| 08 | `08_ext06-hotspots.png` | `/officer/hotspots` or Insights | **Ext 06** — a recurring pattern reported as **episodes**, with the official place name resolved |
| 09 | `09_ext07-escalation-ladder.png` | Officer escalation panel | **Ext 07** — the ladder showing which rung the case is on and why it moved |

## Priority 2 — multi-category routing (the headline capability)

| # | File name | Screen | What must be visible |
|---|---|---|---|
| 10 | `10_multi-issue-citizen-view.png` | Citizen complaint detail | One reference number, several problems listed, the department each went to |
| 11 | `11_multi-issue-officer-view.png` | Officer case drawer | The issue breakdown with each task linked to the problem it answers |
| 12 | `12_multi-issue-needs-review.png` | Citizen or officer | A part that could **not** be placed, shown as awaiting an officer — with no department guessed |
| 13 | `13_cross-department-withheld.png` | Officer case drawer | An officer from another department seeing a part as **department + state only**, with the citizen's wording withheld |

> For 10–13 use the demonstration complaints in
> `04_Test_Cases/Sample_Test_Data/multi_category_complaints.json`.

## Priority 3 — platform

| # | File name | Screen | What must be visible |
|---|---|---|---|
| 14 | `14_citizen-ai-chat.png` | `/user/assistant` | Conversational intake extracting category and location; nothing filed without confirmation |
| 15 | `15_officer-dashboard.png` | `/officer` | The department queue |
| 16 | `16_officer-proposals.png` | `/officer/proposals` | A drafted resolution **awaiting approval** — the human gate |
| 17 | `17_officer-duplicates.png` | `/officer/duplicates` | A duplicate suggestion with confirm/dismiss — never auto-merged |
| 18 | `18_admin-dashboard.png` | `/` as admin | Overview and analytics |
| 19 | `19_admin-agent-network.png` | `/agents` | The agent registry with determinism claims |
| 20 | `20_admin-audit-log.png` | Admin | Audit rows showing actor, decision, rule id |
| 21 | `21_admin-policy-versions.png` | `/policy` | Loaded policy versions and the active one |
| 22 | `22_notifications.png` | Any role | The notification bell with real entries |
| 23 | `23_multilingual.png` | Citizen portal | The same screen in Hindi or Marathi |

---

## Before you capture

1. **Load the official datasets** (Installation_Guide §6) — otherwise insights
   and hotspots will correctly show `INSUFFICIENT_DATA`, which is honest but
   makes a poor screenshot.
2. **Create the demonstration accounts** from
   `04_Test_Cases/Sample_Test_Data/citizens.json` — at minimum two officers in
   *different* departments, which is what screenshots 11 and 13 need.
3. **File the demonstration complaints** from `single_category_complaints.json`
   and `multi_category_complaints.json`.
4. If you want screenshot 16 (a drafted resolution), **configure a local
   Ollama** first — without a model the proposal is correctly refused at rule
   `G6` and there is nothing to show.

## Capture quality

- Full browser window, 1920×1080 or wider.
- PNG.
- **Use only the synthetic demonstration accounts.** No real citizen name,
  e-mail, phone number or address should appear in any image.
- Do not crop away the URL bar on screens where the route itself is the point
  (03, 05, 11, 13) — the route demonstrates the role separation.
