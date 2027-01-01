# Rivet metadata worker

The Cloudflare worker behind now playing, Recently Played and track artwork. One file for every
station; everything station-specific comes from that station's Rivet Studio (Site Settings).

Artwork: the station's own covers, added in Studio (Music, Artwork). A station whose Last.fm key
belongs to a Pro account also has missing ones fetched from Last.fm. Everything is kept in R2, under
the title as the stream sends it or under the plain name (first artist, no mix name), so one cover
serves every version of a song. `src/worker.js` and Studio's `lib/artwork.ts` share that rule.

| Station | Environment | Worker | Cloudflare account |
|---|---|---|---|
| Peak Radio | `peak` | `peak-metadata` | Peak Radio |
| Northants 1 | `northants1` | `northants1-metadata` | NN Media |

On the dashboard per worker: `STUDIO_PLAY_LOG_URL` (variable) and `ARTWORK_ADMIN_SECRET` (secret,
the same value as `ARTWORK_WORKER_SECRET` in that station's Studio). Never commit the secret.

`npm test` runs the checks. `npx wrangler deploy --env peak` deploys by hand.
