import { Alert } from 'react-native'
import { t } from '../ui/i18n.ts'
import { afterSheets } from '../ui/sheet-exit.ts'
import { askConfirm, claimConfirm, settleConfirm } from './confirm-store.ts'

// Android's own dialog follows none of the app's type, color or dark theme, so the
// question rises in the app's bottom sheet; the system dialog stays as the way to ask
// before that host is on screen.
export function confirmDanger(title: string, action: string, onConfirm: () => void, message?: string) {
  const request = { title, action, message, onConfirm }
  if (!claimConfirm(request)) return
  afterSheets(() => {
    if (askConfirm(request)) return
    settleConfirm(request)
    Alert.alert(title, message, [
      { text: t('Cancel'), style: 'cancel' },
      { text: action, style: 'destructive', onPress: onConfirm },
    ])
  })
}
