// How long a conversation stays quiet before a message about something new opens a fresh
// part, in hours; 0 turns that off.
export const DEFAULT_REST_HOURS = 8

export const restHoursOf = prefs => prefs?.restHours ?? DEFAULT_REST_HOURS

// The usual choices, with a value set another way among them.
export const restHourChoices = hours => [...new Set([0, 4, 8, 24, 72, hours])].sort((a, b) => a - b)
