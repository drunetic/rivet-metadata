import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/worker.js'

const cfg = { stationName: 'Peak Radio', icecastStatusUrl: 'https://ice.test/status-json.xsl', fetchedAt: Date.now() }

async function tick(titles) {
  const kv = new Map([['worker_config', JSON.stringify(cfg)]])
  const env = {
    SONG_HISTORY: { get: async k => kv.get(k), put: async (k, v) => kv.set(k, v) },
    ARTWORK_BUCKET: { head: async () => null, get: async () => null, put: async () => {} },
  }
  for (const title of titles) {
    globalThis.fetch = async () => Response.json({ icestats: { source: { title } } })
    const waiting = []
    await worker.scheduled({}, env, { waitUntil: p => waiting.push(p) })
    await Promise.all(waiting)
  }
  return JSON.parse(kv.get('song_history') || '[]').map(e => e.title)
}

test('the station name sent between songs is not recorded as a play', async () => {
  assert.deepEqual(await tick(['A - One', 'Peak Radio', ' peak  radio ', 'B - Two']), ['B - Two', 'A - One'])
})

test('a song that only mentions the station name is still a play', async () => {
  assert.deepEqual(await tick(['Peak Radio - Theme']), ['Peak Radio - Theme'])
})
