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
//   ARTWORK_BUCKET        R2 bucket binding for artwork caching, and for the
//                         history copy the cron works from. Optional, but
//                         without it a song that starts just before a run ends
//                         can be listed twice or lost (see SHARED_HISTORY_KEY).
//
// A cron trigger is also required, or history never populates and config is
// never refreshed. Keep it at every two minutes ("*/2 * * * *"): each run then
// watches the stream until the next one starts (see LOOKS and LOOK_GAP_MS).
// ─────────────────────────────────────────────────────────────────────────────

const CONFIG_KEY = 'worker_config';
const HISTORY_KEY = 'song_history';
const MAX_HISTORY = 50;

// The cron works from this copy in R2, and the public answers from the one in KV.
// KV can hand back a value a minute old, and a run starts seconds after the one
// before it may have written: reading KV there would list a song twice, or drop
// it when the next one is written. R2 always gives the latest.
const SHARED_HISTORY_KEY = 'worker/recently-played.json';

// A cron cannot run more often than once a minute, so each run looks at the stream
// this many times. Together they must fill the time between two runs and no more.
const LOOKS = 8;
const LOOK_GAP_MS = 15 * 1000;
const LOOK_TIMEOUT_MS = 4 * 1000;
const STUDIO_TIMEOUT_MS = 10 * 1000;
const ARTWORK_TIMEOUT_MS = 30 * 1000;

// Cloudflare's free plan allows 50 fetches a run. One Last.fm search can take 14, and the rest of
// a run up to 18 (config, eight looks, listeners, eight songs to Studio), so two searches fit and
// three do not. Covers already in R2 do not count, and a song past the limit is still recorded.
const ARTWORK_SEARCHES_PER_RUN = 2;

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
      signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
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

// Playout sends the station's own name as the stream title during jingles, links
// and adverts. Radios should show it, but it is not a play.
function isStationName(title, cfg) {
  const plain = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const name = plain(cfg && cfg.stationName);
  return !!name && plain(title) === name;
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

async function getSharedHistory(env) {
  try {
    const stored = await env.ARTWORK_BUCKET?.get(SHARED_HISTORY_KEY);
    const shared = stored ? JSON.parse(await stored.text()) : null;
    return Array.isArray(shared?.history) ? shared : null;
  } catch { return null; }
}

/**
 * The shared copy, unless `other` holds a play from after it was saved (the shared
 * copy could not be written, or an older worker ran for a while).
 */
function latestHistory(shared, other) {
  if (!shared) return other;
  return Date.parse(other[0]?.playedAt) > shared.savedAt ? other : shared.history;
}

/** Saves both copies. `kept`: at least one was. `shown`: the public one was. */
async function saveHistory(env, history) {
  const saves = [env.SONG_HISTORY.put(HISTORY_KEY, JSON.stringify(history))];
  if (env.ARTWORK_BUCKET) {
    saves.push(env.ARTWORK_BUCKET.put(SHARED_HISTORY_KEY, JSON.stringify({ savedAt: Date.now(), history })));
  }
  const results = await Promise.allSettled(saves);
  for (const r of results) {
    if (r.status === 'rejected') console.error('history write failed:', r.reason?.message);
  }
  return {
    kept: results.some(r => r.status === 'fulfilled'),
    shown: results[0].status === 'fulfilled',
  };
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
      signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(STUDIO_TIMEOUT_MS),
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
// Boris Musical Mix - Edit"). These give the plain song. Studio has the same functions in
// lib/artwork.ts: a cover it saves under the plain name has to be found here.
const firstArtistOf = artist => artist.split(/,| & | and | feat\.? | ft\.? /i)[0].trim();
const plainTrack = track => track.split(' - ')[0].replace(/\(.*?\)|\[.*?\]/g, '').trim() || track;

function plainName(query) {
  const parsed = parseArtistTrack(query);
  return parsed ? `${firstArtistOf(parsed.artist)} - ${plainTrack(parsed.track)}` : query;
}

// Where a song's cover may be: under the title exactly as given, or under the plain name.
const artworkKeys = query => [...new Set([artworkKey(query), artworkKey(plainName(query))])];

async function storedArtworkKey(query, env) {
  for (const key of artworkKeys(query)) {
    if (await env.ARTWORK_BUCKET.head(key)) return key;
  }
  return null;
}

// Every visitor's player asks again every 30 seconds, so a song nobody has a cover for is not
// searched for again straight away. Held in memory only: forgetting it costs one more search.
const MISS_TTL_MS = 10 * 60 * 1000;
const misses = new Map();

/** Last.fm as the stream writes it, then the plain song. Needs a key from a Last.fm Pro account. */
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

  if (misses.size >= 500) misses.clear();
  misses.set(query, Date.now() + MISS_TTL_MS);
  return null;
}

/**
 * Return a URL for this track's artwork, caching it in R2 when a bucket is
 * bound. `origin` is this worker's own public origin, used only for the
 * proxy fallback; pass null and the fallback is simply skipped. `searches` is
 * the cron's allowance ({ left }); without one there is no limit.
 */
async function getOrFetchArtwork(query, env, origin, cfg, searches) {
  const key = artworkKey(query);
  // Callers that already hold a config pass it in; the /artwork endpoint does
  // not, so resolve one here. Never falls back to defaults: an unconfigured
  // station yields {} and artwork lookup is skipped.
  const config = cfg || await getConfig(env);

  if (env.ARTWORK_BUCKET) {
    try {
      const stored = await storedArtworkKey(query, env);
      if (stored) {
        const url = mediaUrl(config, stored);
        if (url) return url;
        // Cached but no CDN configured: fall through to the proxy below rather
        // than returning a URL that points nowhere.
      }
    } catch { /* fall through */ }
  }

  if (searches && searches.left-- <= 0) return null;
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

// ─── Watching the stream (cron) ──────────────────────────────────────────────

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One look at the stream's status. Throws when it fails or is too slow. */
async function readStatus(icecastUrl, cfg) {
  const res = await fetch(icecastUrl, {
    headers: { 'User-Agent': userAgent(cfg) },
    signal: AbortSignal.timeout(LOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`stream status returned ${res.status}`);
  return res.json();
}

/** Artwork, then Studio. Studio takes a play without artwork, so a slow search never holds one back for long. */
async function pushPlay(env, cfg, play, searches) {
  const artworkUrl = await Promise.race([
    getOrFetchArtwork(play.title, env, null, cfg, searches).catch(() => null),
    sleep(ARTWORK_TIMEOUT_MS).then(() => null),
  ]);
  await logToStudio(env, play.title, play.playedAt, artworkUrl);
}

async function watchStream(env, cfg, icecastUrl, startedAt) {
  const searches = { left: ARTWORK_SEARCHES_PER_RUN };
  const pushes = [];
  let history = latestHistory(await getSharedHistory(env), await getHistory(env));
  let lastTitle = null;
  let sampled = false;

  for (let i = 0; i < LOOKS; i++) {
    // Timed from when the run was due, not when it began: a run that starts late drops the looks
    // it missed instead of running into the next one.
    const wait = startedAt + i * LOOK_GAP_MS - Date.now();
    if (wait <= -LOOK_GAP_MS && i < LOOKS - 1) continue;
    if (wait > 0) await sleep(wait);

    try {
      const data = await readStatus(icecastUrl, cfg);
      const source = findLiveSource(data);

      // Once a run: Studio's averages and tune-outs expect a sample about every two minutes.
      // Icecast reports it per source; fall back to the icestats-level count.
      if (!sampled) {
        sampled = true;
        const listeners = Number(source?.listeners ?? data?.icestats?.listeners ?? 0) || 0;
        pushes.push(logListenersToStudio(env, listeners));
      }

      const sent = source?.title?.trim() || null;
      if (!sent || sent === lastTitle) continue;
      const title = fixEncoding(sent);

      if (!isStationName(title, cfg) && history[0]?.title !== title) {
        const playedAt = new Date().toISOString();
        // Asked again in case the history was cleared or corrected since this run began.
        const before = latestHistory(await getSharedHistory(env), history);
        if (before[0]?.title !== title) {
          const play = { title, playedAt };
          const next = [play, ...before].slice(0, MAX_HISTORY);
          // Not kept anywhere: leave it for the next look, or Studio would be sent it every run.
          if (!(await saveHistory(env, next)).kept) continue;
          history = next;
          pushes.push(pushPlay(env, cfg, play, searches));
        } else {
          history = before;
        }
      }
      lastTitle = sent;
    } catch (e) {
      console.error('look at the stream failed:', e.message);
    }
  }
  await Promise.all(pushes);
}

export default {
  // Everything here is awaited. ctx.waitUntil is cut off 30 seconds after a handler returns, so it
  // must not carry the watch.
  async scheduled(event, env) {
    try {
      // Refresh config every run. This is the self-healing path: a station that
      // fixes its Icecast URL in Studio is corrected here without anyone touching
      // the worker.
      const startedAt = Math.min(Number(event?.scheduledTime) || Infinity, Date.now());
      const cfg = await getConfig(env);
      const icecastUrl = icecastUrlOf(cfg);
      // Unconfigured: do nothing at all rather than poll someone else's stream.
      if (!icecastUrl) {
        console.error('cron skipped — no icecastStatusUrl from Studio; check Site Settings');
        return;
      }
      await watchStream(env, cfg, icecastUrl, startedAt);
    } catch (e) {
      console.error('cron failed:', e.message);
    }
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
        let stored = null;
        try { stored = await storedArtworkKey(title, env); } catch { /* shown as missing */ }
        const key = stored || artworkKey(title);
        const hasArtwork = !!stored;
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
      // Both, or the shared cover would still show after "Remove".
      const keys = artworkKeys(q);
      try {
        await env.ARTWORK_BUCKET.delete(keys);
        return new Response(JSON.stringify({ deleted: keys }), { headers: CORS });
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
          if (!(await storedArtworkKey(title, env))) {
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
      const history = latestHistory(await getSharedHistory(env), await getHistory(env));
      const fixed = history.map(e => ({ ...e, title: fixEncoding(e.title) }));
      const changed = history.filter((e, i) => e.title !== fixed[i].title);
      if (changed.length > 0) {
        if (!(await saveHistory(env, fixed)).shown) throw new Error('history write failed');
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
      if (!(await saveHistory(env, [])).shown) throw new Error('history write failed');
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