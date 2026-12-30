// Who answers a plain message in a group chat.
export const ROOM_MODES = [
  ['admin', 'Admin leads', 'The admin answers plain messages.'],
  ['everyone', 'Everyone', 'Every member answers in turn, admin first.'],
]

// Without an admin the host answers as everyone, whatever the stored mode says.
export const shownMode = (room, roster) => (roster.byId[room.admin] ? room.mode : 'everyone')
