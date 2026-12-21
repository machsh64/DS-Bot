import * as SecureStore from '../storage'
import {
  canSendCloudTokenToRelay,
  createCloudAuthClient,
  DEFAULT_CLOUD_AUTH_ISSUER,
  MOBILE_AUTH_REDIRECT_URI,
  CLOUD_AUTH_PROVIDERS,
  isAccountAuthError,
  isRelayTrustedForIssuer,
  normalizeCloudAuthIssuer,
  parseMobileAuthCallbackUrl,
  pkceChallengeS256,
  relayAuthInfoUrl,
  takeWebAuthCallbackParams,
  type CloudAuthProviderId,
  type CloudAuthUser,
  type CompleteCloudSignInResult,
  type PendingCloudSignIn,
  type RelayAuthInfo,
  type StoredCloudSession,
} from './cloud-auth-core.ts'

export {
  canSendCloudTokenToRelay,
  DEFAULT_CLOUD_AUTH_ISSUER,
  MOBILE_AUTH_REDIRECT_URI,
  CLOUD_AUTH_PROVIDERS,
  isAccountAuthError,
  isRelayTrustedForIssuer,
  normalizeCloudAuthIssuer,
  parseMobileAuthCallbackUrl,
  pkceChallengeS256,
  relayAuthInfoUrl,
  takeWebAuthCallbackParams,
  type CloudAuthProviderId,
  type CloudAuthUser,
  type CompleteCloudSignInResult,
  type PendingCloudSignIn,
  type RelayAuthInfo,
  type StoredCloudSession,
}

const LOCAL = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }

const defaultClient = createCloudAuthClient({
  store: {
    getItemAsync: key => SecureStore.getItemAsync(key, LOCAL),
    setItemAsync: (key, value) => SecureStore.setItemAsync(key, value, LOCAL),
    deleteItemAsync: key => SecureStore.deleteItemAsync(key, LOCAL),
  },
  getSessionStorage: () => {
    try { return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null } catch { return null }
  },
  digestSha256: async (data) => {
    if (typeof globalThis.crypto?.subtle?.digest === 'function') {
      return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data as BufferSource))
    }
    const expoCrypto = await import('expo-crypto')
    return new Uint8Array(await expoCrypto.digest(expoCrypto.CryptoDigestAlgorithm.SHA256, data as BufferSource))
  },
})

export const {
  onCloudAuthChange,
  onCloudAuthUiChange,
  getLastCloudAuthError,
  clearCloudAuthError,
  invalidateRelayAuthInfo,
  fetchRelayAuthInfo,
  resolveRelayTokenIssuer,
  fetchCloudAuthProviders,
  loadCloudSession,
  clearCloudSession,
  loadPendingCloudSignIn,
  cancelCloudSignIn,
  beginCloudSignIn,
  completeCloudSignIn,
  completeCloudSignInFromUrl,
  getCloudAccessToken,
  signOutCloudAuth,
} = defaultClient
