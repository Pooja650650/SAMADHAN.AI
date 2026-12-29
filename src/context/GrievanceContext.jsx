import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { GrievanceContext } from './grievanceStore'
import { useAuth } from './useAuth'

// The shared store talks to the Express API. Admin data is loaded only for an
// authenticated admin, so citizen sessions never request the admin-only
// endpoints.
//
// WHEN THE API IS UNREACHABLE THIS STORE HOLDS NOTHING. It used to substitute
// the seed grievances and set a banner saying so, which meant a dashboard full
// of invented cases that an administrator could read, count and screenshot. The
// error is now surfaced on its own and the list stays empty.

function replaceGrievance(list, updated) {
  return list.map((grievance) => (grievance.id === updated.id ? updated : grievance))
}

export function GrievanceProvider({ children }) {
  const { user, loading: authLoading } = useAuth()
  const isAdmin = user?.role === 'admin'

  const [grievances, setGrievances] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const refresh = useCallback(async () => {
    if (!isAdmin) {
      setGrievances([])
      setLoading(false)
      setError('')
      return
    }

    setLoading(true)
    try {
      const data = await api.listGrievances()
      setGrievances(data)
      setError('')
    } catch (requestError) {
      // NO FALLBACK DATA. This used to load the seed grievances and say
      // "showing the built-in demo data instead". An administrator then saw a
      // populated dashboard, counted the cases, and every figure was fiction -
      // the warning banner is easy to miss and impossible to see in a
      // screenshot. An empty list beside a clear error is the honest answer.
      setGrievances([])
      setError(requestError.message)
    } finally {
      setLoading(false)
    }
  }, [isAdmin])

  useEffect(() => {
    if (authLoading) return undefined
    if (!isAdmin) {
      setGrievances([])
      setLoading(false)
      setError('')
      return undefined
    }

    let cancelled = false
    setLoading(true)

    api
      .listGrievances()
      .then((data) => {
        if (cancelled) return
        setGrievances(data)
        setError('')
      })
      .catch((requestError) => {
        if (cancelled) return
        // Same rule as refresh(): an unreachable API produces an empty list
        // and a stated reason, never something that looks like data.
        setGrievances([])
        setError(requestError.message)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [authLoading, isAdmin])

  const addGrievance = useCallback(async (payload) => {
    try {
      const created = await api.createGrievance(payload)
      setGrievances((current) => [created, ...current])
      setError('')
      return created
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [])

  const updateStatus = useCallback(async (id, status, note) => {
    try {
      const updated = await api.updateStatus(id, status, note)
      setGrievances((current) => replaceGrievance(current, updated))
      setError('')
      return updated
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [])

  const addNote = useCallback(async (id, note) => {
    try {
      const updated = await api.addNote(id, note)
      setGrievances((current) => replaceGrievance(current, updated))
      setError('')
      return updated
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [])

  const runTriage = useCallback(async (id) => {
    try {
      const updated = await api.runTriage(id)
      setGrievances((current) => replaceGrievance(current, updated))
      setError('')
      return updated
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [])

  const assignCategory = useCallback(async (id, categoryId) => {
    try {
      const updated = await api.assignCategory(id, categoryId)
      setGrievances((current) => replaceGrievance(current, updated))
      setError('')
      return updated
    } catch (requestError) {
      setError(requestError.message)
      throw requestError
    }
  }, [])

  const value = useMemo(
    () => ({
      grievances,
      loading,
      error,
      refresh,
      addGrievance,
      updateStatus,
      addNote,
      runTriage,
      assignCategory,
    }),
    [grievances, loading, error, refresh, addGrievance, updateStatus, addNote, runTriage, assignCategory],
  )

  return <GrievanceContext.Provider value={value}>{children}</GrievanceContext.Provider>
}
