import { createContext } from 'react'

// The context object lives in its own module so the provider component and the
// hook can both import it without either file exporting a non-component beside
// a component - the same split context/authStore.js already uses.
export const LanguageContext = createContext(null)
