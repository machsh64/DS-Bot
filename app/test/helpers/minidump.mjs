// A minimal minidump: the header, a stream directory and the MiscInfo stream with a process id.
export const minidump = (pid, size = 24) => {
  const buffer = Buffer.alloc(32 + 12 + 24)
  buffer.writeUInt32LE(0x504d444d, 0)
  buffer.writeUInt32LE(0xa793, 4)
  buffer.writeUInt32LE(1, 8)
  buffer.writeUInt32LE(32, 12)
  buffer.writeUInt32LE(15, 32)
  buffer.writeUInt32LE(size, 36)
  buffer.writeUInt32LE(44, 40)
  buffer.writeUInt32LE(24, 44)
  buffer.writeUInt32LE(1, 48)
  buffer.writeUInt32LE(pid, 52)
  return buffer
}
