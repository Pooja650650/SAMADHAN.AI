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

const list = (label, values) => {
  if (!values || values.length === 0) return
  console.log(`  ${label}: ${values.join(', ')}`)
}

const forced = process.argv.slice(2).includes('--force')
let refused = false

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

  const { migration } = refused
    ? { migration: null }
    : initializeDatabase({ migrationCapability: createProductionMigrationCapability() })

  if (refused) {
    // Nothing further to report; the refusal above is the whole outcome.
  } else if (migration.migrated) {
    console.log(`[migrate] applied. schema version is now ${migration.version}.`)
    list('tables created', migration.applied?.tablesCreated)
    list('grievance columns added', migration.applied?.columnsAdded)
    list('user columns added', migration.applied?.userColumnsAdded)
    list('indexes created', migration.applied?.indexesCreated)
    const nothing =
      (migration.applied?.tablesCreated?.length ?? 0) === 0 &&
      (migration.applied?.columnsAdded?.length ?? 0) === 0 &&
      (migration.applied?.userColumnsAdded?.length ?? 0) === 0 &&
      (migration.applied?.indexesCreated?.length ?? 0) === 0
    if (nothing) {
      // The schema was already in place but carried no version marker - a
      // database created before this mechanism existed. Only the marker moved.
      console.log('  no schema object needed creating; the version marker was recorded')
    }
  } else {
    console.log(`[migrate] nothing to do. already at schema version ${migration.version}.`)
  }
} catch (error) {
  console.error(`[migrate] FAILED: ${error.message}`)
  // Only claim transactional safety when a transaction actually existed.
  // Telling the operator "nothing was half-applied" about a transaction that
  // never began is a guarantee this command did not make.
  //
  // The two failure shapes differ:
  //
  //   - A PATH-GUARD refusal is thrown before the connection is opened, so no
  //     transaction exists and the flag is absent.
  //   - A FUTURE-SCHEMA-VERSION rejection happens after the connection is open
  //     and after BEGIN IMMEDIATE, so a transaction DID exist and was rolled
  //     back. It carries the flag and is reported as a rollback.
  if (error?.migrationTransactionStarted) {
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
