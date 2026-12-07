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

## Known limits
- Checks run in the browser, so a tampered client can skip them. For real enforcement, move to an SFU
  (LiveKit/mediasoup) and analyse frames server-side, or use a moderation API.
- Add a TURN server in `public/app.js` (ICE config) or some users behind strict NATs won't connect.
- Users are stored in data/users.json; use a real database before launch.
- No age verification beyond a self-declared age.
