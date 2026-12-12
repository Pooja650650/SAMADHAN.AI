import { useContext } from 'react'
import { GrievanceContext } from './grievanceStore'

export function useGrievances() {
  const context = useContext(GrievanceContext)
  if (!context) {
    throw new Error('useGrievances must be used inside a GrievanceProvider')
  }
  return context
}
