import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/worker.js'

const RUN = 120_000
const T0 = Date.parse('2027-01-02T12:00:00Z')
const LONG = 'Someone - Long Song'
const flush = () => new Promise(r => setImmediate(r))

/**
 * A station on a pretend clock. `timeline` is [[second, title], ...] as the stream sends it.
 * KV answers a read with what it held `kvLagMs` ago, as Cloudflare's may from another location.
 */
function station(timeline, { kvLagMs = 60_000, bucket = true, lastfm = null, look, kvPut } = {}) {
  const log = { plays: [], samples: [], looks: [], fetches: [] }
  const kv = {
    worker_config: [[-Infinity, JSON.stringify({
      stationName: 'Peak Radio', icecastStatusUrl: 'https://ice.test/status-json.xsl',
      mediaBaseUrl: 'https://media.test', lastfmApiKey: lastfm, fetchedAt: T0 + 9e9,
    })]],
  }
  const r2 = new Map()
  let topAlbums = 0
  const at = () => (Date.now() - T0) / 1000
  const env = {
    ARTWORK_ADMIN_SECRET: 's',
    STUDIO_PLAY_LOG_URL: 'https://studio.test/api/play-log',
    SONG_HISTORY: {
      get: async k => kv[k]?.findLast(([t]) => t <= Date.now() - kvLagMs)?.[1] ?? null,
      put: async (k, v) => { kvPut?.(at()); (kv[k] ??= []).push([Date.now(), v]) },
    },
  }
  if (bucket) env.ARTWORK_BUCKET = {
    head: async k => r2.get(k) ?? null,
    get: async k => (r2.has(k) ? { text: async () => r2.get(k) } : null),
    put: async (k, v) => { r2.set(k, v) },
  }
  globalThis.fetch = async (url, init) => {
    url = String(url)
    log.fetches.push({ at: at(), url })
    if (url.startsWith('https://ice.test')) {
      log.looks.push(at())
      const odd = look?.(at(), init)
      if (odd) return odd
      const title = timeline.findLast(([s]) => s <= at())?.[1]
      return Response.json({ icestats: { source: { title, listeners: 7 } } })
    }
    if (url.endsWith('/api/play-log')) log.plays.push(JSON.parse(init.body))
    if (url.endsWith('/api/listener-stats')) log.samples.push(at())
    // The longest search there is: every question asked, and only the last one finds a cover.
    if (url.includes('track.search')) {
      const artist = new URL(url).searchParams.get('artist')
      return Response.json({ results: { trackmatches: { track: { artist, name: 'Another Name' } } } })
    }
    if (url.includes('getTopAlbums') && ++topAlbums % 4 === 0) {
      return Response.json({ topalbums: { album: [{ image: [{ size: 'extralarge', '#text': 'https://img.test/a.jpg' }] }] } })
    }
    return Response.json({})
  }
  return {
    env, log,
    history: () => JSON.parse(kv.song_history?.at(-1)[1] ?? '[]'),
    /** Runs the cron as Cloudflare would, `late` seconds after each is due. */
    async run(runs, { late = [], between } = {}) {
      const going = []
      for (let s = 0; s < runs * 120; s++) {
        for (let n = 0; n < runs; n++) {
          if (s === n * 120 + (late[n] ?? 0)) {
            const r = { done: null }
            going[n] = r
            worker.scheduled({ scheduledTime: T0 + n * RUN }, env, {
              waitUntil: () => assert.fail('waitUntil is cut off after 30 seconds'),
            }).then(() => { r.done = s })
          }
        }
        await between?.(s)
        for (let i = 0; i < 12; i++) await flush()
        mock.timers.tick(1000)
      }
      mock.timers.tick(30_000)
      for (let i = 0; i < 12; i++) await flush()
      assert.ok(going.every(r => r.done !== null), 'every run finished')
    },
  }
}

const errors = console.error
test.beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 })
  // The real one does not follow the pretend clock.
  mock.method(AbortSignal, 'timeout', ms => {
    const c = new AbortController()
    setTimeout(() => c.abort(new Error('timed out')), ms)
    return c.signal
  })
  console.error = () => {}
})
test.afterEach(() => { mock.timers.reset(); mock.restoreAll(); console.error = errors })

const seconds = plays => plays.map(p => [(Date.parse(p.playedAt) - T0) / 1000, p.title])
const oldestFirst = plays => seconds(plays).reverse()

test('each song is timed when it was seen, and one shorter than a run is not missed', async () => {
  const s = station([[0, 'A - One'], [130, 'B - Fifty Seconds'], [180, 'C - Three'], [400, 'D - Four']])
  await s.run(4)
  const expected = [[0, 'A - One'], [135, 'B - Fifty Seconds'], [180, 'C - Three'], [405, 'D - Four']]
  assert.deepEqual(oldestFirst(s.history()), expected)
  assert.deepEqual(seconds(s.log.plays), expected, 'Studio is told the same')
})

test('the looks are 15 seconds apart across runs, never two at once', async () => {
  const s = station([[0, LONG]])
  await s.run(3)
  assert.deepEqual(s.log.looks, Array.from({ length: 24 }, (_, i) => i * 15))
})

test('a song starting just before a run ends is listed once, even while KV is behind', async () => {
  const s = station([[0, 'A - One'], [100, 'B - Two'], [225, 'C - Three'], [340, 'D - Four']])
  await s.run(4)
  const expected = [[0, 'A - One'], [105, 'B - Two'], [225, 'C - Three'], [345, 'D - Four']]
  assert.deepEqual(oldestFirst(s.history()), expected)
  assert.deepEqual(seconds(s.log.plays), expected)
})

test('with no bucket, and KV up to date, runs still join up', async () => {
  const s = station([[0, 'A - One'], [100, 'B - Two'], [225, 'C - Three']], { bucket: false, kvLagMs: 0 })
  await s.run(3)
  assert.deepEqual(oldestFirst(s.history()), [[0, 'A - One'], [105, 'B - Two'], [225, 'C - Three']])
})

test('a run that starts late drops the looks it missed and does not run into the next', async () => {
  const s = station([[0, 'A - One'], [130, 'B - Two']])
  await s.run(2, { late: [40, 0] })
  assert.deepEqual(s.log.looks, [40, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225])
  assert.deepEqual(oldestFirst(s.history()), [[40, 'A - One'], [135, 'B - Two']])
})

test('the station name between songs is not a play, nor is the same song after it', async () => {
  const s = station([[0, 'A - One'], [20, 'Peak Radio'], [50, 'A - One'], [80, ' peak  radio '], [95, 'B - Two']])
  await s.run(1)
  assert.deepEqual(oldestFirst(s.history()), [[0, 'A - One'], [105, 'B - Two']])
})

test('a song that only mentions the station name is still a play', async () => {
  const s = station([[0, 'Peak Radio - Theme']])
  await s.run(1)
  assert.deepEqual(oldestFirst(s.history()), [[0, 'Peak Radio - Theme']])
})

test('a look that fails, is refused, makes no sense or hangs does not end the run', async () => {
  const s = station([[0, 'A - One'], [70, 'B - Two']], {
    look: (at, init) => {
      if (at === 0) throw new Error('network')
      if (at === 15) return new Response('no', { status: 502 })
      if (at === 30) return new Response('<html>')
      if (at === 75) return new Promise((_, no) => init.signal?.addEventListener('abort', () => no(init.signal.reason)))
    },
  })
  await s.run(1)
  assert.deepEqual(s.log.looks, [0, 15, 30, 45, 60, 75, 90, 105])
  assert.deepEqual(oldestFirst(s.history()), [[45, 'A - One'], [90, 'B - Two']])
  assert.deepEqual(s.log.samples, [45])
})

test('listeners are counted once a run', async () => {
  const s = station([[0, 'A - One'], [60, 'B - Two']])
  await s.run(3)
  assert.deepEqual(s.log.samples, [0, 120, 240])
})

test('a run stays inside 50 fetches when every look finds a song nobody has a cover for', async () => {
  const songs = Array.from({ length: 8 }, (_, i) => [i * 15, `Artist ${i}, Other & Third - Song ${i} (Mix)`])
  const s = station(songs, { lastfm: 'k' })
  await s.run(1)
  assert.equal(s.log.fetches.length, 45, 'and Studio is asked for the config in some runs: 46')
  assert.equal(s.log.fetches.filter(f => f.url.startsWith('https://img.test')).length, 2, 'two searches ran to the end')
  assert.equal(s.history().length, 8)
  assert.equal(s.log.plays.length, 8)
})

test('covers already stored are given for every song, past the search limit', async () => {
  const s = station(Array.from({ length: 6 }, (_, i) => [i * 15, `Artist - Song ${i}`]), { lastfm: 'k' })
  for (let i = 0; i < 6; i++) await s.env.ARTWORK_BUCKET.put(`artwork/artist-song-${i}.jpg`, 'jpeg')
  await s.run(1)
  assert.deepEqual(s.log.plays.map(p => p.artworkUrl), Array.from({ length: 6 }, (_, i) => `https://media.test/artwork/artist-song-${i}.jpg`))
})

test('a play that could not be kept is tried again, and Studio hears of it once', async () => {
  const s = station([[0, 'A - One']], { bucket: false, kvLagMs: 0, kvPut: at => { if (at < 20) throw new Error('429') } })
  await s.run(2)
  assert.deepEqual(oldestFirst(s.history()), [[30, 'A - One']])
  assert.equal(s.log.plays.length, 1)
})

test('clearing the history part way through a run is not undone by the next song', async () => {
  const s = station([[0, 'A - One'], [70, 'B - Two']])
  await s.run(2, {
    between: async at => {
      if (at !== 50) return
      const res = await worker.fetch(new Request('https://w.test/history-clear', { method: 'POST', headers: { Authorization: 'Bearer s' } }), s.env)
      assert.equal(res.status, 200)
    },
  })
  assert.deepEqual(oldestFirst(s.history()), [[75, 'B - Two']])
})
