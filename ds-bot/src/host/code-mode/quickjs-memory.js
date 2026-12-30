// quickjs-emscripten-core 0.32 reads what a WASM call wrote through a typed array it made before
// the call. Once the sandbox's memory has grown, that array is detached: the number of an
// object's keys reads as undefined, and everything after them in memory is taken for keys. So a
// script that had used some 16 MB could no longer return an object or pass one to a tool.
// This makes each read take the memory as it is now. Call it before the first `newContext()`.
export function readMemoryAfterGrowth(runtime) {
  const memory = Object.getPrototypeOf(runtime.memory)
  if (typeof memory?.newTypedArray !== 'function') throw new Error('quickjs-emscripten-core changed: check whether it still reads detached memory')
  if (Object.hasOwn(memory.newTypedArray, 'readsCurrentMemory')) return
  const { newTypedArray } = memory
  memory.newTypedArray = function newCurrentTypedArray(Kind, length) {
    const lifetime = newTypedArray.call(this, Kind, length)
    const { ptr } = lifetime.value
    Object.defineProperty(lifetime.value, 'typedArray', { get: () => new Kind(this.module.HEAPU8.buffer, ptr, length) })
    return lifetime
  }
  memory.newTypedArray.readsCurrentMemory = true
}
