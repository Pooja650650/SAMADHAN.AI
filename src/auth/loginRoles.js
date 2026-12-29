// ---------------------------------------------------------------------------
// The three ways in to the portal - a UI ENTRY POINT, NOT A PERMISSION.
//
// WHAT THIS IS. The sign-in screen first asks "how do you want to access the
// portal?" and then shows the form for that choice. The choice only decides
// which form and wording are shown.
//
// WHAT IT IS NOT. It is never sent to the server and it never grants anything.
// There is one login endpoint (POST /api/auth/login) and it reads the role off
// the ACCOUNT: the server is the only source of truth for who someone is, and
// every route behind the sign-in is authorised again there (requireRole).
//
// SO THE CHOICE IS CHECKED AGAINST THE ACCOUNT AFTER SIGN-IN. If the account's
// role is not the one the person chose, the frontend signs them out at once
// and sends them back to the role chooser - see entryMatchesRole and Login.jsx.
// This stops a person arriving at a portal they were not looking for; it is
// not what protects the data.
//
// The ids deliberately equal the role names the server issues (ROLES in
// server/src/auth.js) so there is nothing to map and nothing to drift. This
// module defines no new role and no new permission.
// ---------------------------------------------------------------------------

export const LOGIN_ROLES = Object.freeze({
  citizen: Object.freeze({ id: 'citizen', accountRole: 'citizen', icon: 'users', canRegister: true }),
  officer: Object.freeze({ id: 'officer', accountRole: 'officer', icon: 'briefcase', canRegister: false }),
  admin: Object.freeze({ id: 'admin', accountRole: 'admin', icon: 'shield', canRegister: false }),
})

/** In the order the cards are shown. */
export const LOGIN_ROLE_IDS = Object.freeze(Object.keys(LOGIN_ROLES))

/**
 * Is this one of the three entry points?
 *
 * OWN-PROPERTY LOOKUP ONLY. The value comes from the address bar, and a plain
 * LOGIN_ROLES[value] would also answer for 'constructor' or '__proto__'.
 */
export function isLoginRole(value) {
  return typeof value === 'string' && Object.hasOwn(LOGIN_ROLES, value)
}

/** The address of one role's sign-in form. */
export function loginPath(id) {
  return `/login/${id}`
}

/**
 * Does the account the server just authenticated belong to the chosen entry?
 *
 * `accountRole` is what the SERVER returned. Anything unknown or missing is a
 * mismatch, never a match.
 */
export function entryMatchesRole(entryId, accountRole) {
  return isLoginRole(entryId) && LOGIN_ROLES[entryId].accountRole === accountRole
}
