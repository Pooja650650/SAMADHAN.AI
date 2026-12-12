import { createContext } from 'react'

// The context object lives in its own file so the provider component can be the
// only export of GrievanceContext.jsx. That keeps Vite's fast refresh happy.
export const GrievanceContext = createContext(null)
