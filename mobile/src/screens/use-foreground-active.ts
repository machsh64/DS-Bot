import { useEffect, useState } from 'react'
import { AppState } from 'react-native'
import { useIsFocused } from '@react-navigation/native'
import { isAppStateActive } from './chat/polling.ts'

// Tracks whether the app itself is in the foreground (`AppState === 'active'`).
export function useAppActive(): boolean {
  const [appActive, setAppActive] = useState(() => isAppStateActive(AppState.currentState))
  useEffect(() => {
    setAppActive(isAppStateActive(AppState.currentState))
    const sub = AppState.addEventListener('change', next => {
      setAppActive(isAppStateActive(next))
    })
    return () => sub.remove()
  }, [])
  return appActive
}

// True only while this navigation screen is focused AND the app is in the foreground.
export function useForegroundActive(): boolean {
  const focused = useIsFocused()
  const appActive = useAppActive()
  return focused && appActive
}
