# Sample Test Data

Synthetic demonstration data for SAMADHAN.AI. **Nothing here is real.**

Every name is invented, every e-mail address uses the reserved `.invalid` top-level
domain (RFC 2606) so it can never resolve, every phone number is a non-allocated
placeholder, and every reference number is fictional. No row was copied from the
application database, from `mock_grievance_history.csv`, or from any other source
containing real or production records. No credential, token or password appears in
any file in this folder.

## Files

| File | What it is for |
|---|---|
| `citizens.json` | Four demonstration citizen accounts and the officer/admin roles they interact with |
| `single_category_complaints.json` | Complaints that name exactly one problem — the ordinary path |
| `multi_category_complaints.json` | Complaints naming several problems, including the mixed and unplaceable cases |
| `multi_department_routing.json` | Expected routing for the multi-issue examples, against the shipped V4 master |
| `officer_workflow.json` | A worked officer sequence: claim, task, verify, approve, escalate |
| `edge_cases.json` | Inputs the system is expected to refuse, question, or handle conservatively |

## How these relate to the automated suite

These files are **illustrative**, for a reviewer following the demo by hand. The
automated tests do **not** read them — each suite builds its own fixtures in a
disposable database, which is why the suite needs no setup. Where a value here
mirrors a test fixture, it is noted in the file.

## Category and department codes

Codes such as `C001` and `D021` are read from the shipped official datasets in
`hackfusion-data/HackFusion_Policy_Updates/V4/`. They are reproduced here only so a
reviewer can check the routing by hand; the application never hardcodes them.
