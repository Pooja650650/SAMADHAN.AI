import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, clearStoredToken, getStoredToken, storeToken } from '../api/client'
import { AuthContext } from './authStore'

const USER_KEY = 'samadhan.user'

// The cached profile follows the token into sessionStorage - see the note in
// api/client.js. Keeping it in localStorage would have been worse than
// pointless: a tab signed in as an officer would have read the admin's cached
// profile on mount, rendered the admin's name and role, and only corrected
// itself once the me() call below returned. The two must share a scope.
//
// This is a cache for the first paint, never an authority. The effect below
// revalidates it against GET /auth/me on every mount and on every token
// change, and a failure clears the session outright.

function readStoredUser() {
  try {
    const raw = sessionStorage.getItem(USER_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function persistUser(user) {
  try {
    if (user) sessionStorage.setItem(USER_KEY, JSON.stringify(user))
    else sessionStorage.removeItem(USER_KEY)
  } catch {
    // Storage is optional; React state still holds the session.
  }
}

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => getStoredToken())
  const [user, setUser] = useState(() => readStoredUser())
  const [loading, setLoading] = useState(Boolean(getStoredToken()))

  const saveSession = useCallback((nextToken, nextUser) => {
    storeToken(nextToken)
    persistUser(nextUser)
    setToken(nextToken)
    setUser(nextUser)
    setLoading(false)
  }, [])

  const clearSession = useCallback(() => {
    clearStoredToken()
    persistUser(null)
    setToken(null)
    setUser(null)
    setLoading(false)
  }, [])

  useEffect(() => {
    if (!token) {
      setLoading(false)
      return undefined
    }

    let cancelled = false
    setLoading(true)

    api
      .me()
      .then((profile) => {
        if (cancelled) return
        persistUser(profile)
        setUser(profile)
      })
      .catch(() => {
        if (!cancelled) clearSession()
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [token, clearSession])

  useEffect(() => {
    const handler = () => clearSession()
    window.addEventListener('samadhan:auth-expired', handler)
    return () => window.removeEventListener('samadhan:auth-expired', handler)
  }, [clearSession])

  const login = useCallback(
    async (credentials) => {
      const result = await api.login(credentials)
      saveSession(result.token, result.user)
      return result.user
    },
    [saveSession],
  )

  const register = useCallback(
    async (payload) => {
      const result = await api.register(payload)
      saveSession(result.token, result.user)
      return result.user
    },
    [saveSession],
  )

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } catch {
      // The local session is cleared even when the API is unavailable.
    } finally {
      clearSession()
    }
  }, [clearSession])

  const updateProfile = useCallback(async (payload) => {
    const profile = await api.updateProfile(payload)
    persistUser(profile)
    setUser(profile)
    return profile
  }, [])

  const changePassword = useCallback(async (payload) => {
    const result = await api.changePassword(payload)
    // The server now revokes every session that existed before the change,
    // including the one this request was made with, and returns a replacement.
    // Adopting it keeps the signed-in user signed in; without this their very
    // next request would 401 on a token the server has just deleted.
    if (result?.token) {
      storeToken(result.token)
      setToken(result.token)
    }
    return result
  }, [])

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      isAuthenticated: Boolean(user),
      isAdmin: user?.role === 'admin',
      isOfficer: user?.role === 'officer',
      isCitizen: user?.role === 'citizen',
      // NULL for citizens and admins. Advisory only - the server re-checks it.
      departmentId: user?.departmentId ?? null,
      login,
      register,
      logout,
      updateProfile,
      changePassword,
    }),
    [user, token, loading, login, register, logout, updateProfile, changePassword],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
