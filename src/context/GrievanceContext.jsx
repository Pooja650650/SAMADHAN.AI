import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { grievances as seedGrievances } from '../../shared/seedGrievances.js'
import { GrievanceContext } from './grievanceStore'
import { useAuth } from './useAuth'

// The shared store now talks to the Express API instead of only holding memory.
// If the API is not running, the provider falls back to the seed data so the
// dashboard still renders, and the banner in Layout explains what happened.
// Admin data is loaded only for an authenticated admin so citizen sessions
// never request the admin-only endpoints.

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
      setGrievances(seedGrievances)
      setError(`${requestError.message} Showing the built-in demo data instead.`)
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
        setGrievances(seedGrievances)
        setError(`${requestError.message} Showing the built-in demo data instead.`)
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
    }),
    [grievances, loading, error, refresh, addGrievance, updateStatus, addNote, runTriage],
  )

  return <GrievanceContext.Provider value={value}>{children}</GrievanceContext.Provider>
}
