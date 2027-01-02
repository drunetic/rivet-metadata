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

Recently Played comes from the stream's title alone, so it works with any playout. The cron starts a
run every two minutes and each run looks at the stream every 15 seconds until the next is due, so a
time shown is when the song was first seen, up to about 15 seconds after it began, and a song on for
20 seconds or more is not missed. Leave the cron at two minutes: a different interval needs `LOOKS`
and `LOOK_GAP_MS` in `src/worker.js` changed with it. Listeners are still counted once a run, which
Studio's averages and tune-outs expect.

The cron works from a copy of the history in the station's R2 bucket, `worker/recently-played.json`,
because KV can answer with a value a minute old. The public answers still come from KV.

A run makes at most 46 fetches of the 50 the free plan allows, so only two songs a run are searched
for on Last.fm. A song past that is still listed and sent to Studio, without a cover if the station
has none stored.

On the dashboard per worker: `STUDIO_PLAY_LOG_URL` (variable) and `ARTWORK_ADMIN_SECRET` (secret,
the same value as `ARTWORK_WORKER_SECRET` in that station's Studio). Never commit the secret.

`npm test` runs the checks.

A merge to `main` deploys both workers. Each is connected to this repository in its own Cloudflare account (the
worker, Settings, Builds), with a deploy command that names its station: `npx wrangler deploy --env northants1`.
Without `--env` the wrong thing is deployed. Northants 1 was connected on 2 January 2027; until then it was deployed
by hand. Preview builds are off there, because a preview would use the live station's storage. By hand, signed in to
that account: the same command.
