import crypto from 'node:crypto'
import { Router } from 'express'
import { ROLES, hashPassword, publicUser } from '../auth.js'
import { getLookups } from '../data/lookupStore.js'
import { HttpError } from '../errors.js'
import { NOTIFY_PROVENANCE, notifyWithPolicy } from '../notifyPolicy.js'
import {
  dispatchEmailInBackground,
  emailOfficerDepartmentAssigned,
} from '../email/triggers.js'
import {
  createUser,
  findUserByEmail,
  listOfficers,
  updateOfficerProfile,
} from '../repository.js'
import { clean, isValidEmail, normalizeEmail, requireFields } from '../validation.js'

// ---------------------------------------------------------------------------
// Officer onboarding. ADMIN ONLY, by mount (decision D-4).
//
// WHY A SEPARATE ROUTER. /api/auth is mounted WITHOUT a guard, because
// register and login must be reachable by an anonymous caller. Putting officer
// creation there would mean one unguarded router holding a privileged route,
// and one forgotten middleware away from letting anybody mint an officer.
// This router is mounted behind requireAuth + requireAdmin in index.js, so the
// guarantee is structural rather than per-route.
//
// WHAT AN ADMIN MAY AND MAY NOT DO
//   MAY   create an officer account and set its department.
//   MAY   read duplicate suggestions and decision history (see duplicates.js).
//   MAY NOT confirm or dismiss a duplicate - decision D-5. There is no route
//         anywhere that lets an admin do so, and requireOfficerForDepartments
//         refuses an admin like any other non-officer.
//
// CREDENTIAL PROVISIONING
//   The admin supplies the initial password, and it is held to EXACTLY the
//   rules public registration already enforces: at least 8 characters, at most
//   200, hashed with the same hashPassword used everywhere else. No password
//   is generated, defaulted, printed, logged or returned - nothing weaker than
//   the existing convention was invented for this path.
//
// SELF-SERVICE IS IMPOSSIBLE BY CONSTRUCTION
//   /api/auth/register hard-codes role 'citizen' and never reads body.role.
//   repository.updateUser has no branch for `role` or `department_id`, so no
//   existing write path can change either after creation. An officer therefore
//   cannot promote themselves or move department, and neither can a citizen.
// ---------------------------------------------------------------------------

export const officersRouter = Router()

/**
 * Validate a department id against the AUTHORITATIVE directory.
 *
 * The Category Master and Department Directory are the source of truth, and
 * they are loaded from the official datasets. If they are not loaded we cannot
 * prove a department exists, so creation is refused rather than accepting an
 * id that might name nothing. Fail closed, and say why.
 */
function requireKnownDepartment(departmentId) {
  const lookups = getLookups()
  if (!lookups || lookups.ready !== true) {
    throw new HttpError(
      503,
      'Official department data is not loaded, so a department cannot be verified.',
    )
  }
  if (!lookups.getDepartment(departmentId)) {
    throw new HttpError(400, 'That department does not exist in the official directory.')
  }
  return departmentId
}

// POST /api/officers - create an officer account in a named department.
officersRouter.post('/', (req, res) => {
  const body = req.body ?? {}
  requireFields(body, ['name', 'email', 'password', 'departmentId'])

  const name = clean(body.name, 120)
  const email = normalizeEmail(body.email)
  const phone = clean(body.phone, 40) || null
  const password = String(body.password ?? '')
  const departmentId = clean(body.departmentId, 32)

  if (!name) throw new HttpError(400, 'Name cannot be empty.')
  if (!isValidEmail(email)) throw new HttpError(400, 'Please enter a valid email address.')
  // Identical to the public registration rules; nothing weaker.
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters long.')
  if (password.length > 200) throw new HttpError(400, 'Password is too long.')
  if (findUserByEmail(email)) throw new HttpError(409, 'An account with this email already exists.')

  requireKnownDepartment(departmentId)

  const now = new Date().toISOString()
  const user = createUser({
    id: `USR-${crypto.randomUUID()}`,
    name,
    email,
    phone,
    passwordHash: hashPassword(password),
    // Set HERE and nowhere else. A caller cannot influence either value: both
    // are literals, and body.role is never read.
    role: ROLES.OFFICER,
    departmentId,
    createdAt: now,
    updatedAt: now,
  })

  const dept = getLookups()?.getDepartment?.(departmentId)
  notifyWithPolicy(
    {
      userId: user.id,
      grievanceId: null,
      title: 'Department assigned',
      message: `Your officer account has been assigned to ${dept?.department_name ?? departmentId}.`,
      type: 'assigned',
      createdAt: now,
    },
    { actor: 'HUMAN_OFFICER', provenance: NOTIFY_PROVENANCE.DIRECTORY },
  )
  dispatchEmailInBackground(
    emailOfficerDepartmentAssigned({
      userId: user.id,
      email: user.email,
      departmentId,
      departmentName: dept?.department_name ?? departmentId,
      updated: false,
      at: now,
    }),
  )

  // publicUser, so no password hash leaves the server. No session is created:
  // an admin provisions the account, the officer signs in themselves.
  res.status(201).json({ data: publicUser(user) })
})

// GET /api/officers - roster, for an admin to see who can decide.
officersRouter.get('/', (req, res) => {
  const data = listOfficers().map(publicUser)
  res.json({ data, meta: { count: data.length } })
})

// ---------------------------------------------------------------------------
// PATCH /api/officers/:id - correct an officer's name, email or department.
//
// WHY AN ADMIN NEEDS THIS. An officer account was write-once: a mistyped email
// meant the officer could never sign in and the account could only be
// abandoned, and an officer who moved department had to be recreated.
//
// THREE FIELDS, AND THE REST ARE NOT FIELDS AT ALL. role, id, password and
// created_at are never read from the body - not validated and rejected, simply
// never looked at - so no spelling of them in a request can reach the database.
// repository.updateOfficerProfile builds its own column list from the three
// values below and carries `role = 'officer'` in its WHERE clause.
//
// THE DEPARTMENT IS VALIDATED AGAINST THE OFFICIAL DIRECTORY, through the same
// requireKnownDepartment() that creation uses - never against a list in this
// file. If the directory is not loaded the edit is refused rather than
// accepting an id that might name nothing.
//
// WHAT A DEPARTMENT CHANGE DOES, AND DOES NOT DO. It updates one column in
// `users`. It moves no complaint: nothing links an officer ACCOUNT to a
// grievance - `assigned_to` is free text with no foreign key - and
// duplicate_decisions.decided_department_id is a snapshot of where a decision
// was made, which stays true for ever. What it DOES change, immediately, is
// what the officer can see: requireAuth rebuilds req.user from a JOIN against
// `users` on every request, so the next call they make is scoped to the new
// department and can no longer reach the old one.
// ---------------------------------------------------------------------------
officersRouter.patch('/:id', (req, res) => {
  const id = clean(req.params.id, 80)
  if (!id) throw new HttpError(400, 'An officer id is required.')

  const body = req.body ?? {}
  const fields = {}

  if (body.name !== undefined) {
    const name = clean(body.name, 120)
    if (!name) throw new HttpError(400, 'Name cannot be empty.')
    fields.name = name
  }

  if (body.email !== undefined) {
    const email = normalizeEmail(body.email)
    if (!isValidEmail(email)) throw new HttpError(400, 'Please enter a valid email address.')
    fields.email = email
  }

  if (body.departmentId !== undefined) {
    const departmentId = clean(body.departmentId, 32)
    if (!departmentId) throw new HttpError(400, 'A department is required.')
    requireKnownDepartment(departmentId)
    fields.departmentId = departmentId
  }

  if (Object.keys(fields).length === 0) {
    throw new HttpError(400, 'Nothing to update. Send a name, an email or a department.')
  }

  const outcome = updateOfficerProfile(id, fields)

  if (outcome.reason === 'NOT_FOUND') {
    // Same sentence for a citizen id, an admin id and an id that does not
    // exist, so this endpoint cannot be used to discover which accounts exist.
    throw new HttpError(404, 'No officer account with that id.')
  }
  if (outcome.reason === 'EMAIL_TAKEN') {
    throw new HttpError(409, 'Another account already uses this email address.')
  }

  if (fields.departmentId) {
    const dept = getLookups()?.getDepartment?.(fields.departmentId)
    const now = new Date().toISOString()
    notifyWithPolicy(
      {
        userId: outcome.updated.id,
        grievanceId: null,
        title: 'Department updated',
        message: `Your account is now assigned to ${dept?.department_name ?? fields.departmentId}.`,
        type: 'assigned',
        createdAt: now,
      },
      { actor: 'HUMAN_OFFICER', provenance: NOTIFY_PROVENANCE.DIRECTORY },
    )
    dispatchEmailInBackground(
      emailOfficerDepartmentAssigned({
        userId: outcome.updated.id,
        email: outcome.updated.email,
        departmentId: fields.departmentId,
        departmentName: dept?.department_name ?? fields.departmentId,
        updated: true,
        at: now,
      }),
    )
  }

  res.json({ data: publicUser(outcome.updated) })
})
