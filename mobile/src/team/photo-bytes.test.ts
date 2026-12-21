import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_PHOTO_BYTES, photoFromDataUri } from './photo-bytes.ts'

test('a data image hands over its type and bytes only when they decode, are not empty and fit', () => {
  assert.deepEqual(photoFromDataUri('data:image/png;base64,QUJD'), { photo: { mime: 'image/png', data: 'QUJD' } })
  assert.deepEqual(photoFromDataUri('data:image/JPEG;base64,QUJD\n'), { photo: { mime: 'image/jpeg', data: 'QUJD' } })
  // A text with no padding at all is made whole; one that already pads correctly is kept as it is.
  assert.deepEqual(photoFromDataUri('data:image/png;base64,QUJ'), { photo: { mime: 'image/png', data: 'QUJ=' } })
  assert.deepEqual(photoFromDataUri('data:image/png;base64,QQ'), { photo: { mime: 'image/png', data: 'QQ==' } })
  assert.deepEqual(photoFromDataUri('data:image/png;base64,QQ=='), { photo: { mime: 'image/png', data: 'QQ==' } })
  // An image written out inline has no bytes, and neither has a link that is not an image.
  assert.deepEqual(photoFromDataUri('data:image/svg+xml,%3Csvg%2F%3E'), { unavailable: 'no-bytes' })
  assert.deepEqual(photoFromDataUri('data:text/plain;base64,QUJD'), { unavailable: 'not-an-image' })
  assert.deepEqual(photoFromDataUri('https://example.com/a.png'), { unavailable: 'not-an-image' })
  // Checked from the text, before anything is decoded.
  const over = 'A'.repeat(Math.ceil((MAX_PHOTO_BYTES + 1) / 3) * 4)
  assert.deepEqual(photoFromDataUri(`data:image/png;base64,${over}`), { unavailable: 'too-large' })
})

test('a data image whose base64 is empty, malformed or undecodable hands over nothing', () => {
  // `QQ=` carries padding already, so it is taken as it is: three characters are not base64.
  for (const bytes of ['', '   ', '\n\t', '=', 'A', 'Q=JD', '====', 'QUJD=', 'QQ=', '*not base64*']) {
    assert.deepEqual(photoFromDataUri(`data:image/png;base64,${bytes}`), { unavailable: 'no-bytes' }, JSON.stringify(bytes))
  }
})
