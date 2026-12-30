import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createTemporaryDatabase } from '../testing/dbIsolation.js'

const { config, openDatabase } = await createTemporaryDatabase({
  label: 'admin-password',
  env: {
    ADMIN_EMAIL: 'bootstrap.admin@example.invalid',
    ADMIN_NAME: 'Bootstrap Admin',
    ADMIN_PASSWORD: undefined,
  },
})

const { db } = await openDatabase()
const { ensureAdminUser, verifyPassword } = await import('../src/auth.js')
const { passwordValidationError } = await import('../src/validation.js')

it('validates configured admin passwords and hashes a generated strong one', () => {
  const configuredPassword = config.admin.password
  let result
  try {
    config.admin.password = 'weak-password-123'
    assert.throws(ensureAdminUser, /ADMIN_PASSWORD must include an uppercase letter/)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0)

    config.admin.password = ''
    result = ensureAdminUser()
  } finally {
    config.admin.password = configuredPassword
  }

  assert.equal(result.created, true)
  assert.equal(passwordValidationError(result.generatedPassword), null)
  assert.notEqual(result.user.passwordHash, result.generatedPassword)
  assert.ok(verifyPassword(result.generatedPassword, result.user.passwordHash))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1)
})
