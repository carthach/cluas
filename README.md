# cluas

A live sonification of Dublin's Luas trams. Every arrival rings a soft FM bell in D major pentatonic, pitched by the stop's position along its line, and blooms as a glowing orb on a dark Google Map.

**Live:** https://carthach.github.io/cluas/ — click *begin listening*.

## How it works
- `app.js` polls the RPA Luas forecast API for all 67 stops on a rolling cycle (~30s) and fires an arrival when a stop's next tram turns `DUE`.
- Audio is pure Web Audio: FM bells, a drifting pentatonic pad, convolution reverb and stereo delay.
- The Luas API has no CORS headers, so requests go through a proxy:
  - **Hosted:** a Cloudflare Worker (`worker.js`), set as `api` in `config.js`.
  - **Local:** `python3 server.py` serves the app and proxies at `/api` (set `api: '/api'` in `config.js`).

## Config
`config.js` holds the proxy URL and an optional Google Maps JavaScript API key (without a key it draws the network on a plain dark background). It is **not committed**:

- **Locally:** `cp config.example.js config.js`, fill it in, run `python3 server.py`.
- **GitHub Pages:** the workflow in `.github/workflows/pages.yml` generates it from the repository secrets `LUAS_API` and `MAPS_KEY`.

`arriveAt` sets when a tram rings: `0` (default) when it shows DUE, or `1`/`2` minutes out. Pick it on screen with the *ring at* control (remembered per browser), override per visit with `?arriveAt=2`, or change the live site's default with the repository variable `ARRIVE_AT`.

The Maps key is still visible to browsers on the live site (that's unavoidable for client-side Maps), so restrict it by HTTP referrer in Google Cloud Console.
