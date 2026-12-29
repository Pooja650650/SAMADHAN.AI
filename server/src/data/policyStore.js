// ---------------------------------------------------------------------------
// THE VERSION-KEYED POLICY SNAPSHOT STORE (schema version 4).
//
// WHAT A "POLICY VERSION" IS. The HackFusion live-policy lab supplies complete
// replacement snapshots - V2, V3, V4 - each made of FOUR configuration files:
//
//     grievance_category_master.csv   the policy source of truth
//     department_directory.csv        routing targets
//     local_rules.csv                 per (category_id, taluka) overrides
//     fields.csv                      the intake questions that version asks
//
// A version is activated as a whole or not at all. `policy_versions` records
// which ones this database has seen and which ONE is in effect now.
//
// WHY THE ACTIVE POINTER IS AN INDEX, NOT A CONVENTION. Two active versions
// would mean two different answers to "what is the SLA for C001", and nothing
// would report the contradiction - the first row read would silently win. A
// partial UNIQUE index makes a second active row impossible at the storage
// layer, so the invariant holds even against a future caller that forgets it.
//
// WHY local_rules AND fields ARE KEYED BY VERSION AND KEPT. They are new
// tables, so nothing reads them yet and accumulating rows breaks no existing
// query. Keeping every version's rows is what makes the version log real: an
// operator can see what V2 asked for after V3 is live. The category master and
// the department directory are different - they are READ BY buildLookups()
// through `SELECT *`, and every policy module in the system goes through that
// snapshot. Those two therefore stay the ACTIVE PROJECTION: replaced on
// activation, tagged with `policy_version` so a reader can always tell which
// snapshot produced the rows in front of them.
//
// WHAT THIS MODULE NEVER TOUCHES.
//   grievance_history  the original 800 synthetic rows are retrieval evidence,
//                      not policy. The README is explicit: "Keep the original
//                      800 history rows for retrieval." No statement here
//                      names that table, and a test asserts it.
//   policy_cases.csv   8,000 test examples per version. Never policy, never
//                      history, never imported.
//   any application table (grievances, users, timeline_events, ...).
//
// THE HANDLE IS ALWAYS INJECTED, never imported from db.js, for the same
// reason data/evidenceStore.js and data/riskStats.js inject theirs: the test
// suite passes a temporary database, and a module that opened its own could
// reach the protected application database.
// ---------------------------------------------------------------------------

/** The only two states a known version can be in. */
export const POLICY_VERSION_STATUS = Object.freeze({
  ACTIVE: 'active',
  SUPERSEDED: 'superseded',
})

/** Tables created by schema version 4, in creation order. */
export const POLICY_TABLES = [
  {
    name: 'policy_versions',
    sql: `
      CREATE TABLE IF NOT EXISTS policy_versions (
        version           TEXT PRIMARY KEY,
        status            TEXT NOT NULL,
        fingerprint       TEXT NOT NULL,
        category_count    INTEGER NOT NULL,
        department_count  INTEGER NOT NULL,
        local_rule_count  INTEGER NOT NULL,
        field_count       INTEGER NOT NULL,
        activated_at      TEXT NOT NULL,
        activated_by      TEXT,
        superseded_at     TEXT,
        notes             TEXT,

        CHECK (status IN ('active', 'superseded')),
        -- A version label, not a path. The route also validates this, but the
        -- storage layer refuses a traversal attempt independently.
        CHECK (version GLOB 'V[0-9]*' AND length(version) BETWEEN 2 AND 8),
        CHECK (category_count >= 0 AND department_count >= 0),
        CHECK (local_rule_count >= 0 AND field_count >= 0)
      )`,
  },
  {
    name: 'policy_local_rules',
    sql: `
      CREATE TABLE IF NOT EXISTS policy_local_rules (
        policy_version TEXT NOT NULL,
        category_id    TEXT NOT NULL,
        taluka         TEXT NOT NULL,
        department_id  TEXT NOT NULL,
        sla_days       INTEGER NOT NULL,
        require_review INTEGER NOT NULL DEFAULT 0,
        loaded_at      TEXT NOT NULL,

        -- "At most one row per exact (category_id, taluka)" is a rule from the
        -- supplied README. Expressed as the primary key so a duplicate cannot
        -- be stored even if validation were bypassed.
        PRIMARY KEY (policy_version, category_id, taluka),

        CHECK (sla_days > 0),
        CHECK (require_review IN (0, 1))
      )`,
  },
  {
    name: 'policy_fields',
    sql: `
      CREATE TABLE IF NOT EXISTS policy_fields (
        policy_version  TEXT NOT NULL,
        field_id        TEXT NOT NULL,
        prompt          TEXT NOT NULL,
        -- "constraint" is a reserved word in SQLite, hence the suffix. The CSV
        -- column is still named constraint; the mapping is in policySchema.js.
        type            TEXT NOT NULL,
        constraint_text TEXT,
        loaded_at       TEXT NOT NULL,

        PRIMARY KEY (policy_version, field_id),
        CHECK (type IN ('text', 'integer', 'boolean', 'enum'))
      )`,
  },
]

export const POLICY_INDEXES = [
  {
    name: 'idx_policy_versions_single_active',
    // THE INVARIANT, ENFORCED BY STORAGE: at most one active version, ever.
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_versions_single_active
          ON policy_versions (status) WHERE status = 'active'`,
  },
  {
    name: 'idx_policy_local_rules_version',
    sql: `CREATE INDEX IF NOT EXISTS idx_policy_local_rules_version
          ON policy_local_rules (policy_version, category_id)`,
  },
  {
    name: 'idx_policy_fields_version',
    sql: `CREATE INDEX IF NOT EXISTS idx_policy_fields_version
          ON policy_fields (policy_version)`,
  },
]

/**
 * Columns added to the existing `category_master` table.
 *
 * All nullable with no default, exactly as every earlier migration's new
 * columns are: a row loaded from the original V1 three-file dataset genuinely
 * has no required_fields, no evidence_mode and no escalation_hours, and NULL
 * is the honest value for "this version did not define one". A default of ''
 * would assert the opposite.
 */
export const NEW_CATEGORY_MASTER_COLUMNS = [
  { name: 'required_fields', definition: 'TEXT' },
  { name: 'evidence_mode', definition: 'TEXT' },
  { name: 'escalation_hours', definition: 'TEXT' },
  { name: 'policy_version', definition: 'TEXT' },
]

/** Columns added to the existing `department_directory` table. */
export const NEW_DEPARTMENT_DIRECTORY_COLUMNS = [{ name: 'policy_version', definition: 'TEXT' }]

const bit = (value) => (value ? 1 : 0)

function hasTable(db, name) {
  return Boolean(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(name),
  )
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)
}

/**
 * Create the schema-version-4 objects. Additive and idempotent.
 *
 * The two column loops are SKIPPED when their table is absent, the same
 * tolerance applyPhase1MigrationBody already applies to `users`: narrow
 * fixture databases carry only the tables one suite needs, and a migration
 * that demanded a table it never previously required would break them.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[],
 *            categoryColumnsAdded: string[], departmentColumnsAdded: string[]}}
 */
export function createPolicySchema(db) {
  const applied = {
    tablesCreated: [],
    indexesCreated: [],
    categoryColumnsAdded: [],
    departmentColumnsAdded: [],
  }

  for (const table of POLICY_TABLES) {
    if (!hasTable(db, table.name)) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const [table, columns, key] of [
    ['category_master', NEW_CATEGORY_MASTER_COLUMNS, 'categoryColumnsAdded'],
    ['department_directory', NEW_DEPARTMENT_DIRECTORY_COLUMNS, 'departmentColumnsAdded'],
  ]) {
    if (!hasTable(db, table)) continue
    for (const column of columns) {
      if (!hasColumn(db, table, column.name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column.name} ${column.definition}`)
        applied[key].push(column.name)
      }
    }
  }

  for (const index of POLICY_INDEXES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The version in effect, or null when none has been activated. */
export function getActiveVersion(db) {
  return (
    db
      .prepare(
        `SELECT version, status, fingerprint, category_count, department_count,
                local_rule_count, field_count, activated_at, activated_by, superseded_at, notes
         FROM policy_versions WHERE status = 'active'`,
      )
      .get() ?? null
  )
}

/** Every version this database has activated, newest activation first. */
export function listVersions(db) {
  return db
    .prepare(
      `SELECT version, status, fingerprint, category_count, department_count,
              local_rule_count, field_count, activated_at, activated_by, superseded_at, notes
       FROM policy_versions ORDER BY activated_at DESC, version DESC`,
    )
    .all()
}

/** Local rules stored for one version. Diagnostics and tests. */
export function getLocalRules(db, version) {
  return db
    .prepare(
      `SELECT policy_version, category_id, taluka, department_id, sla_days, require_review
       FROM policy_local_rules WHERE policy_version = ? ORDER BY category_id, taluka`,
    )
    .all(version)
}

/**
 * The local rule for one category in one taluka under the ACTIVE version.
 *
 * EXACT MATCH ON BOTH KEYS, which is the supplied README's wording: "at most
 * one row per exact (category_id, taluka)". No LOWER(), no LIKE, no fuzzy
 * fallback - the taluka passed in is already the OFFICIAL spelling, because
 * policy/locationResolver.js is the only thing that produces one and it
 * matches rather than guesses. Relaxing the comparison here would let a
 * near-miss reroute a complaint under a rule written for somewhere else.
 *
 * SCOPED TO THE ACTIVE VERSION BY JOIN, not by a caller-supplied version
 * string. A superseded version's rules stay readable through getLocalRules()
 * for the version log, and can never be applied to a live complaint by
 * accident.
 *
 * @returns the row, or null when this category and place have no local rule -
 *          which the README defines as "master defaults".
 */
export function getActiveLocalRule(db, categoryId, taluka) {
  if (typeof categoryId !== 'string' || categoryId.trim() === '') return null
  if (typeof taluka !== 'string' || taluka.trim() === '') return null

  return (
    db
      .prepare(
        `SELECT r.policy_version, r.category_id, r.taluka, r.department_id,
                r.sla_days, r.require_review
         FROM policy_local_rules r
         JOIN policy_versions v
           ON v.version = r.policy_version AND v.status = 'active'
         WHERE r.category_id = ? AND r.taluka = ?`,
      )
      .get(categoryId.trim(), taluka.trim()) ?? null
  )
}

/** Field definitions stored for one version. Diagnostics and tests. */
export function getFields(db, version) {
  return db
    .prepare(
      `SELECT policy_version, field_id, prompt, type, constraint_text
       FROM policy_fields WHERE policy_version = ? ORDER BY field_id`,
    )
    .all(version)
}

// ---------------------------------------------------------------------------
// The one write path
// ---------------------------------------------------------------------------

const INSERT_CATEGORY = `
  INSERT INTO category_master (
    category_id, category, subcategory, responsible_department_id,
    responsible_department, default_assignee, sla_days, sensitive,
    identity_hiding, default_priority, auto_resolution_allowed, policy_note,
    source_file, loaded_at,
    required_fields, evidence_mode, escalation_hours, policy_version
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const INSERT_DEPARTMENT = `
  INSERT INTO department_directory (
    department_id, department_name, service_scope, jurisdiction_type,
    jurisdiction_mapping, contact_email_demo, contact_channel, mock_webhook_id,
    is_real_contact, notes, source_file, loaded_at, policy_version
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const INSERT_LOCAL_RULE = `
  INSERT INTO policy_local_rules (
    policy_version, category_id, taluka, department_id, sla_days, require_review, loaded_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?)`

const INSERT_FIELD = `
  INSERT INTO policy_fields (
    policy_version, field_id, prompt, type, constraint_text, loaded_at
  ) VALUES (?, ?, ?, ?, ?, ?)`

/**
 * Apply one validated snapshot and switch the active pointer. ONE TRANSACTION.
 *
 * EVERYTHING OR NOTHING. The category master, the department directory, this
 * version's local rules and fields, the demotion of the previous active
 * version and the promotion of this one all commit together or all roll back.
 * A failure therefore leaves the PREVIOUS policy exactly as it was - which is
 * the supplied README's rule: "Never partially apply an update."
 *
 * RE-APPLYING THE SAME VERSION IS SAFE. The version's own local-rule and field
 * rows are deleted before insertion, so re-activating V3 after V4 replaces V3's
 * rows rather than colliding with them. Other versions' rows are untouched.
 *
 * `grievance_history` is not named anywhere in this function, and must not be.
 *
 * THE SUCCESS AUDIT IS WRITTEN INSIDE THIS TRANSACTION, not after it. An
 * audit row committed separately could survive a rolled-back activation, or
 * be lost by a crash between the two commits; either way the trail would
 * describe something that did not happen. data/loader.js writes its own
 * success audit the same way, and for the same reason.
 *
 * @param {object} db        injected handle
 * @param {object} snapshot  mapped rows from policySchema.js
 * @param {object} meta      { version, fingerprint, loadedAt, activatedBy, notes, files }
 * @returns {{version: string, counts: object}}
 */
export function applySnapshot(db, snapshot, meta) {
  const { version, fingerprint, loadedAt, activatedBy = null, notes = null, files = [] } = meta

  const insertCategory = db.prepare(INSERT_CATEGORY)
  const insertDepartment = db.prepare(INSERT_DEPARTMENT)
  const insertLocalRule = db.prepare(INSERT_LOCAL_RULE)
  const insertField = db.prepare(INSERT_FIELD)

  db.exec('BEGIN')
  try {
    // --- the active projection, replaced outright -------------------------
    //
    // DELETE + INSERT rather than upsert, for the reason data/loader.js gives:
    // a category removed by a newer snapshot must not linger. A stale
    // sensitive row left behind would be a silent safety failure.
    db.exec('DELETE FROM category_master')
    for (const row of snapshot.categories) {
      insertCategory.run(
        row.category_id,
        row.category,
        row.subcategory,
        row.responsible_department_id,
        row.responsible_department,
        row.default_assignee,
        row.sla_days,
        bit(row.sensitive),
        bit(row.identity_hiding),
        row.default_priority,
        bit(row.auto_resolution_allowed),
        row.policy_note,
        row.source_file,
        loadedAt,
        row.required_fields,
        row.evidence_mode,
        row.escalation_hours,
        version,
      )
    }

    db.exec('DELETE FROM department_directory')
    for (const row of snapshot.departments) {
      insertDepartment.run(
        row.department_id,
        row.department_name,
        row.service_scope,
        row.jurisdiction_type,
        row.jurisdiction_mapping,
        row.contact_email_demo,
        row.contact_channel,
        row.mock_webhook_id,
        bit(row.is_real_contact),
        row.notes,
        row.source_file,
        loadedAt,
        version,
      )
    }

    // --- this version's own rows, kept alongside the others ---------------
    db.prepare('DELETE FROM policy_local_rules WHERE policy_version = ?').run(version)
    for (const row of snapshot.localRules) {
      insertLocalRule.run(
        version,
        row.category_id,
        row.taluka,
        row.department_id,
        row.sla_days,
        bit(row.require_review),
        loadedAt,
      )
    }

    db.prepare('DELETE FROM policy_fields WHERE policy_version = ?').run(version)
    for (const row of snapshot.fields) {
      insertField.run(version, row.field_id, row.prompt, row.type, row.constraint_text, loadedAt)
    }

    // --- the pointer ------------------------------------------------------
    //
    // Demote FIRST. The partial unique index permits exactly one active row,
    // so promoting before demoting would fail on the index - which is the
    // check working, but it is clearer to order the statements correctly than
    // to rely on an error.
    db.prepare(
      `UPDATE policy_versions SET status = 'superseded', superseded_at = ?
       WHERE status = 'active' AND version <> ?`,
    ).run(loadedAt, version)

    db.prepare(
      `INSERT INTO policy_versions (
         version, status, fingerprint, category_count, department_count,
         local_rule_count, field_count, activated_at, activated_by, superseded_at, notes
       ) VALUES (?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(version) DO UPDATE SET
         status = 'active',
         fingerprint = excluded.fingerprint,
         category_count = excluded.category_count,
         department_count = excluded.department_count,
         local_rule_count = excluded.local_rule_count,
         field_count = excluded.field_count,
         activated_at = excluded.activated_at,
         activated_by = excluded.activated_by,
         superseded_at = NULL,
         notes = excluded.notes`,
    ).run(
      version,
      fingerprint,
      snapshot.categories.length,
      snapshot.departments.length,
      snapshot.localRules.length,
      snapshot.fields.length,
      loadedAt,
      activatedBy,
      notes,
    )

    // --- the audit trail, in the same transaction -------------------------
    //
    // Reuses `dataset_loads`, which already exists for exactly this purpose:
    // "which dataset load produced the current reference data". A policy
    // activation is such a load, so it belongs in the same trail rather than
    // in a second table telling a parallel story.
    // Skipped when the table is absent, the same tolerance createPolicySchema
    // applies to the two column loops: narrow fixture databases carry only
    // the tables one suite needs, and a missing audit table must not make a
    // valid activation impossible to test.
    if (files.length > 0 && hasTable(db, 'dataset_loads')) {
      const auditInsert = db.prepare(
        `INSERT INTO dataset_loads (file, sha256, row_count, validation_passed, notes, loaded_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      for (const file of files) {
        auditInsert.run(file.file, file.sha256, file.rowCount, `activated ${version}`, loadedAt)
      }
    }

    db.exec('COMMIT')
  } catch (error) {
    // Best-effort rollback. If it fails too, the ORIGINAL error is what
    // explains the problem and must not be replaced - the same stance
    // data/loader.js takes.
    try {
      db.exec('ROLLBACK')
    } catch {
      /* transaction already resolved */
    }
    throw error
  }

  return {
    version,
    counts: {
      categories: snapshot.categories.length,
      departments: snapshot.departments.length,
      localRules: snapshot.localRules.length,
      fields: snapshot.fields.length,
    },
  }
}
