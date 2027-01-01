import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/worker.js'

function env(lastfmApiKey) {
  const kv = new Map([['worker_config', JSON.stringify({ lastfmApiKey, mediaBaseUrl: 'https://media.test', fetchedAt: Date.now() })]])
  const stored = new Map()
  return {
    stored,
    SONG_HISTORY: { get: async k => kv.get(k), put: async (k, v) => kv.set(k, v) },
    ARTWORK_BUCKET: { get: async k => stored.get(k), put: async (k, v) => stored.set(k, v) },
  }
}
function stub(results) {
  const asked = []
  globalThis.fetch = async url => {
    asked.push(String(url))
    if (String(url).includes('itunes.apple.com')) return Response.json({ results })
    if (String(url).includes('audioscrobbler')) return Response.json({ error: 10 }, { status: 403 })
    return new Response('jpeg')
  }
  return asked
}
const ask = async (q, e) => (await (await worker.fetch(new Request(`https://w.test/artwork?q=${encodeURIComponent(q)}`), e)).json()).url

test('Apple covers a song Last.fm will not answer for, through extra artists and mix names', async () => {
  const e = env('dead-key')
  stub([{ artistName: 'Moloko', trackName: 'Sing It Back (Boris Musical Mix)', artworkUrl100: 'https://apple.test/100x100bb.jpg' }])
  const url = await ask('Moloko, Boris Dlugosch - Sing It Back - Boris Musical Mix - Edit', e)
  assert.equal(url, 'https://media.test/artwork/moloko-boris-dlugosch-sing-it-back-boris-musical-mix-edit.jpg')
  assert.equal(e.stored.size, 1)
})

test('another artist is refused, and the miss is not searched for again at once', async () => {
  const asked = stub([{ artistName: 'A Tribute Band', trackName: 'Real Groove', artworkUrl100: 'https://apple.test/a.jpg' }])
  const e = env(null)
  assert.equal(await ask('Kylie Minogue - Real Groove', e), null)
  const first = asked.length
  assert.equal(await ask('Kylie Minogue - Real Groove', e), null)
  assert.equal(asked.length, first)
  assert.ok(asked.every(u => !u.includes('audioscrobbler')))
})
