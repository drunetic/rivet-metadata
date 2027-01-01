import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/worker.js'

function env(lastfmApiKey, covers = []) {
  const kv = new Map([['worker_config', JSON.stringify({ lastfmApiKey, mediaBaseUrl: 'https://media.test', fetchedAt: Date.now() })]])
  const stored = new Map(covers.map(k => [k, 'jpeg']))
  return {
    stored,
    ARTWORK_ADMIN_SECRET: 's',
    SONG_HISTORY: { get: async k => kv.get(k), put: async (k, v) => kv.set(k, v) },
    ARTWORK_BUCKET: {
      head: async k => stored.get(k), get: async k => stored.get(k),
      put: async (k, v) => stored.set(k, v),
      delete: async keys => [keys].flat().forEach(k => stored.delete(k)),
    },
  }
}
function stub() {
  const asked = []
  globalThis.fetch = async url => { asked.push(String(url)); return Response.json({ error: 10 }, { status: 403 }) }
  return asked
}
const call = async (path, e, init) => (await worker.fetch(new Request(`https://w.test${path}`, init), e)).json()
const STREAM = 'Moloko, Boris Dlugosch - Sing It Back - Boris Musical Mix - Edit'
const PLAIN = 'artwork/moloko-sing-it-back.jpg'
const auth = { headers: { Authorization: 'Bearer s' } }

test('a cover saved under the plain name serves a longer stream title, with no search', async () => {
  const asked = stub()
  const { url } = await call(`/artwork?q=${encodeURIComponent(STREAM)}`, env(null, [PLAIN]))
  assert.equal(url, `https://media.test/${PLAIN}`)
  assert.equal(asked.length, 0)
})

test('Studio sees that cover on the longer title, and Remove takes it away', async () => {
  stub()
  const e = env(null, [PLAIN])
  const status = () => call('/artwork-status', e, { ...auth, method: 'POST', body: JSON.stringify({ titles: [STREAM] }) })
  assert.equal((await status()).results[0].hasArtwork, true)
  await call(`/artwork-delete?q=${encodeURIComponent(STREAM)}`, e, auth)
  assert.equal((await status()).results[0].hasArtwork, false)
})

test('with no key nothing outside is asked, and no cover is made up', async () => {
  const asked = stub()
  const { url } = await call('/artwork?q=Kylie%20Minogue%20-%20Real%20Groove', env(null))
  assert.equal(url, null)
  assert.equal(asked.length, 0)
})
