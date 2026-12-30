import 'dotenv/config'

// ---------------------------------------------------------------------------
// The supported way to start the API server.
//
// WHY A LAUNCHER EXISTS. Two things must happen before the application's
// module graph is evaluated, and neither can be done from inside index.js:
//
//   1. db.js refuses to open the protected application database unless
//      SAMADHAN_ALLOW_APP_DB=1 is set.
//   2. repository.js prepares statements at import time, so the database must
//      already be OPEN before index.js's static imports are evaluated.
//
// ES module static imports are hoisted and evaluated BEFORE any statement in
// the importing module, so index.js cannot set a variable or open a database
// "first" - its own imports have already run. A dynamic import is the fix: the
// two steps below complete, and only then is index.js (with its whole static
// graph) evaluated.
//
// THIS FILE MUST IMPORT NOTHING STATICALLY from the application. A static
// import of db.js, repository.js or anything that reaches them would
// reintroduce exactly the ordering problem described above.
//
// NO MIGRATION AUTHORITY. initializeDatabase() is called with NO capability,
// so starting the server can never change the schema. If a migration is
// pending, startup refuses and names "npm run migrate". That separation is
// deliberate: "run the server" must not silently mean "alter the database".
//
// The opt-in below is an accident guard, not a security capability: any code
// in the process can set the same variable, and a child process inherits it.
// ---------------------------------------------------------------------------

process.env.SAMADHAN_ALLOW_APP_DB = '1'

const { initializeDatabase } = await import('./db.js')

// A refusal here - a protected path without the opt-in, or a pending
// migration - is an ordinary operator situation, not a crash. It is reported
// as a plain message with a non-zero exit code, rather than as an unhandled
// rejection wrapped in a stack trace that buries the one line that matters.
try {
  initializeDatabase()
} catch (error) {
  console.error(`\nCannot start: ${error.message}\n`)
  process.exitCode = 1
}

// index.js opens no database of its own, but importing it seeds, reads and
// starts serving. It must not be evaluated at all when the database is not
// ready.
if (process.exitCode !== 1) {
  await import('./index.js')
}
