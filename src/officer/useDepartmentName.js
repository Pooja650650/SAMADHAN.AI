import { useEffect, useState } from 'react'
import { api } from '../api/client'

// ---------------------------------------------------------------------------
// Resolve the officer's OWN department id into its official name.
//
// WHY A LOOKUP AND NOT A NEW FIELD ON THE SESSION. The session payload
// (server/src/auth.js publicUser) carries `departmentId` and nothing else, and
// that payload is shared by citizens and admins. Adding a name to it would
// change an authentication response that three roles depend on, to solve a
// display problem on one page. GET /api/departments already answers this for
// any signed-in user (server/src/index.js:195), so this asks that instead.
//
// THIS IS DISPLAY ONLY. The server scopes every officer query from the session
// (req.user.departmentId); nothing here is ever sent back as a scope, and a
// failed lookup degrades to showing the id rather than blocking the page.
//
// THE RESOLVED ID IS STORED BESIDE THE NAME, and the name is DERIVED by
// comparing it to the id being asked about. Clearing the name on a change of
// id would mean calling setState synchronously inside the effect, which starts
// a second render for a value that can simply be computed - the same reason
// the rest of this codebase derives during render where it can.
//
// `retryToken` is an additive, optional argument: a caller that wants a real
// retry (My Account) bumps it, which changes the key and therefore puts the
// hook back into 'loading' without any synchronous state reset in an effect.
// Every existing caller ignores it and behaves exactly as before.
// ---------------------------------------------------------------------------

/**
 * @param {string|null|undefined} departmentId the id from the authenticated session
 * @param {number} [retryToken=0] bump to re-query the official directory
 * @returns {{ name: string|null, state: 'idle'|'loading'|'ready'|'failed' }}
 */
export function useDepartmentName(departmentId, retryToken = 0) {
  const key = departmentId ? `${departmentId}:${retryToken}` : null
  const [resolved, setResolved] = useState({ key: null, name: null, state: 'idle' })

  useEffect(() => {
    if (!key || !departmentId) return undefined

    // Guards against a late response for a previous id overwriting a newer one.
    let active = true

    api
      .listDepartments()
      .then((rows) => {
        if (!active) return
        const match = Array.isArray(rows)
          ? rows.find((row) => row?.departmentId === departmentId)
          : null
        setResolved({
          key,
          name: match?.department ?? null,
          state: match?.department ? 'ready' : 'failed',
        })
      })
      .catch(() => {
        if (active) setResolved({ key, name: null, state: 'failed' })
      })

    return () => {
      active = false
    }
  }, [key, departmentId])

  // Only trust the stored name when it belongs to the id and retry being asked
  // about. While a newer request is in flight, state is 'loading', not a stale
  // name or a premature failure.
  const current = resolved.key === key
  return {
    name: current ? resolved.name : null,
    state: !departmentId ? 'idle' : current ? resolved.state : 'loading',
  }
}
