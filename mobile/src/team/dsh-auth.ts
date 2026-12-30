import * as SecureStore from '../storage'
import {
  createDshAuthClient,
  DEFAULT_DSH_SERVER,
  isDshComputer,
  normalizeDshServerUrl,
  type PendingDshSignIn,
  type StoredDshSession,
} from './dsh-auth-core.ts'

export {
  DEFAULT_DSH_SERVER,
  isDshComputer,
  normalizeDshServerUrl,
  type PendingDshSignIn,
  type StoredDshSession,
}

const LOCAL = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

const defaultClient = createDshAuthClient({
  store: {
    getItemAsync: key => SecureStore.getItemAsync(key, LOCAL),
    setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, LOCAL),
    deleteItemAsync: key => SecureStore.deleteItemAsync(key, LOCAL),
  },
})

export const {
  resolveDshClientIdentity,
  loadDshSession,
  getDshSessionEpoch,
  clearDshSession,
  getDshAccessToken,
  loadPendingDshSignIn,
  getLastDshAuthError,
  clearDshAuthError,
  beginDshSignIn,
  cancelDshSignIn,
  signOutDshAuth,
  onDshAuthChange,
  onDshAuthUiChange,
} = defaultClient
