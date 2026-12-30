import { createContext, useContext } from 'react'

// Pages inside a sheet take its top edge as given instead of adding the status bar again.
export const InSheet = createContext(false)
export const useInSheet = () => useContext(InSheet)
