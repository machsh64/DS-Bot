import { afterSheets } from '../ui/sheet-exit.ts'

export function confirmDanger(title: string, _action: string, onConfirm: () => void, message?: string) {
  afterSheets(() => { if (window.confirm([title, message].filter(Boolean).join('\n\n'))) onConfirm() })
}
