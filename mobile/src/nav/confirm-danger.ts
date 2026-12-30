import { Alert } from 'react-native'
import { t } from '../ui/i18n.ts'
import { afterSheets } from '../ui/sheet-exit.ts'
import { claimConfirm, settleConfirm } from './confirm-store.ts'

export function confirmDanger(title: string, action: string, onConfirm: () => void, message?: string) {
  const request = { title, action, message, onConfirm }
  if (!claimConfirm(request)) return
  afterSheets(() => Alert.alert(title, message, [
    { text: t('Cancel'), style: 'cancel', onPress: () => settleConfirm(request) },
    { text: action, style: 'destructive', onPress: () => { settleConfirm(request); onConfirm() } },
  ]))
}
