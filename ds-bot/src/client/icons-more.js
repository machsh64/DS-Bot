// Icons that only panels, menus and settings draw. The desktop window loads a file whole, so
// keeping them out of icons.js keeps them out of its first load. Import them from icons.js.
import { createElement as h } from 'react'
import { lineIcon } from './line-icon.js'

export function PeopleIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true },
    h('circle', { cx: 7.5, cy: 7, r: 3 }), h('path', { d: 'M2 16.5c.6-2.8 2.8-4.5 5.5-4.5s4.9 1.7 5.5 4.5' }),
    h('path', { d: 'M13 4.3a3 3 0 0 1 0 5.4M15 12.4c1.6.6 2.6 2 3 4.1' }))
}
export function ShareIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M10 12.5V3M6.5 6.5L10 3l3.5 3.5M4 11v4.5A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5V11' }))
}
export const ChevronLeftIcon = () => h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M12.5 4.5L7 10l5.5 5.5' }))
export const GlobeIcon = lineIcon(['M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M3 10h14', 'M10 3c2 2.2 2.9 4.5 2.9 7S12 14.8 10 17c-2-2.2-2.9-4.5-2.9-7S8 5.2 10 3z'])
// Six dots: a handle that drags a row to a new place.
export function GripIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    [[7.5, 5], [12.5, 5], [7.5, 10], [12.5, 10], [7.5, 15], [12.5, 15]].map(([cx, cy]) => h('circle', { key: `${cx}-${cy}`, cx, cy, r: 1.25 })))
}
// Two arrows chasing round: ask again for what is there now.
export const RefreshIcon = lineIcon(['M15.5 8.5A5.75 5.75 0 0 0 5 6.6', 'M4.5 3.75v3.5H8', 'M4.5 11.5A5.75 5.75 0 0 0 15 13.4', 'M15.5 16.25v-3.5H12'])
export const MoveIcon = lineIcon(['M3.5 10h9.5', 'M9.5 6l4 4-4 4', 'M16.5 4.5v11'])
export const ArrowUpRightIcon = lineIcon(['M6 14L14 6', 'M8.5 6H14v5.5'])
export const PhoneIcon = lineIcon(['M7 2.5h6A1.5 1.5 0 0 1 14.5 4v12a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 16V4A1.5 1.5 0 0 1 7 2.5z', 'M9 15h2'])
export const CalendarIcon = lineIcon(['M5.5 5h9A1.5 1.5 0 0 1 16 6.5v8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 14.5v-8A1.5 1.5 0 0 1 5.5 5z', 'M4 8.75h12', 'M7.25 3.5v3M12.75 3.5v3'])
// A few text lines: the card that holds a pasted text.
export const TextIcon = lineIcon(['M4 5h12', 'M4 8.5h12', 'M4 12h9', 'M4 15.5h6'])
export const PinIcon = lineIcon(['M12.5 3l4.5 4.5-3 1.5-2.5 2.5.5 3.5-1.5 1.5L7 13 3.5 16.5', 'M7 13l-3.5-3.5L5 8l3.5.5L11 6l1.5-3'])
export const UnreadIcon = lineIcon(['M10 3.5a4.5 4.5 0 0 0-4.5 4.5v3L4 13.5h12L14.5 11V8', 'M8.3 16a1.8 1.8 0 0 0 3.4 0', 'M15.5 3.2a1.6 1.6 0 1 1 0 3.2 1.6 1.6 0 0 1 0-3.2z'])
export const PencilIcon = lineIcon(['M9 4H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3', 'M14.3 3.7a1.6 1.6 0 0 1 2.3 2.3L10.5 12l-3 .8.8-3z'])
export const DiffIcon = lineIcon(['M5.5 3.5h5l4 4v9h-9z', 'M10.5 3.5V8h4', 'M7.5 11h5', 'M7.5 13.5h3'])
export const ListCheckIcon = lineIcon(['M4 6l1.5 1.5L8 5', 'M10.5 6.25h5.5', 'M4 10.5l1.5 1.5L8 9.5', 'M10.5 10.75h5.5', 'M4.5 15h1.5', 'M10.5 15h5.5'])
export const CodeIcon = lineIcon(['M7 6.5L3.5 10 7 13.5', 'M13 6.5L16.5 10 13 13.5', 'M11.2 4.5l-2.4 11'])
export const InfoIcon = lineIcon(['M10 3.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z', 'M10 9.25v4', 'M10 6.6h.01'])
export const ShieldIcon = lineIcon(['M10 2.75l6 2.5v4.5c0 3.7-2.55 6.45-6 7.5-3.45-1.05-6-3.8-6-7.5v-4.5z', 'M7.5 10.25l1.75 1.75 3.25-3.5'])
export const StarLineIcon = lineIcon(['M10 3l2.1 4.3 4.7.7-3.4 3.3.8 4.7L10 13.8 5.8 16l.8-4.7L3.2 8l4.7-.7z'])
// Opening double quotation mark: quote / annotate excerpts.
export function QuoteIcon({ size = 14 } = {}) {
  return h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true },
    h('path', { d: 'M8.4 6.2c-2.2 1-3.5 2.7-3.6 5h1.8A1.9 1.9 0 0 1 8.5 13v1.1A1.9 1.9 0 0 1 6.6 16H5.4a2.4 2.4 0 0 1-2.4-2.4v-.8c0-3.7 1.8-6.4 4.8-7.8l.6 1.2zm7.2 0c-2.2 1-3.5 2.7-3.6 5h1.8a1.9 1.9 0 0 1 1.9 1.9v1.1a1.9 1.9 0 0 1-1.9 1.9h-1.2a2.4 2.4 0 0 1-2.4-2.4v-.8c0-3.7 1.8-6.4 4.8-7.8l.6 1.2z' }))
}
export const ThumbUpIcon = lineIcon(['M6.5 9.25v7.25H4a1 1 0 0 1-1-1v-5.25a1 1 0 0 1 1-1z', 'M6.5 9.25l2.8-5.5a1.5 1.5 0 0 1 2.7 1.1l-.65 3.15h4.1a1.5 1.5 0 0 1 1.46 1.84l-1.12 4.75a1.5 1.5 0 0 1-1.46 1.16H6.5'])
export const ThumbDownIcon = lineIcon(['M6.5 10.75V3.5H4a1 1 0 0 0-1 1v5.25a1 1 0 0 0 1 1z', 'M6.5 10.75l2.8 5.5a1.5 1.5 0 0 0 2.7-1.1l-.65-3.15h4.1a1.5 1.5 0 0 0 1.46-1.84l-1.12-4.75a1.5 1.5 0 0 0-1.46-1.16H6.5'])
export const PauseIcon = lineIcon(['M7.5 5v10', 'M12.5 5v10'])
export const ResumeIcon = lineIcon(['M7 4.8v10.4a.5.5 0 0 0 .77.42l8-5.2a.5.5 0 0 0 0-.84l-8-5.2A.5.5 0 0 0 7 4.8z'])
export const MicOffIcon = lineIcon(['M3 3l14 14', 'M7.5 7.5V5.5a2.5 2.5 0 0 1 5 0v4.2', 'M12.5 11.8a2.5 2.5 0 0 1-4.8-.6', 'M4.5 9.5a5.5 5.5 0 0 0 8.2 4.8', 'M15.2 11.1c.2-.5.3-1 .3-1.6', 'M10 15v2.5'])
export const TrashIcon = lineIcon(['M3.5 5.5h13', 'M8 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5', 'M5 5.5l.7 10A1.5 1.5 0 0 0 7.2 17h5.6a1.5 1.5 0 0 0 1.5-1.5l.7-10', 'M8.5 9v4.5M11.5 9v4.5'])
export const DuplicateIcon = lineIcon(['M7 7h8.5v9.5H7z', 'M4.5 13V3.5H13', 'M11.25 9.5v4.5M9 11.75h4.5'])
// A command prompt in a window: the `>` caret and the cursor's `_`.
export const TerminalIcon = lineIcon(['M4.5 4h11A1.5 1.5 0 0 1 17 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5v-9A1.5 1.5 0 0 1 4.5 4z', 'M6.5 8l2.5 2.5L6.5 13', 'M11 13h3.5'])
// One speech bubble with two text lines: a side chat.
export const MonitorIcon = lineIcon(['M3.5 4.5h13A1.5 1.5 0 0 1 18 6v7a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 13V6a1.5 1.5 0 0 1 1.5-1.5z', 'M8 17.5h4', 'M10 14.5v3'])
// Dedicated Computer Use emblem: a display frame with an active pointer cursor entering the corner.
export function ComputerUseIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
    h('path', {
      d: 'M9 14.5H4A1.5 1.5 0 0 1 2.5 13V5.5A1.5 1.5 0 0 1 4 4h12a1.5 1.5 0 0 1 1.5 1.5V9',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M6.5 17h3.5M8.25 14.5V17',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M12.2 10.2l5.6 3.2-2.45.65-1.1 2.35-2.05-6.2z',
      fill: 'currentColor', stroke: 'currentColor', strokeWidth: 0.75, strokeLinejoin: 'round',
    }))
}
export const SideIcon = lineIcon(['M4.5 4h11A1.5 1.5 0 0 1 17 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9L5.5 16v-3h-1A1.5 1.5 0 0 1 3 11.5v-6A1.5 1.5 0 0 1 4.5 4z', 'M6.5 7h7', 'M6.5 10h4.5'])
export const ApiIcon = lineIcon(['M7 6.5L3.5 10 7 13.5', 'M13 6.5L16.5 10 13 13.5', 'M11 4.5L9 15.5'])
// A phone with a speech bubble: an IM chat app talking to a Bot.
export const ImIcon = lineIcon(['M6.5 3.5h7A1.5 1.5 0 0 1 15 5v10a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 15V5a1.5 1.5 0 0 1 1.5-1.5z', 'M8 15.8h4', 'M8 6.5h4A1 1 0 0 1 13 7.5v2a1 1 0 0 1-1 1h-2.5L8 12v-5.5A1 1 0 0 1 8 6.5z'])
// Stacked lines with a running start: queued messages.
export const QueueIcon = lineIcon(['M4 6h12', 'M4 10h12', 'M4 14h8', 'M14 12.5l2 1.5-2 1.5'])
// Stacked layers: batch model assignment across Bots.
export const LayersIcon = lineIcon(['M10 3.5L3 7.25 10 11l7-3.75z', 'M3 10.5L10 14.25l7-3.75', 'M3 13.75L10 17.5l7-3.75'])
// Modular tiles with a rotated accent block: shared capabilities (distinct from MCP plug).
export const BlocksIcon = lineIcon(['M3.5 3.5h5v5h-5z', 'M3.5 11.5h5v5h-5z', 'M11.5 11.5h5v5h-5z', 'M14 3.5l2.5 2.5L14 8.5 11.5 6z'])
// Paper plane: external IM channels (distinct from group chat bubbles and Phone).
export const SendIcon = lineIcon(['M16.8 3.5L9.5 10.8', 'M16.8 3.5l-4.6 13-2.7-5.7-5.7-2.7z'])
// Compass: Settings guide / overview.
export const CompassIcon = lineIcon(['M10 3.25a6.75 6.75 0 1 1 0 13.5 6.75 6.75 0 0 1 0-13.5z', 'M12.9 7.1l-1.7 4.1-4.1 1.7 1.7-4.1z'])
// Swatch palette: Appearance settings (distinct from theme sliders and blocks).
export const PaletteIcon = lineIcon(['M10 3.25a6.75 6.75 0 1 0 0 13.5h1.2a1.7 1.7 0 0 0 1.2-2.9 1.7 1.7 0 0 1 1.2-2.9h1.2a2.2 2.2 0 0 0 2.1-2.5A6.75 6.75 0 0 0 10 3.25z', 'M7.1 8.6h.01M9.5 6.6h.01M12.7 7.6h.01'])
// Keyboard outline with key rows: Keyboard shortcuts settings.
export const KeyboardIcon = lineIcon(['M3 6.5A1.5 1.5 0 0 1 4.5 5h11A1.5 1.5 0 0 1 17 6.5v7A1.5 1.5 0 0 1 15.5 15h-11A1.5 1.5 0 0 1 3 13.5z', 'M5.5 8.25h1M8.5 8.25h1M11.5 8.25h1M14 8.25h.5', 'M5.5 10.75h1M13.5 10.75h1M7.75 12.25h4.5'])
// Puzzle piece: built-in plugins fallback (distinct from model sliders).
export const PuzzleIcon = lineIcon(['M8 3.5a1.5 1.5 0 0 1 3 0v1.25h3.5a1 1 0 0 1 1 1v3.5h1.25a1.5 1.5 0 0 1 0 3H15.5v3.25a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1H8z'])
export const ResetIcon = lineIcon(['M4 8.2A6.2 6.2 0 1 1 5.4 14.3', 'M3.6 4.4v3.9h3.9'], 'bt-ico-reset')
export const LockIcon = lineIcon(['M6.5 9V7a3.5 3.5 0 0 1 7 0v2', 'M4.5 9h11a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2z'])
export const WarnIcon = lineIcon(['M10 3.5l7 12.5H3z', 'M10 8.5v3.5', 'M10 14.2h.01'])
export const BoltIcon = lineIcon(['M11 2.75L4.75 11H10l-1 6.25L15.25 9H10l1-6.25z'])
export function OverviewIcon() {
  return h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
    h('rect', { x: 3, y: 3, width: 6, height: 6, rx: 1.8 }), h('rect', { x: 11, y: 3, width: 6, height: 6, rx: 1.8 }),
    h('rect', { x: 3, y: 11, width: 6, height: 6, rx: 1.8 }), h('rect', { x: 11, y: 11, width: 6, height: 6, rx: 1.8 }))
}
