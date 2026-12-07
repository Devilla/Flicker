# Spark Live (working name)

Video dating app: sign up (18+), see who's online, invite someone or hit Random match, and chat live over WebRTC.

## Run
    npm install
    JWT_SECRET=some-long-random-string npm start   # http://localhost:3000

Camera/mic need localhost or HTTPS. Open two browsers (or a normal + incognito window) to test.

## Safety check
- nsfwjs (TensorFlow.js) scans both your own camera and the incoming video every 1.5s.
- The remote video is blurred until its first clean scan.
- 2 consecutive hits -> call ends and the sender gets a strike; 3 strikes = permanent ban.
- Calls are disabled until the model has loaded (fails closed).
- Manual Report button; all strikes/reports are logged in data/reports.json.

## Configuration (environment variables)
- `JWT_SECRET` (required in production) - signs login tokens.
- `DATABASE_URL` - Postgres connection string. Without it, users are stored in local JSON files (dev only).
- TURN relay so calls connect through strict NATs - either `METERED_DOMAIN` + `METERED_API_KEY` (metered.ca),
  or `TURN_URLS` (comma separated) + `TURN_USERNAME` + `TURN_CREDENTIAL` for your own coturn server.

## Deploy (Render)
Use the Blueprint in `render.yaml`: it creates the web service and a Postgres database and wires `DATABASE_URL`.
Render's free Postgres expires after 30 days, so move to a paid plan before launch.

## Known limits
- Checks run in the browser, so a tampered client can skip them. For real enforcement, move to an SFU
  (LiveKit/mediasoup) and analyse frames server-side, or use a moderation API.
- Without a TURN server (see Configuration) some users behind strict NATs won't connect.
- No age verification beyond a self-declared age.
