// ---------------------------------------------------------------------------
// Where each role lives in the app.
//
// WHY THIS EXISTS. Before Stage 2B-3 the rule "admin goes to /, everyone else
// goes to /user" was written out separately in Login.jsx, Register.jsx and
// RequireAuth.jsx. That was correct while there were exactly two roles. Adding
// `officer` broke it in a way that is easy to miss and unpleasant to hit: an
// officer landing on / is bounced by RequireAuth to /user, which rejects them
// too and bounces them back - an endless redirect, not an error message.
//
// One function, used by all three, so a fourth role can never reintroduce it.
// ---------------------------------------------------------------------------

export const ROLE_HOME = Object.freeze({
  admin: '/',
  officer: '/officer',
  citizen: '/user',
})

/**
 * The landing route for a signed-in user.
 *
 * Falls back to the citizen area for an unknown or missing role: it is the
 * least privileged surface, and every page inside it is guarded again on the
 * server regardless.
 */
export function homeForRole(role) {
  return ROLE_HOME[role] ?? '/user'
}

export function homeFor(user) {
  return homeForRole(user?.role)
}
