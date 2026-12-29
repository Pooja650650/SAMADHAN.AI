// ---------------------------------------------------------------------------
// LINKED TASKS UNDER ONE GRIEVANCE (schema version 5, HackFusion extension 03).
//
// WHAT THIS IS FOR. "One complaint can require several teams. Create linked
// tasks under the same grievance. Give each task an owner, a deadline and a
// status. Show which tasks can start now and which must wait." A burst pipe
// damages a road and a streetlight: Water repairs the pipe, Electricity can
// inspect the light in parallel, and the road repair must WAIT.
//
// THE GRIEVANCE IS NEVER SPLIT. A task is a unit of work BELONGING to a
// grievance; the complaint keeps its own id, status and history, and
// `grievance_tasks.grievance_id` is a real foreign key so a task can never
// float free of the case it serves.
//
// NO OWNER IS INVENTED. `owner_user_id` is NULLABLE and every task starts
// unassigned. Who should own a task is an unresolved policy question (G3) and
// nothing here answers it: a schema that defaulted an owner would be inventing
// an assignment rule, which is exactly what was ruled out.
//
// DEPARTMENT IS NOT A FOREIGN KEY, DELIBERATELY. `department_directory` is
// RELOADED from a CSV on every policy activation, so a hard constraint would
// make an activation fail - or block one that legitimately retires a
// department. This is the same decision data/migrations.js records for the
// other reloadable dataset tables; the id is validated against the active
// lookups in code instead.
//
// WHY A SEPARATE EVENT TABLE. "Keep the transfer history." A status column
// records where a task IS; it cannot record that it went A -> B -> A without
// progressing, which is the loop the brief asks us to detect and stop. The
// event table is APPEND-ONLY and is the evidence a loop detector reads.
//
// CYCLES ARE A CODE CONCERN, NOT A CONSTRAINT. The CHECK below refuses the one
// cycle SQL can see - a task depending on itself. A longer cycle needs a walk
// over the graph, which no CHECK can express; policy code owns that, and the
// event history is what it reasons from.
//
// FOREIGN KEYS ARE "NO ACTION", following data/evidenceStore.js: deleting a
// grievance that still owns a task FAILS rather than silently orphaning or
// erasing the work. Nothing in src/ deletes a grievance, so this can only fire
// during maintenance - which is precisely when a person should be told.
//
// The handle is INJECTED, never imported from db.js, so a test can pass a
// temporary database and this module can never reach the protected one.
// ---------------------------------------------------------------------------

/** Every state a task may be in. `blocked` is the safe default. */
export const TASK_STATUS_VALUES = Object.freeze([
  'blocked',
  'ready',
  'in_progress',
  'done',
  'cancelled',
])

/**
 * Every event a task's history may record.
 *
 * LOOP_STOPPED is the one the brief names by implication: "If departments keep
 * returning the same task to one another without progress, stop the transfers
 * and alert a senior officer." Recording it as its own event is what makes
 * "who took responsibility when the loop stopped" answerable afterwards.
 */
export const TASK_EVENT_VALUES = Object.freeze([
  'CREATED',
  'CLAIMED',
  'PROGRESSED',
  'TRANSFERRED',
  'COMPLETED',
  'CANCELLED',
  'LOOP_STOPPED',
])

const quoted = (values) => values.map((value) => `'${value}'`).join(',')

export const TASK_TABLES = [
  {
    name: 'grievance_tasks',
    sql: `
      CREATE TABLE IF NOT EXISTS grievance_tasks (
        id                 TEXT PRIMARY KEY,
        grievance_id       TEXT NOT NULL REFERENCES grievances(id),
        -- No foreign key: department_directory is reloaded on every policy
        -- activation. Validated against the active lookups in code.
        department_id      TEXT NOT NULL,
        title              TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'blocked',
        -- The task this one must wait for. Self-referencing, nullable, and
        -- NO ACTION: a prerequisite cannot be deleted out from under its
        -- dependant.
        depends_on_task_id TEXT REFERENCES grievance_tasks(id),
        -- ALWAYS NULL AT CREATION. No assignment rule exists to fill it.
        owner_user_id      TEXT REFERENCES users(id),
        -- Whether the grievance may be completed while this task is not.
        required           INTEGER NOT NULL DEFAULT 1,
        due_at             TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,

        CHECK (status IN (${quoted(TASK_STATUS_VALUES)})),
        CHECK (required IN (0, 1)),
        -- An identifier this application generated, not one a caller chose.
        CHECK (id GLOB 'TSK-*'),
        -- The only cycle a CHECK can see. Longer ones are a code concern.
        CHECK (depends_on_task_id IS NULL OR depends_on_task_id <> id)
      )`,
  },
  {
    name: 'grievance_task_events',
    sql: `
      CREATE TABLE IF NOT EXISTS grievance_task_events (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id            TEXT NOT NULL REFERENCES grievance_tasks(id),
        at                 TEXT NOT NULL,
        event              TEXT NOT NULL,
        -- Both nullable: a CREATED event has no previous department, and a
        -- CLAIMED one changes no department at all.
        from_department_id TEXT,
        to_department_id   TEXT,
        -- The human who acted, when there was one. NULL for a system event.
        actor_user_id      TEXT REFERENCES users(id),
        note               TEXT,

        CHECK (event IN (${quoted(TASK_EVENT_VALUES)}))
      )`,
  },
]

export const TASK_INDEXES = [
  {
    name: 'idx_grievance_tasks_grievance',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_tasks_grievance
          ON grievance_tasks (grievance_id, status)`,
  },
  {
    // The officer queue: this department's tasks, by state.
    name: 'idx_grievance_tasks_department',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_tasks_department
          ON grievance_tasks (department_id, status)`,
  },
  {
    // "Which tasks can start now": everything waiting on a given prerequisite.
    name: 'idx_grievance_tasks_depends',
    sql: `CREATE INDEX IF NOT EXISTS idx_grievance_tasks_depends
          ON grievance_tasks (depends_on_task_id)`,
  },
  {
    name: 'idx_task_events_task',
    sql: `CREATE INDEX IF NOT EXISTS idx_task_events_task
          ON grievance_task_events (task_id, at)`,
  },
]

/**
 * Create the task tables and indexes. Additive and idempotent.
 *
 * @returns {{tablesCreated: string[], indexesCreated: string[]}}
 */
export function createTaskSchema(db) {
  const applied = { tablesCreated: [], indexesCreated: [] }

  for (const table of TASK_TABLES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`)
      .get(table.name)
    if (!existed) applied.tablesCreated.push(table.name)
    db.exec(table.sql)
  }

  for (const index of TASK_INDEXES) {
    const existed = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`)
      .get(index.name)
    if (!existed) applied.indexesCreated.push(index.name)
    db.exec(index.sql)
  }

  return applied
}
