# Rivet metadata worker

The Cloudflare worker behind now playing, Recently Played and track artwork. One file for every
station; everything station-specific comes from that station's Rivet Studio (Site Settings).

Artwork: the station's own Last.fm key first, then Apple's public search. Found covers are kept in R2.

| Station | Environment | Worker | Cloudflare account |
|---|---|---|---|
| Peak Radio | `peak` | `peak-metadata` | Peak Radio |
| Northants 1 | `northants1` | `northants1-metadata` | NN Media |

On the dashboard per worker: `STUDIO_PLAY_LOG_URL` (variable) and `ARTWORK_ADMIN_SECRET` (secret,
the same value as `ARTWORK_WORKER_SECRET` in that station's Studio). Never commit the secret.

`npm test` runs the checks. `npx wrangler deploy --env peak` deploys by hand.
