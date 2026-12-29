// ---------------------------------------------------------------------------
// MIGRATION CAPABILITY TOKENS
//
// WHAT THIS IS. Permission to change the database schema, represented as an
// opaque object that must be PASSED to initializeDatabase(). Validation is by
// IDENTITY - the token must be one this module actually minted - so a plausible
// look-alike such as `{ label: 'production' }` is rejected. Nothing is read
// from the environment, so an exported shell variable cannot grant it.
//
// WHY NOT AN ENVIRONMENT VARIABLE. A variable is inherited by every child
// process and can be set by any code already running. It cannot express "this
// one call may migrate"; a token can, because it has to be handed over
// explicitly at the call site.
//
// WHAT THIS IS NOT - AND THIS MATTERS. It is NOT a security boundary. Any code
// that can import this module can mint a token, exactly as any code that can
// write to the database file can change it. What the token buys is that schema
// change becomes a DELIBERATE, GREPPABLE act at a named call site instead of a
// side effect of an import. The real boundary remains filesystem permissions.
//
// WHO MAY MINT. By convention, enforced statically by
// tests/testArchitecture.test.js rather than by the language:
//
//   createProductionMigrationCapability  - src/migrate.js      ONLY
//   createTestMigrationCapability        - testing/dbIsolation.js ONLY
//
// Ordinary application startup (src/boot.js) mints nothing, so a normal
// `npm start` carries no authority to alter the schema.
// ---------------------------------------------------------------------------

/**
 * Tokens this module minted. A WeakSet, so a token that goes out of scope is
 * collectable and membership cannot be forged by shape.
 */
const issued = new WeakSet()

/**
 * The subset of tokens that carry PRODUCTION authority.
 *
 * A second WeakSet rather than a string comparison on `origin`: membership is
 * decided by identity, so freezing an object with the right-looking `origin`
 * grants nothing.
 */
const productionIssued = new WeakSet()

function mint(origin, production) {
  const token = Object.freeze({ origin })
  issued.add(token)
  if (production) productionIssued.add(token)
  return token
}

/** Authority for the explicit migration command. Minted by src/migrate.js. */
export function createProductionMigrationCapability() {
  return mint('production:migrate-command', true)
}

/** Authority for a disposable test database. Minted by the isolation helper. */
export function createTestMigrationCapability() {
  return mint('test:isolation-helper', false)
}

/** Is this value a token this module minted? Identity, never shape. */
export function isMigrationCapability(value) {
  return typeof value === 'object' && value !== null && issued.has(value)
}

/** Is this a token that carries PRODUCTION authority? Identity, never shape. */
export function isProductionMigrationCapability(value) {
  return typeof value === 'object' && value !== null && productionIssued.has(value)
}

/**
 * May this capability migrate this target?
 *
 * PURE. It takes a boolean rather than a path, so the decision can be tested
 * exhaustively without naming - let alone opening - the protected database.
 *
 * The rule: any minted token may migrate an ordinary database; only a
 * PRODUCTION token may migrate the protected application database. A test
 * helper therefore cannot authorize a schema change to the real database even
 * if the Phase 1 path guard were somehow satisfied.
 *
 * This is defence in depth, not a security boundary: code that can import this
 * module can mint a production token. What it prevents is a test harness, or a
 * helper reused out of context, reaching the protected database by accident.
 *
 * @param {object}  args
 * @param {boolean} args.targetIsProtected Is the target the protected database?
 * @param {unknown} args.capability        The token offered, if any.
 */
export function isMigrationAuthorized({ targetIsProtected, capability }) {
  if (!isMigrationCapability(capability)) return false
  if (targetIsProtected) return isProductionMigrationCapability(capability)
  return true
}

/** Describes a token for logging. Never returns anything secret. */
export function describeMigrationCapability(value) {
  return isMigrationCapability(value) ? value.origin : 'none'
}
