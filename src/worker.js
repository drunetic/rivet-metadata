// ─────────────────────────────────────────────────────────────────────────────
// Rivet metadata worker
//
// DEPLOY THIS FILE UNCHANGED FOR EVERY STATION. Nothing in it is specific to any
// one station: the Icecast URL, media CDN domain, station name and Last.fm key
// are all PULLED from that station's own Rivet Studio.
//
// If you find yourself editing a domain in this file, stop: it belongs in that
// station's Site Settings. A per-station code fork is exactly how Northants
// ended up serving Peak Radio's now-playing data and writing Peak's tracks into
// Northants' play log, with nothing erroring anywhere.
//
// ── How configuration reaches this worker ───────────────────────────────────
//
// The worker PULLS config from Studio's /api/worker/station-config and caches it
// in KV. It does not depend on a push. That is deliberate: the previous design
// pushed the Icecast URL on save as the ONLY delivery mechanism, and when that
// push failed silently the worker kept running its hardcoded fallback (another
// station's stream) indefinitely.
//
// A pull is self-healing. A failed fetch retries on the next tick, and a worker
// that has NEVER successfully fetched has NO configuration, so it serves nothing
// rather than guessing. Absent beats wrong.
//
// Studio still POSTs to /config on save, but only to invalidate the cache so a
// change takes effect immediately instead of within CONFIG_TTL_MS. A failure
// there is no longer serious.
//
// ── What must be set on Cloudflare ──────────────────────────────────────────
//
// These cannot come from Studio, because they bootstrap the connection to it:
//
//   STUDIO_CONFIG_URL     Studio's config endpoint, e.g.
//                         https://studio.example.co.uk/api/worker/station-config
//                         Falls back to deriving it from STUDIO_PLAY_LOG_URL.
//   ARTWORK_ADMIN_SECRET  Shared secret. Must equal ARTWORK_WORKER_SECRET in
//                         that station's Studio Railway environment. Used both
//                         to authenticate Studio's calls IN and this worker's
//                         calls OUT.
//   STUDIO_PLAY_LOG_URL   Studio's play-log endpoint, e.g.
//                         https://studio.example.co.uk/api/play-log
//   SONG_HISTORY          KV namespace binding. CASE-SENSITIVE, exactly this
//                         name. A lowercase `song_history` binding makes
//                         env.SONG_HISTORY undefined and every write fails with
//                         "Cannot read properties of undefined (reading 'put')".
//   ARTWORK_BUCKET        R2 bucket binding for artwork caching. Optional.
//
// A cron trigger is also required, or history never populates and config is
// never refreshed. Roughly every two minutes matches what the site expects.
// ─────────────────────────────────────────────────────────────────────────────

const CONFIG_KEY = 'worker_config';
const HISTORY_KEY = 'song_history';
const MAX_HISTORY = 50;

// How long a cached config is trusted before refetching. Short enough that a
// station edit lands quickly on its own, long enough that a Studio outage does
// not mean every request hits it. Studio's POST /config clears the cache for
// immediate effect.
const CONFIG_TTL_MS = 5 * 60 * 1000;

// NO HARDCODED FALLBACKS ANYWHERE IN THIS FILE, DELIBERATELY.
//
// There is no DEFAULT_ICECAST_URL, no default media domain and no shared
// Last.fm key. Every one of those previously existed and every one was a
// station-specific value baked into a supposedly generic artifact. A worker with
// no configuration must do NOTHING, visibly, rather than silently serve another
// station's data.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

// ─── Station configuration (pulled from Studio) ──────────────────────────────

/**
 * Studio's station-config endpoint.
 *
 * Prefers an explicit STUDIO_CONFIG_URL, but derives it from STUDIO_PLAY_LOG_URL
 * when absent, since every deployment already sets that one. Deriving avoids a
 * second env var that could drift out of step with the first.
 */
function studioConfigUrl(env) {
  const explicit = (env.STUDIO_CONFIG_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const playLog = (env.STUDIO_PLAY_LOG_URL || '').trim();
  if (!playLog) return null;
  return playLog.replace(/\/api\/play-log\/?$/, '/api/worker/station-config');
}

/**
 * Fetch fresh configuration from Studio.
 *
 * Returns null on any failure. Callers must treat null as "keep using whatever
 * is cached", NOT as "use defaults", because there are no defaults.
 */
async function fetchConfigFromStudio(env) {
  const target = studioConfigUrl(env);
  if (!target || !env.ARTWORK_ADMIN_SECRET) {
    console.error('config fetch skipped — STUDIO_CONFIG_URL/STUDIO_PLAY_LOG_URL or ARTWORK_ADMIN_SECRET not set');
    return null;
  }
  try {
    const res = await fetch(target, {
      headers: { Authorization: `Bearer ${env.ARTWORK_ADMIN_SECRET}` },
      cache: 'no-store',
    });
    if (!res.ok) {
      console.error(`config fetch failed: Studio returned ${res.status}`);
      return null;
    }
    const data = await res.json();
    return {
      icecastStatusUrl: typeof data.icecastStatusUrl === 'string' ? data.icecastStatusUrl.trim() : null,
      mediaBaseUrl: typeof data.mediaBaseUrl === 'string' ? data.mediaBaseUrl.trim().replace(/\/+$/, '') : null,
      stationName: typeof data.stationName === 'string' ? data.stationName.trim() : null,
      lastfmApiKey: typeof data.lastfmApiKey === 'string' ? data.lastfmApiKey.trim() : null,
      fetchedAt: Date.now(),
    };
  } catch (e) {
    console.error('config fetch network error:', e.message);
    return null;
  }
}

/**
 * Current station config: cached copy if fresh, otherwise refetched.
 *
 * A stale cache is preferred over nothing when Studio is unreachable, because
 * the values change roughly never and continuing to serve the RIGHT station's
 * data beats serving none. But an EMPTY cache is never filled with guesses.
 */
async function getConfig(env, { force = false } = {}) {
  let cached = null;
  try {
    const raw = await env.SONG_HISTORY.get(CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') cached = parsed;
    }
  } catch { /* unreadable cache is the same as no cache */ }

  const fresh = cached && typeof cached.fetchedAt === 'number'
    && (Date.now() - cached.fetchedAt) < CONFIG_TTL_MS;

  if (cached && fresh && !force) return cached;

  const fetched = await fetchConfigFromStudio(env);
  if (fetched) {
    try {
      await env.SONG_HISTORY.put(CONFIG_KEY, JSON.stringify(fetched));
    } catch (e) {
      console.error('config cache write failed:', e.message);
    }
    return fetched;
  }

  // Studio unreachable: keep using the last known-good config rather than
  // dropping to nothing. Returns {} when there has never been one.
  return cached || {};
}

/** The Icecast status endpoint to poll. Null when the station has not set one. */
function icecastUrlOf(cfg) {
  return cfg && typeof cfg.icecastStatusUrl === 'string' && cfg.icecastStatusUrl.trim()
    ? cfg.icecastStatusUrl.trim()
    : null;
}

/**
 * Public URL for a cached artwork object, or null when no media CDN is known.
 * Null makes the caller fall back to proxying the image through this worker,
 * which still works, just without the CDN in front.
 */
function mediaUrl(cfg, key) {
  const base = cfg && typeof cfg.mediaBaseUrl === 'string' ? cfg.mediaBaseUrl.trim().replace(/\/+$/, '') : '';
  return base ? `${base}/${key}` : null;
}

/**
 * User-Agent sent to the station's Icecast server, so a streaming host can tell
 * which station the traffic belongs to. Sanitised because this value comes from
 * a settings field and ends up in an outbound header.
 */
function userAgent(cfg) {
  const name = cfg && typeof cfg.stationName === 'string' ? cfg.stationName.trim() : '';
  const safe = name.replace(/[^\x20-\x7E]/g, '').replace(/[()<>@,;:\\"/\[\]?={}]/g, '').trim();
  return safe ? `${safe.replace(/\s+/g, '')}-Rivet/1.0` : 'Rivet-Metadata/1.0';
}

/**
 * Per-station Last.fm key from Studio. Null means artwork lookup is SKIPPED
 * rather than falling back to a shared key: one free-tier key across every
 * station shares one rate limit, so a busy station degrades artwork for all the
 * others and it looks like flakiness rather than a quota.
 */
function lastfmKey(cfg) {
  return cfg && typeof cfg.lastfmApiKey === 'string' && cfg.lastfmApiKey.trim()
    ? cfg.lastfmApiKey.trim()
    : null;
}

// ─── Icecast parsing ─────────────────────────────────────────────────────────

// Fix Icecast mojibake: Latin-1 bytes incorrectly interpreted as UTF-8.
function fixEncoding(str) {
  if (!str) return str;
  try {
    const hasMojibake = /[\u00c0-\u00cf]/.test(str);
    if (!hasMojibake) return str;
    const bytes = new Uint8Array([...str].map(c => c.charCodeAt(0) & 0xff));
    const decoded = new TextDecoder('utf-8').decode(bytes);
    return decoded.includes('\ufffd') ? str : decoded;
  } catch {
    return str;
  }
}

function findLiveSource(data) {
  const sources = data?.icestats?.source;
  if (!sources) return null;
  const arr = Array.isArray(sources) ? sources : [sources];
  return arr.find(s => s?.title && s.title !== 'dummy' && s.title.trim() !== '') || null;
}

// ─── History ─────────────────────────────────────────────────────────────────

async function getHistory(env) {
  try {
    const stored = await env.SONG_HISTORY.get(HISTORY_KEY);
    if (!stored) return [];
    const parsed = JSON.parse(stored);
    return parsed.map(entry =>
      typeof entry === 'string' ? { title: entry, playedAt: null } : entry
    );
  } catch { return []; }
}

async function addToHistory(env, title) {
  if (!title) return false;
  const history = await getHistory(env);
  if (history[0]?.title === title) return false; // same track still playing — not a new play
  const playedAt = new Date().toISOString();
  history.unshift({ title, playedAt });
  if (history.length > MAX_HISTORY) history.splice(MAX_HISTORY);
  await env.SONG_HISTORY.put(HISTORY_KEY, JSON.stringify(history));
  return { title, playedAt };
}

// ─── Pushing to Studio ───────────────────────────────────────────────────────

// Derives the listener-stats endpoint from STUDIO_PLAY_LOG_URL
// (…/api/play-log → …/api/listener-stats) so there is no extra var to set.
function studioListenerStatsUrl(env) {
  if (!env.STUDIO_PLAY_LOG_URL) return null;
  return env.STUDIO_PLAY_LOG_URL.replace(/\/api\/play-log\/?$/, '/api/listener-stats');
}

async function logListenersToStudio(env, listeners) {
  const target = studioListenerStatsUrl(env);
  if (!target || !env.ARTWORK_ADMIN_SECRET) {
    console.error('logListenersToStudio skipped — STUDIO_PLAY_LOG_URL or ARTWORK_ADMIN_SECRET not set');
    return;
  }
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.ARTWORK_ADMIN_SECRET}` },
      body: JSON.stringify({ listeners, sampledAt: new Date().toISOString() }),
    });
    if (!res.ok) console.error(`logListenersToStudio failed: Studio returned ${res.status}`);
  } catch (e) {
    console.error('logListenersToStudio network error:', e.message);
  }
}

async function logToStudio(env, title, playedAt, artworkUrl) {
  if (!env.STUDIO_PLAY_LOG_URL || !env.ARTWORK_ADMIN_SECRET) {
    console.error('logToStudio skipped — STUDIO_PLAY_LOG_URL or ARTWORK_ADMIN_SECRET not set on this Worker');
    return;
  }
  try {
    const res = await fetch(env.STUDIO_PLAY_LOG_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.ARTWORK_ADMIN_SECRET}` },
      body: JSON.stringify({ title, playedAt, artworkUrl: artworkUrl || null }),
    });
    if (!res.ok) {
      console.error(`logToStudio failed: Studio returned ${res.status} for "${title}"`);
    }
  } catch (e) {
    // Never let this break the cron — but still leave a trace in the logs.
    console.error('logToStudio network error:', e.message);
  }
}

// ─── Artwork ─────────────────────────────────────────────────────────────────

function parseArtistTrack(query) {
  const normalised = [...query].map(c => {
    const code = c.charCodeAt(0);
    return (code >= 8208 && code <= 8213) || code === 8722 ? '-' : c;
  }).join('').replace(/\s*-\s*/g, ' - ');
  if (normalised.includes(' - ')) {
    const parts = normalised.split(' - ');
    return { artist: parts[0].trim(), track: parts.slice(1).join(' - ').trim() };
  }
  return null;
}

function artworkKey(query) {
  return 'artwork/' + query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 200) + '.jpg';
}

function isValidLastfmImage(url) {
  return url && url.length > 0 && !url.includes('2a96cbd8b46e442fc41c2b86b821562f');
}

async function getLastfmArtwork(artist, track, cfg) {
  const key = lastfmKey(cfg);
  if (!key) return null; // No station key configured: skip lookup rather than share a quota.
  try {
    const url = `https://ws.audioscrobbler.com/2.0/?method=track.getInfo&api_key=${key}&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(track)}&format=json`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    const album = data?.track?.album;

    if (album && album.artist && album.artist.toLowerCase() !== 'various artists') {
      const images = album.image;
      if (images) {
        const large = images.find(i => i.size === 'extralarge') || images[images.length - 1];
        if (isValidLastfmImage(large?.['#text'])) return large['#text'];
      }
    }

    try {
      const albumUrl = `https://ws.audioscrobbler.com/2.0/?method=album.search&api_key=${key}&album=${encodeURIComponent(track)}&format=json`;
      const albumRes = await fetch(albumUrl);
      if (albumRes.ok) {
        const albumData = await albumRes.json();
        const matches = albumData?.results?.albummatches?.album || [];
        const artistMatch = matches.find(a => a.artist.toLowerCase() === artist.toLowerCase());
        if (artistMatch) {
          const images = artistMatch.image;
          if (images) {
            const large = images.find(i => i.size === 'extralarge') || images[images.length - 1];
            if (isValidLastfmImage(large?.['#text'])) return large['#text'];
          }
        }
      }
    } catch { /* fall through */ }

    try {
      const artistAlbumUrl = `https://ws.audioscrobbler.com/2.0/?method=artist.getTopAlbums&api_key=${key}&artist=${encodeURIComponent(artist)}&limit=3&format=json`;
      const artistAlbumRes = await fetch(artistAlbumUrl);
      if (artistAlbumRes.ok) {
        const artistAlbumData = await artistAlbumRes.json();
        const albums = artistAlbumData?.topalbums?.album || [];
        for (const album of albums) {
          const images = album.image;
          if (images) {
            const large = images.find(i => i.size === 'extralarge') || images[images.length - 1];
            if (isValidLastfmImage(large?.['#text'])) return large['#text'];
          }
        }
      }
    } catch { /* fall through */ }

    return null;
  } catch { return null; }
}

async function fetchLastfmArtworkUrl(query, cfg) {
  const parsed = parseArtistTrack(query);
  if (!parsed) return null;

  let art = await getLastfmArtwork(parsed.artist, parsed.track, cfg);
  if (art) return art;

  const firstArtist = parsed.artist.split(/,| and /i)[0].trim();
  if (firstArtist !== parsed.artist) {
    art = await getLastfmArtwork(firstArtist, parsed.track, cfg);
    if (art) return art;
  }

  const key = lastfmKey(cfg);
  if (!key) return null;

  try {
    const url = `https://ws.audioscrobbler.com/2.0/?method=track.search&api_key=${key}&track=${encodeURIComponent(parsed.track)}&artist=${encodeURIComponent(firstArtist)}&limit=1&format=json`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const matches = data?.results?.trackmatches?.track;
      const match = Array.isArray(matches) ? matches[0] : matches;
      if (match?.artist && match?.name) {
        const matchArtistLower = match.artist.toLowerCase();
        const queryArtistLower = firstArtist.toLowerCase();
        const artistMatch = matchArtistLower.includes(queryArtistLower) || queryArtistLower.includes(matchArtistLower);
        if (artistMatch) {
          art = await getLastfmArtwork(match.artist, match.name, cfg);
          if (art) return art;
        }
      }
    }
  } catch { /* fall through */ }

  return null;
}

// A stream may carry every credited artist and a mix name ("Moloko, Boris Dlugosch - Sing It Back -
// Boris Musical Mix - Edit"), which neither catalogue matches. These give the plain song.
const firstArtistOf = artist => artist.split(/,| & | and | feat\.? | ft\.? /i)[0].trim();
const plainTrack = track => track.split(' - ')[0].replace(/\(.*?\)|\[.*?\]/g, '').trim() || track;
const comparable = text => plainTrack(String(text || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Apple's public search, which needs no key. Both the song and the artist have to agree, because a
 * wrong cover on air is worse than none.
 */
async function getAppleArtwork(artist, track) {
  try {
    const term = `${firstArtistOf(artist)} ${plainTrack(track)}`;
    const res = await fetch(`https://itunes.apple.com/search?media=music&entity=song&country=gb&limit=5&term=${encodeURIComponent(term)}`);
    if (!res.ok) {
      console.error(`Apple artwork search returned ${res.status}`);
      return null;
    }
    const data = await res.json();
    const wanted = comparable(firstArtistOf(artist));
    const match = (data?.results || []).find(r =>
      comparable(r.trackName) === comparable(track) &&
      String(r.artistName || '').toLowerCase().replace(/[^a-z0-9]+/g, '').includes(wanted)
    );
    return match?.artworkUrl100 ? match.artworkUrl100.replace('100x100bb', '600x600bb') : null;
  } catch { return null; }
}

// Every visitor's player asks again every 30 seconds, so a song nobody has a cover for is not
// searched for again straight away. Held in memory only: forgetting it costs one more search.
const MISS_TTL_MS = 10 * 60 * 1000;
const misses = new Map();

/** Last.fm as the stream writes it, then the plain song, then Apple. */
async function fetchArtworkUrl(query, cfg) {
  const parsed = parseArtistTrack(query);
  if (!parsed) return null;
  if ((misses.get(query) || 0) > Date.now()) return null;

  let art = await fetchLastfmArtworkUrl(query, cfg);
  if (art) return art;

  const artist = firstArtistOf(parsed.artist);
  const track = plainTrack(parsed.track);
  if (artist !== parsed.artist || track !== parsed.track) {
    art = await getLastfmArtwork(artist, track, cfg);
    if (art) return art;
  }

  art = await getAppleArtwork(parsed.artist, parsed.track);
  if (art) return art;

  if (misses.size >= 500) misses.clear();
  misses.set(query, Date.now() + MISS_TTL_MS);
  return null;
}

/**
 * Return a URL for this track's artwork, caching it in R2 when a bucket is
 * bound. `origin` is this worker's own public origin, used only for the
 * proxy fallback; pass null and the fallback is simply skipped.
 */
async function getOrFetchArtwork(query, env, origin, cfg) {
  const key = artworkKey(query);
  // Callers that already hold a config pass it in; the /artwork endpoint does
  // not, so resolve one here. Never falls back to defaults: an unconfigured
  // station yields {} and artwork lookup is skipped.
  const config = cfg || await getConfig(env);

  if (env.ARTWORK_BUCKET) {
    try {
      const cached = await env.ARTWORK_BUCKET.get(key);
      if (cached) {
        const url = mediaUrl(config, key);
        if (url) return url;
        // Cached but no CDN configured: fall through to the proxy below rather
        // than returning a URL that points nowhere.
      }
    } catch { /* fall through */ }
  }

  const artUrl = await fetchArtworkUrl(query, config);
  if (!artUrl) return null;

  if (env.ARTWORK_BUCKET) {
    try {
      const imageRes = await fetch(artUrl);
      if (imageRes.ok) {
        const imageBuffer = await imageRes.arrayBuffer();
        await env.ARTWORK_BUCKET.put(key, imageBuffer, {
          httpMetadata: { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000' }
        });
        const url = mediaUrl(config, key);
        if (url) return url;
      }
    } catch { /* fall through */ }
  }

  return origin ? `${origin}/artwork-proxy?u=${encodeURIComponent(artUrl)}` : artUrl;
}

// ─── Studio auth for write endpoints ─────────────────────────────────────────
// Studio calls these with an Authorization: Bearer <ARTWORK_ADMIN_SECRET>
// header. Set the same value as ARTWORK_ADMIN_SECRET on this Worker and as
// ARTWORK_WORKER_SECRET in Studio's Railway environment — they must match.
function isAuthorised(request, env) {
  if (!env.ARTWORK_ADMIN_SECRET) return false; // fail closed if the secret isn't configured
  const header = request.headers.get('Authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '');
  return token && token === env.ARTWORK_ADMIN_SECRET;
}

function notConfigured(extra) {
  return new Response(JSON.stringify({
    error: 'Worker not configured',
    detail: 'This worker has no Icecast status URL from Studio. Either Studio is unreachable (check STUDIO_PLAY_LOG_URL / STUDIO_CONFIG_URL and ARTWORK_ADMIN_SECRET) or the station has not set one in Site Settings. It will retry on the next cron tick.',
    ...(extra || {}),
  }), { status: 503, headers: CORS });
}

export default {
  async scheduled(event, env, ctx) {
    try {
      // Refresh config every tick. This is the self-healing path: a station that
      // fixes its Icecast URL in Studio is corrected here without anyone touching
      // the worker.
      const cfg = await getConfig(env);
      const icecastUrl = icecastUrlOf(cfg);
      // Unconfigured: do nothing at all rather than poll someone else's stream.
      if (!icecastUrl) {
        console.error('cron skipped — no icecastStatusUrl from Studio; check Site Settings');
        return;
      }
      const res = await fetch(icecastUrl, { headers: { 'User-Agent': userAgent(cfg) } });
      if (!res.ok) return;
      const data = await res.json();
      const source = findLiveSource(data);
      const currentTitle = fixEncoding(source?.title?.trim() || null);
      // Listener count — sample every tick regardless of whether the track
      // changed. Icecast reports it per-source; fall back to the icestats-level
      // count if the source doesn't carry one.
      const listeners = Number(
        source?.listeners ?? data?.icestats?.listeners ?? 0
      ) || 0;
      ctx.waitUntil(logListenersToStudio(env, listeners));
      if (currentTitle) {
        const added = await addToHistory(env, currentTitle);
        if (added) {
          ctx.waitUntil((async () => {
            const artworkUrl = await getOrFetchArtwork(added.title, env, null, cfg).catch(() => null);
            await logToStudio(env, added.title, added.playedAt, artworkUrl);
          })());
        }
      }
    } catch { /* silent fail */ }
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: { ...CORS, 'Access-Control-Allow-Headers': 'Content-Type, Authorization' },
      });
    }

    if (url.pathname === '/artwork') {
      const q = url.searchParams.get('q') || '';
      const debug = url.searchParams.get('debug') === '1';
      if (debug) {
        // Debug mode dumps raw Last.fm responses and R2 lookup state — admin only.
        if (!isAuthorised(request, env)) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
        }
        const key = artworkKey(q);
        const parsed = parseArtistTrack(q);
        let r2exists = false;
        try { const cached = await env.ARTWORK_BUCKET.get(key); r2exists = !!cached; } catch {}
        let lastfmResult = null;
        const lfk = lastfmKey(await getConfig(env));
        if (parsed && lfk) {
          try {
            const r = await fetch(`https://ws.audioscrobbler.com/2.0/?method=track.getInfo&api_key=${lfk}&artist=${encodeURIComponent(parsed.artist)}&track=${encodeURIComponent(parsed.track)}&format=json`);
            lastfmResult = await r.json();
          } catch(e) { lastfmResult = e.message; }
        } else if (!lfk) {
          lastfmResult = 'LASTFM_API_KEY not set on this worker';
        }
        return new Response(JSON.stringify({ query: q, key, parsed, r2exists, lastfmResult }, null, 2), { headers: CORS });
      }
      const artUrl = await getOrFetchArtwork(q, env, url.origin);
      return new Response(JSON.stringify({ url: artUrl }), { headers: CORS });
    }

    if (url.pathname === '/artwork-proxy') {
      const imageUrl = url.searchParams.get('u') || '';
      if (!imageUrl) return new Response('Invalid URL', { status: 400 });
      try {
        const res = await fetch(imageUrl);
        if (!res.ok) return new Response('Not found', { status: 404 });
        const imageBuffer = await res.arrayBuffer();
        return new Response(imageBuffer, {
          headers: {
            'Content-Type': res.headers.get('Content-Type') || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*',
          }
        });
      } catch { return new Response('Proxy error', { status: 500 }); }
    }

    // ─── Studio: check artwork status for a list of tracks ───────────────────
    if (url.pathname === '/artwork-status') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      const cfg = await getConfig(env);
      let titles = [];
      if (request.method === 'POST') {
        try {
          const body = await request.json();
          if (Array.isArray(body?.titles)) titles = body.titles.filter(t => typeof t === 'string' && t.trim());
        } catch { /* treat as empty */ }
      }
      if (titles.length === 0) {
        const history = await getHistory(env);
        titles = history.map(h => h.title);
      }
      // Dedupe — history is a chronological log, not unique tracks.
      const unique = [...new Set(titles.map(t => t.trim()).filter(Boolean))];

      const results = [];
      for (const title of unique) {
        const key = artworkKey(title);
        let hasArtwork = false;
        try {
          const obj = await env.ARTWORK_BUCKET.head(key);
          hasArtwork = !!obj;
        } catch { hasArtwork = false; }
        results.push({
          title, key, hasArtwork,
          url: hasArtwork ? mediaUrl(cfg, key) : null,
        });
      }
      return new Response(JSON.stringify({ results }), { headers: CORS });
    }

    // ─── Studio: upload or replace artwork for a track ───────────────────────
    if (url.pathname === '/artwork-upload') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: CORS });
      }
      try {
        const cfg = await getConfig(env);
        const body = await request.json();
        const { query, imageBase64, contentType } = body || {};
        if (!query || !imageBase64) {
          return new Response(JSON.stringify({ error: 'query and imageBase64 are required' }), { status: 400, headers: CORS });
        }
        const key = artworkKey(query);
        const binary = Uint8Array.from(atob(imageBase64), c => c.charCodeAt(0));
        await env.ARTWORK_BUCKET.put(key, binary, {
          httpMetadata: {
            contentType: contentType || 'image/jpeg',
            cacheControl: 'public, max-age=31536000',
          },
        });
        return new Response(JSON.stringify({ key, url: mediaUrl(cfg, key) }), { headers: CORS });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: CORS });
      }
    }

    if (url.pathname === '/artwork-delete') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      const q = url.searchParams.get('q') || '';
      const key = artworkKey(q);
      try {
        await env.ARTWORK_BUCKET.delete(key);
        return new Response(JSON.stringify({ deleted: key }), { headers: CORS });
      } catch(e) {
        return new Response(JSON.stringify({ error: e.message }), { headers: CORS });
      }
    }

    // ─── Debug: manually trigger the exact push the cron does, right now ─────
    if (url.pathname === '/debug-play-log') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      const cfg = await getConfig(env, { force: true });
      const icecastUrl = icecastUrlOf(cfg);
      if (!icecastUrl) return notConfigured();
      let currentTitle = null;
      try {
        const res = await fetch(icecastUrl, { headers: { 'User-Agent': userAgent(cfg) } });
        const data = await res.json();
        const source = findLiveSource(data);
        currentTitle = fixEncoding(source?.title?.trim() || null);
      } catch (e) {
        return new Response(JSON.stringify({ error: `Couldn't reach Icecast: ${e.message}` }), { status: 502, headers: CORS });
      }
      if (!currentTitle) {
        return new Response(JSON.stringify({ error: 'No live title found from Icecast right now' }), { status: 502, headers: CORS });
      }
      if (!env.STUDIO_PLAY_LOG_URL || !env.ARTWORK_ADMIN_SECRET) {
        return new Response(JSON.stringify({ currentTitle, error: 'STUDIO_PLAY_LOG_URL or ARTWORK_ADMIN_SECRET not configured on this Worker' }), { status: 500, headers: CORS });
      }
      const artworkUrl = await getOrFetchArtwork(currentTitle, env, url.origin, cfg).catch(() => null);
      try {
        const pushRes = await fetch(env.STUDIO_PLAY_LOG_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.ARTWORK_ADMIN_SECRET}` },
          body: JSON.stringify({ title: currentTitle, playedAt: new Date().toISOString(), artworkUrl }),
        });
        const bodyText = await pushRes.text();
        return new Response(JSON.stringify({
          currentTitle,
          artworkUrl,
          studioPlayLogUrl: env.STUDIO_PLAY_LOG_URL,
          studioResponseStatus: pushRes.status,
          studioResponseBody: bodyText,
        }), { headers: CORS });
      } catch (e) {
        return new Response(JSON.stringify({ currentTitle, error: `Request to Studio failed: ${e.message}` }), { status: 502, headers: CORS });
      }
    }

    // ─── Studio: inspect or refresh station config ──────────────────────────
    if (url.pathname === '/config') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }

      if (request.method === 'GET') {
        // Diagnostic: what this worker is ACTUALLY using right now and where it
        // came from. Answers "is this station configured?" without guessing from
        // behaviour, which is how the Peak-on-Northants problem stayed hidden.
        const cfg = await getConfig(env);
        const configured = !!icecastUrlOf(cfg);
        const ageMs = typeof cfg.fetchedAt === 'number' ? Date.now() - cfg.fetchedAt : null;
        return new Response(JSON.stringify({
          configured,
          source: configured ? 'studio' : 'not configured',
          activeIcecastUrl: icecastUrlOf(cfg),
          mediaBaseUrl: cfg.mediaBaseUrl || null,
          stationName: cfg.stationName || null,
          effectiveUserAgent: userAgent(cfg),
          config: {
            studioConfigUrl: studioConfigUrl(env),
            fetchedAt: cfg.fetchedAt ? new Date(cfg.fetchedAt).toISOString() : null,
            ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
            ttlSeconds: CONFIG_TTL_MS / 1000,
            lastfmKeyFromStudio: !!lastfmKey(cfg),
          },
          // Cloudflare-side values, which Studio cannot set.
          bindings: {
            kvBound: !!env.SONG_HISTORY,
            artworkBucketBound: !!env.ARTWORK_BUCKET,
          },
          playLogPush: {
            studioPlayLogUrlConfigured: !!env.STUDIO_PLAY_LOG_URL,
            studioPlayLogUrl: env.STUDIO_PLAY_LOG_URL || null,
            listenerStatsUrl: studioListenerStatsUrl(env),
            adminSecretConfigured: !!env.ARTWORK_ADMIN_SECRET,
          },
        }), { headers: CORS });
      }

      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: CORS });
      }

      // POST no longer ACCEPTS configuration. Studio calls this on save purely to
      // say "refetch now", so an edit takes effect immediately rather than within
      // CONFIG_TTL_MS. Any body is ignored.
      //
      // This is the key difference from the old design, where POST was the ONLY
      // way config arrived: a single failed push left the worker running stale or
      // hardcoded values forever, with no error anywhere. Now a failure here only
      // costs immediacy, because the next cron tick refetches anyway.
      const refreshed = await getConfig(env, { force: true });
      const ok = !!icecastUrlOf(refreshed);
      return new Response(JSON.stringify({
        success: true,
        refetched: true,
        configured: ok,
        activeIcecastUrl: icecastUrlOf(refreshed),
        ...(ok ? {} : { warning: 'Studio returned no Icecast status URL. Check Site Settings.' }),
      }), { headers: CORS });
    }

    if (url.pathname === '/artwork-refresh') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      const cfg = await getConfig(env);
      const history = await getHistory(env);
      const results = [];
      for (const entry of history) {
        const title = entry.title;
        const key = artworkKey(title);
        let status = 'already cached';
        try {
          const existing = await env.ARTWORK_BUCKET.get(key);
          if (!existing) {
            const artUrl = await fetchArtworkUrl(title, cfg);
            if (artUrl) {
              const imageRes = await fetch(artUrl);
              if (imageRes.ok) {
                const imageBuffer = await imageRes.arrayBuffer();
                await env.ARTWORK_BUCKET.put(key, imageBuffer, {
                  httpMetadata: { contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000' }
                });
                status = 'cached';
              } else {
                status = 'image fetch failed';
              }
            } else {
              status = 'no artwork found';
            }
          }
        } catch (e) {
          status = `error: ${e.message}`;
        }
        results.push({ title, status });
      }
      return new Response(JSON.stringify({ results }, null, 2), { headers: CORS });
    }

    if (url.pathname === '/history-fix') {
      const history = await getHistory(env);
      const fixed = history.map(e => ({ ...e, title: fixEncoding(e.title) }));
      const changed = history.filter((e, i) => e.title !== fixed[i].title);
      if (changed.length > 0) {
        await env.SONG_HISTORY.put(HISTORY_KEY, JSON.stringify(fixed));
      }
      return new Response(JSON.stringify({
        total: history.length,
        fixed: changed.length,
        changes: changed.map(e => ({ before: e.title, after: fixEncoding(e.title) }))
      }, null, 2), { headers: CORS });
    }

    // ─── Admin: wipe the rolling history ────────────────────────────────────
    // Needed when a worker has been polling the wrong station's stream: the
    // KV history holds another station's tracks and would otherwise take 50
    // plays to flush out.
    if (url.pathname === '/history-clear') {
      if (!isAuthorised(request, env)) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: CORS });
      }
      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: CORS });
      }
      const before = await getHistory(env);
      await env.SONG_HISTORY.put(HISTORY_KEY, JSON.stringify([]));
      return new Response(JSON.stringify({ cleared: before.length }), { headers: CORS });
    }

    if (url.pathname === '/history') {
      const history = await getHistory(env);
      return new Response(JSON.stringify({ song_history: history }), { headers: CORS });
    }

    // / — live metadata (read only — history written by cron only)
    try {
      const cfg = await getConfig(env);
      const icecastUrl = icecastUrlOf(cfg);
      // Unconfigured: say so, rather than returning another station's data or a
      // misleading empty success.
      if (!icecastUrl) return notConfigured({ song_history: [] });

      const res = await fetch(icecastUrl, { headers: { 'User-Agent': userAgent(cfg) } });
      if (!res.ok) return new Response(JSON.stringify({ error: 'Upstream error' }), { status: 502, headers: CORS });

      const data = await res.json();
      const source = findLiveSource(data);
      const currentTitle = fixEncoding(source?.title?.trim() || null);

      const history = await getHistory(env);

      return new Response(JSON.stringify({
        title: currentTitle,
        artist: source?.artist || null,
        listeners: source?.listeners || 0,
        bitrate: source?.bitrate || null,
        song_history: history,
        raw: data
      }), { headers: CORS });

    } catch (err) {
      return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: CORS });
    }
  }
};