// ---------------------------------------------------------------------------
// THE MIGRATION COMMAND - the only production path that may change the schema.
//
//   npm run migrate
//
// WHY A SEPARATE COMMAND. Starting the server and altering the database are
// different decisions with different risk, so they are different commands.
// src/boot.js calls initializeDatabase() with NO capability; if a migration is
// pending it refuses and names this command. Only here is a production
// capability minted, so "what can change my schema?" has one greppable answer.
//
// THIS FILE MUST IMPORT NOTHING STATICALLY from the application, for the same
// ES module ordering reason as boot.js: db.js has to be imported only after
// the path opt-in is set.
//
// Exit codes: 0 when the database is at the expected version (whether this run
// migrated it or found it already current), 1 on any failure.
// ---------------------------------------------------------------------------

process.env.SAMADHAN_ALLOW_APP_DB = '1'

const { createProductionMigrationCapability } = await import('./migrationCapability.js')
const { SCHEMA_VERSION } = await import('./data/migrations.js')
const { PROTECTED_DB_PATH, isProtectedDbPath } = await import('./dbPath.js')
const { config } = await import('./config.js')
const { initializeDatabase, closeDatabase } = await import('./db.js')
const { repairKnowledgeBaseIndex } = await import('./data/knowledgeBase.js')

const list = (label, values) => {
  if (!values || values.length === 0) return
  console.log(`  ${label}: ${values.join(', ')}`)
}

const forced = process.argv.slice(2).includes('--force')
let refused = false

// Exactly one of these describes where a failure happened. The catch below
// must not say "nothing was changed" once a migration has committed, nor claim
// a rolled-back transaction for a failure that happened afterwards.
//   none       - guard refusal, before any connection was opened
//   migration  - inside the migration transaction
//   committed  - migration settled; reporting its outcome
//   repair     - migration settled; now repairing the lexical index
let failureStage = 'none'

try {
  console.log(`[migrate] target database: ${config.dbPath}`)
  console.log(`[migrate] expected schema version: ${SCHEMA_VERSION}`)

  // DATABASE_PATH overrides the target. That is useful, and it is also how a
  // developer with a leftover exported variable ends up migrating a scratch
  // file, seeing a full success report, and believing the real database is
  // done. A custom target therefore has to be stated out loud and confirmed.
  if (!isProtectedDbPath(config.dbPath)) {
    console.warn('')
    console.warn('[migrate] WARNING: this is NOT the application database.')
    console.warn(`[migrate]   application database: ${PROTECTED_DB_PATH}`)
    console.warn(`[migrate]   target of this run:   ${config.dbPath}`)
    console.warn('[migrate] DATABASE_PATH is set, so a custom database is being used.')
    console.warn('')
    if (!forced) {
      console.error(
        '[migrate] Refusing to migrate a custom target without confirmation.\n' +
          '  - If this is what you want, re-run with --force:\n' +
          '        npm run migrate -- --force\n' +
          '  - If you meant the real application database, unset DATABASE_PATH first.\n' +
          'Nothing was created or modified.',
      )
      process.exitCode = 1
      refused = true
    } else {
      console.warn('[migrate] --force supplied; continuing against the custom target.')
    }
  }

  // From here on the schema is being examined. If initializeDatabase throws
  // from inside its transaction, it carries migrationTransactionStarted.
  failureStage = 'migration'
  const { db, migration } = refused
    ? { db: null, migration: null }
    : initializeDatabase({ migrationCapability: createProductionMigrationCapability() })

  // Any failure after this point happens with the migration already settled,
  // whether it applied changes or found the version already current.
  failureStage = 'committed'

  if (refused) {
    // Nothing further to report; the refusal above is the whole outcome.
  } else if (migration.migrated) {
    console.log(`[migrate] applied. schema version is now ${migration.version}.`)
    list('tables created', migration.applied?.tablesCreated)
    list('grievance columns added', migration.applied?.columnsAdded)
    list('user columns added', migration.applied?.userColumnsAdded)
    list('indexes created', migration.applied?.indexesCreated)

    // Schema version 2 reports separately: its objects are a knowledge base,
    // not more of the official-dataset foundation, and an operator should see
    // which of the two actually changed.
    const kb = migration.applied?.knowledgeBase
    if (kb) {
      list('knowledge-base tables created', kb.tablesCreated)
      list('knowledge-base indexes created', kb.indexesCreated)
      if (kb.ftsCreated) console.log('  knowledge-base lexical index: created')
      if (!kb.ftsAvailable) {
        console.warn(
          '  knowledge-base lexical index: SKIPPED - FTS5 is not available in this ' +
            'runtime. The tables exist and ingestion will work; lexical search will not.',
        )
      }
    }

    // Schema version 3 reports separately too, for the same reason.
    const evidence = migration.applied?.evidence
    if (evidence) {
      list('evidence tables created', evidence.tablesCreated)
      list('evidence indexes created', evidence.indexesCreated)
    }

    // Schema version 4: the policy version store. Its two column lists are
    // reported separately from the Phase 1 grievance/user columns, because
    // they are columns on the REFERENCE tables and an operator reading
    // "columns added" should not have to guess which table gained what.
    const policy = migration.applied?.policy
    if (policy) {
      list('policy tables created', policy.tablesCreated)
      list('policy indexes created', policy.indexesCreated)
      list('category_master columns added', policy.categoryColumnsAdded)
      list('department_directory columns added', policy.departmentColumnsAdded)
    }

    // Schema version 5: linked tasks, field verification and idempotent
    // submission. Reported under its own heading for the same reason as the
    // three above - an operator should be able to see which part moved.
    const tasks = migration.applied?.tasks
    if (tasks) {
      list('task/verification tables created', tasks.tablesCreated)
      list('task/verification indexes created', tasks.indexesCreated)
      list('grievance columns added', tasks.grievanceColumnsAdded)
      list('grievance_evidence columns added', tasks.evidenceColumnsAdded)
    }

    // Schema version 6: dynamic intake answers and their permanent history.
    const answers = migration.applied?.answers
    if (answers) {
      list('answer tables created', answers.tablesCreated)
      list('answer indexes created', answers.indexesCreated)
      list('answer columns added', answers.grievanceColumnsAdded)
    }

    // EVERY PHASE IS COUNTED HERE, not only the first.
    //
    // This used to count the version-1 arrays alone, so an upgrade that created
    // only later-version objects - a version-1 database gaining the knowledge
    // base, or a version-2 one gaining the evidence table - printed "no schema
    // object needed creating" immediately after listing what it had just
    // created.
    const nothing =
      (migration.applied?.tablesCreated?.length ?? 0) === 0 &&
      (migration.applied?.columnsAdded?.length ?? 0) === 0 &&
      (migration.applied?.userColumnsAdded?.length ?? 0) === 0 &&
      (migration.applied?.indexesCreated?.length ?? 0) === 0 &&
      (kb?.tablesCreated?.length ?? 0) === 0 &&
      (kb?.indexesCreated?.length ?? 0) === 0 &&
      (evidence?.tablesCreated?.length ?? 0) === 0 &&
      (evidence?.indexesCreated?.length ?? 0) === 0 &&
      (policy?.tablesCreated?.length ?? 0) === 0 &&
      (policy?.indexesCreated?.length ?? 0) === 0 &&
      (policy?.categoryColumnsAdded?.length ?? 0) === 0 &&
      (policy?.departmentColumnsAdded?.length ?? 0) === 0 &&
      (tasks?.tablesCreated?.length ?? 0) === 0 &&
      (tasks?.indexesCreated?.length ?? 0) === 0 &&
      (tasks?.grievanceColumnsAdded?.length ?? 0) === 0 &&
      (tasks?.evidenceColumnsAdded?.length ?? 0) === 0 &&
      (answers?.tablesCreated?.length ?? 0) === 0 &&
      (answers?.indexesCreated?.length ?? 0) === 0 &&
      (answers?.grievanceColumnsAdded?.length ?? 0) === 0
    if (nothing) {
      // The schema was already in place but carried no version marker - a
      // database created before this mechanism existed. Only the marker moved.
      console.log('  no schema object needed creating; the version marker was recorded')
    }
  } else {
    console.log(`[migrate] nothing to do. already at schema version ${migration.version}.`)
  }

  // THE LEXICAL INDEX IS REPAIRED EVEN WHEN NOTHING MIGRATED.
  //
  // A database migrated on a runtime without FTS5 still records the schema
  // version, so migrateIfNeeded short-circuits for ever and the index would
  // never appear - not even on a runtime that supports it. This is the
  // explicit repair path: idempotent, so an intact index costs two catalogue
  // lookups and reports nothing.
  if (!refused) {
    failureStage = 'repair'
    const index = repairKnowledgeBaseIndex(db)
    if (!index.available) {
      console.warn(
        '[migrate] knowledge-base lexical index: still unavailable - this runtime has no ' +
          'FTS5. Ingestion works; lexical search does not. Re-run this command on a ' +
          'runtime with FTS5 to build it.',
      )
    } else if (index.created || index.triggerCreated) {
      console.log(
        `[migrate] knowledge-base lexical index repaired (table=${index.created}, ` +
          `trigger=${index.triggerCreated}); rebuilt over ${index.indexed} existing chunks.`,
      )
    }
  }
} catch (error) {
  console.error(`[migrate] FAILED: ${error.message}`)
  // Four distinct failure shapes, each with a different truth about the
  // database. The stage is tracked by this command, not guessed from the
  // error: a repair failure carries no migrationTransactionStarted flag at
  // all, and saying "nothing was changed" for it would be a lie.
  if (failureStage === 'repair') {
    console.error(
      '[migrate] schema migration was ALREADY COMMITTED before this failure. ' +
        'The failure happened during lexical-index repair; that repair ran in ' +
        'its own savepoint and was rolled back, but the schema changes stand. ' +
        'Re-run this command to complete the repair.',
    )
  } else if (failureStage === 'committed') {
    console.error(
      '[migrate] schema migration was ALREADY COMMITTED before this failure. ' +
        'The schema changes stand; re-run this command to finish the post-migration work.',
    )
  } else if (error?.migrationTransactionStarted) {
    console.error(
      '[migrate] the schema changes run in a single transaction, which was rolled ' +
        'back, so nothing was half-applied.',
    )
  } else {
    console.error('[migrate] this failed before any schema work began; nothing was changed.')
  }
  process.exitCode = 1
} finally {
  closeDatabase()
}
