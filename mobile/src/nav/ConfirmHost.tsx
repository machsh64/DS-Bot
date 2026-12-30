import { useEffect, useRef, useState } from 'react'
import { ScrollView, StyleSheet, Text, View } from 'react-native'
import { BottomSheet } from '../ui/bottom-sheet.tsx'
import { Button } from '../ui/form.tsx'
import { t } from '../ui/i18n.ts'
import { afterSheets } from '../ui/sheet-exit.ts'
import { type as typeScale, useTheme } from '../ui/tokens.ts'
import { hostConfirm, settleConfirm, type ConfirmRequest } from './confirm-store.ts'

// Mounted once under the theme; confirm-danger.android.ts asks through it.
export function ConfirmHost() {
  const { p } = useTheme()
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  // One answer per question, however fast the taps come; a second question waits its turn.
  const open = useRef<ConfirmRequest | null>(null)
  const queue = useRef<ConfirmRequest[]>([])
  const show = (next: ConfirmRequest) => {
    if (open.current !== null) { queue.current.push(next); return }
    open.current = next
    setRequest(next)
  }
  useEffect(() => hostConfirm(show), [])
  const take = () => {
    const answered = open.current
    open.current = null
    setRequest(null)
    if (answered !== null) settleConfirm(answered)
    const next = answered === null ? undefined : queue.current.shift()
    if (next !== undefined) afterSheets(() => show(next))
    return answered
  }
  const close = () => { take() }
  return (
    <BottomSheet visible={request !== null} title={request?.title} onClose={close}>
      {request?.message ? (
        <ScrollView style={styles.message} bounces={false}>
          <Text style={[typeScale.rowPreview, { color: p.ink2 }]}>{request.message}</Text>
        </ScrollView>
      ) : null}
      <View style={styles.actions}>
        <Button wide variant="danger" label={request?.action ?? ''} onPress={() => take()?.onConfirm()} />
        <Button wide label={t('Cancel')} onPress={close} />
      </View>
    </BottomSheet>
  )
}

const styles = StyleSheet.create({
  message: { flexGrow: 0, flexShrink: 1, marginHorizontal: 20, marginTop: 4 },
  actions: { paddingHorizontal: 20, paddingTop: 20, gap: 10 },
})
