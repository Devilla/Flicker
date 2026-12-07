# Flicker

Video dating app: sign up (18+), see who's online, invite someone or hit Random match, and chat live over WebRTC.

Camera/mic need localhost or HTTPS. Open two browsers (or a normal + incognito window) to test. See "Run locally" below.

## Profiles, photos, likes and matches
- A profile photo is required to appear in the lobby, like people or start calls. The browser resizes the photo; the
  server decodes it, rejects anything explicit (same NSFW model as video), and re-encodes it as a clean JPEG
  (this strips hidden metadata such as GPS location). Photos are served from unguessable URLs.
- **Discover**: a deck of people you haven't swiped on (online people first). Like or Pass.
- **Match**: when two people like each other both get an "It's a match!" prompt (live if online) and see each
  other under **Matches**, with one-tap video chat when the other person is online.
- Photos are stored in Postgres (`users.photo`) or `data/photos/` locally; swipes in the `swipes` table / `data/swipes.json`.

## Safety check (server-side)
Video is carried by a LiveKit media server (SFU). For every call, the Flicker server joins the room as a
hidden participant, reads each person's video track and classifies a frame every ~1.5s with NSFWJS
(`moderator.js`). Because the server receives the media itself, a modified browser cannot skip the check.
- The other person's video stays blurred until the server reports their stream is clean.
- 2 consecutive explicit frames -> the call is ended for both people and the sender gets a strike;
  3 strikes = permanent ban. Strikes and reports are stored (Postgres) and logged as `server-scan`.
- Calls are refused until the model has loaded (fails closed), and when LiveKit isn't configured.
- Manual Report button also logs to the reports table.

## Configuration (environment variables)
- `JWT_SECRET` (required in production) - signs login tokens.
- `DATABASE_URL` - Postgres connection string. Without it, users are stored in local JSON files (dev only).
- `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` - required for video calls. Use a LiveKit Cloud project
  (free tier available) or your own LiveKit server. LiveKit also provides TURN/NAT traversal.
- Optional tuning: `NSFW_THRESHOLD` (default 0.7), `NSFW_HITS_REQUIRED` (default 2), `MODERATION_SCAN_MS` (default 1500).

## Run locally
    brew install livekit            # or see livekit.io for other installs
    livekit-server --dev            # ws://localhost:7880, key "devkey", secret "secret"
    LIVEKIT_URL=ws://localhost:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret npm start

## Deploy (Render)
`render.yaml` creates the web service and a Postgres database. The service needs ~0.8 GB RAM (NSFW model plus
media stack), so it uses the Standard plan. Add the three LiveKit variables when Render prompts for them.
Render's free Postgres expires after 30 days, so move to a paid plan before launch.

## Known limits
- Moderation is only as good as the model: NSFWJS is ~90% accurate, so expect misses and false positives. For higher
  accuracy swap `classifyFrame` in `moderator.js` for a hosted moderation API.
- Only video is scanned; audio is not.
- Age is self-declared. There is no real age verification.
- A single server instance holds the live call state; scaling out needs shared state (e.g. Redis).
