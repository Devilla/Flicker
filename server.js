// Load .env for local dev (real env vars still win; absent on Render).
try { process.loadEnvFile(); } catch {}
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { OAuth2Client } = require("google-auth-library");
const { AccessToken, RoomServiceClient } = require("livekit-server-sdk");
const store = require("./store");
const { createScanner, createModerator } = require("./moderator");

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
if (process.env.NODE_ENV === "production" && JWT_SECRET === "dev-secret-change-me") {
  console.error("JWT_SECRET must be set in production");
  process.exit(1);
}

// LiveKit carries the video (SFU). Our server also joins each call as a hidden moderator.
const LK_URL = process.env.LIVEKIT_URL;             // e.g. wss://your-project.livekit.cloud or ws://localhost:7880
const LK_KEY = process.env.LIVEKIT_API_KEY;
const LK_SECRET = process.env.LIVEKIT_API_SECRET;
const LK_CONFIGURED = !!(LK_URL && LK_KEY && LK_SECRET);
if (!LK_CONFIGURED) console.warn("LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET not set: video calls are disabled.");

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

const MAX_STRIKES = 3; // NSFW strikes before a permanent ban
let users = {}; // username(lowercase) -> user; loaded from storage at startup
const logErr = (what) => (err) => console.error(`${what} failed:`, err.message);
const saveUser = (u) => store.saveUser(u).catch(logErr("saveUser"));
const addReport = (r) => store.addReport(r).catch(logErr("addReport"));

const photoUrl = (u) => (u.photoKey ? `/photos/${u.photoKey}.jpg` : null);
const publicUser = (u) => ({ id: u.id, username: u.username, age: u.age, bio: u.bio, photo: photoUrl(u) });

const app = express();
const jsonBody = express.json();
app.use((req, res, next) => (req.path === "/api/photo" ? next() : jsonBody(req, res, next))); // photo route sets its own larger limit
app.use(express.static(path.join(__dirname, "public")));
app.use("/vendor/livekit", express.static(path.join(__dirname, "node_modules/livekit-client/dist")));

// ---------- Auth ----------
app.post("/api/signup", async (req, res) => {
  const { username, password, age, bio } = req.body || {};
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username || ""))
    return res.status(400).json({ error: "Username: 3-20 letters, numbers or _" });
  if (typeof password !== "string" || password.length < 8)
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  const ageNum = parseInt(age, 10);
  if (!ageNum || ageNum < 18) return res.status(400).json({ error: "You must be 18 or older" });
  const key = username.toLowerCase();
  if (users[key]) return res.status(409).json({ error: "Username already taken" });
  users[key] = {
    id: "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    username,
    passwordHash: await bcrypt.hash(password, 10),
    age: ageNum,
    bio: String(bio || "").slice(0, 200),
    strikes: 0,
    banned: false,
  };
  try {
    await store.saveUser(users[key]);
  } catch (err) {
    delete users[key];
    console.error("signup save failed:", err.message);
    return res.status(500).json({ error: "Could not create account, please try again" });
  }
  res.json({ token: sign(users[key]), user: publicUser(users[key]) });
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  const u = users[String(username || "").toLowerCase()];
  if (!u || !u.passwordHash || !(await bcrypt.compare(String(password || ""), u.passwordHash)))
    return res.status(401).json({ error: "Invalid username or password" });
  if (u.banned) return res.status(403).json({ error: "This account is banned for violating content rules" });
  res.json({ token: sign(u), user: publicUser(u) });
});

app.get("/api/config", (req, res) => res.json({ googleClientId: GOOGLE_CLIENT_ID || null }));

// Sign in with Google: the browser sends the Google ID token; we verify it server-side.
app.post("/api/google", async (req, res) => {
  if (!googleClient) return res.status(503).json({ error: "Google sign-in is not configured" });
  const { credential, username, age, bio } = req.body || {};
  let g;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: String(credential || ""), audience: GOOGLE_CLIENT_ID });
    g = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: "Google sign-in failed" });
  }
  let u = Object.values(users).find((x) => x.googleSub === g.sub);
  if (!u) {
    // First time: we still need a username and a confirmed age (18+).
    const base = String(g.given_name || g.email || "user").split("@")[0].replace(/[^a-zA-Z0-9_]/g, "").slice(0, 16) || "user";
    if (!username || !age) return res.json({ needsProfile: true, suggestedUsername: base });
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username))
      return res.status(400).json({ error: "Username: 3-20 letters, numbers or _" });
    const ageNum = parseInt(age, 10);
    if (!ageNum || ageNum < 18) return res.status(400).json({ error: "You must be 18 or older" });
    const key = username.toLowerCase();
    if (users[key]) return res.status(409).json({ error: "Username already taken" });
    u = users[key] = {
      id: "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      username, passwordHash: null, googleSub: g.sub, age: ageNum,
      bio: String(bio || "").slice(0, 200), strikes: 0, banned: false,
    };
    try {
      await store.saveUser(u);
    } catch (err) {
      delete users[key];
      console.error("google signup save failed:", err.message);
      return res.status(500).json({ error: "Could not create account, please try again" });
    }
  }
  if (u.banned) return res.status(403).json({ error: "This account is banned for violating content rules" });
  res.json({ token: sign(u), user: publicUser(u) });
});

const sign = (u) => jwt.sign({ id: u.id, username: u.username }, JWT_SECRET, { expiresIn: "12h" });
const userById = (id) => Object.values(users).find((u) => u.id === id);

// ---------- Profile, photos, likes & matches ----------
const swipes = () => store.getSwipes();
const isLiked = (from, to) => swipes()[from]?.[to] === true;
const isMatch = (a, b) => isLiked(a, b) && isLiked(b, a);
const withStatus = (u) => ({ ...publicUser(u), online: online.has(u.id), busy: !!online.get(u.id)?.peer });

function requireAuth(req, res, next) {
  try {
    const payload = jwt.verify((req.headers.authorization || "").replace(/^Bearer /, ""), JWT_SECRET);
    const u = userById(payload.id);
    if (!u || u.banned) return res.status(401).json({ error: "unauthorized" });
    req.user = u;
    next();
  } catch {
    res.status(401).json({ error: "unauthorized" });
  }
}

app.get("/photos/:file", async (req, res) => {
  const key = req.params.file.replace(/\.jpg$/, "");
  const buf = await store.getPhoto(key).catch(() => null);
  if (!buf) return res.status(404).end();
  res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
  res.send(buf);
});

const lastUpload = new Map();
app.post("/api/photo", requireAuth, express.json({ limit: "900kb" }), async (req, res) => {
  const u = req.user;
  if (Date.now() - (lastUpload.get(u.id) || 0) < 3000) return res.status(429).json({ error: "Please wait a moment before uploading again." });
  lastUpload.set(u.id, Date.now());
  if (!scanner.ready()) return res.status(503).json({ error: "The safety check is still starting. Try again in a few seconds." });
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.image || ""));
  if (!m) return res.status(400).json({ error: "Please upload a JPEG or PNG image." });
  const raw = Buffer.from(m[2], "base64");
  if (raw.length > 700 * 1024) return res.status(413).json({ error: "Photo is too large." });
  const result = await scanner.processPhoto(raw).catch((err) => { console.error("processPhoto failed:", err.message); return { error: "Could not process that photo." }; });
  if (result.error) {
    if (result.score !== undefined) addReport({ at: new Date().toISOString(), offender: u.username, source: "photo-upload", details: { score: result.score } });
    return res.status(422).json({ error: result.error });
  }
  const key = crypto.randomBytes(16).toString("hex");
  try {
    await store.savePhoto(u, key, result.jpeg);
  } catch (err) {
    console.error("savePhoto failed:", err.message);
    return res.status(500).json({ error: "Could not save your photo." });
  }
  u.photoKey = key;
  saveUser(u);
  online.get(u.id)?.socket.emit("me", { ...publicUser(u), moderation: moderationReady() });
  broadcastPresence();
  res.json({ photo: photoUrl(u) });
});

app.post("/api/profile", requireAuth, (req, res) => {
  req.user.bio = String(req.body?.bio || "").slice(0, 200);
  saveUser(req.user);
  online.get(req.user.id)?.socket.emit("me", { ...publicUser(req.user), moderation: moderationReady() });
  broadcastPresence();
  res.json({ bio: req.user.bio });
});

// People you haven't swiped on yet: online first, then random.
app.get("/api/discover", requireAuth, (req, res) => {
  const me = req.user;
  if (!me.photoKey) return res.status(403).json({ error: "Add a profile photo first." });
  const seen = swipes()[me.id] || {};
  const pool = Object.values(users).filter((u) => u.id !== me.id && !u.banned && u.photoKey && !(u.id in seen));
  pool.sort(() => Math.random() - 0.5);
  pool.sort((a, b) => Number(online.has(b.id)) - Number(online.has(a.id)));
  res.json({ users: pool.slice(0, 20).map(withStatus) });
});

app.post("/api/swipe", requireAuth, async (req, res) => {
  const me = req.user;
  if (!me.photoKey) return res.status(403).json({ error: "Add a profile photo first." });
  const target = userById(String(req.body?.to || ""));
  if (!target || target.banned || target.id === me.id || !target.photoKey) return res.status(404).json({ error: "User not found" });
  const like = req.body?.like === true;
  try {
    await store.saveSwipe(me.id, target.id, like);
  } catch (err) {
    console.error("saveSwipe failed:", err.message);
    return res.status(500).json({ error: "Could not save that. Please try again." });
  }
  const match = like && isLiked(target.id, me.id);
  if (match) online.get(target.id)?.socket.emit("match", { user: withStatus(me) });
  res.json({ match, user: match ? withStatus(target) : undefined });
});

app.get("/api/matches", requireAuth, (req, res) => {
  const me = req.user;
  const list = Object.values(users).filter((u) => !u.banned && u.photoKey && isMatch(me.id, u.id)).map(withStatus);
  list.sort((a, b) => Number(b.online) - Number(a.online) || a.username.localeCompare(b.username));
  res.json({ users: list });
});

// ---------- Realtime ----------
const server = http.createServer(app);
const io = new Server(server);

const online = new Map(); // userId -> { socket, user, peer, room, clean }
const queue = []; // userIds waiting for a random match, oldest first
const skips = new Map(); // "idA|idB" -> time of last skip; those two aren't re-paired for a while
const SKIP_COOLDOWN_MS = 10 * 60 * 1000;
const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const recentlySkipped = (a, b) => Date.now() - (skips.get(pairKey(a, b)) || 0) < SKIP_COOLDOWN_MS;
const dequeue = (id) => { const i = queue.indexOf(id); if (i !== -1) queue.splice(i, 1); };

// Pair this user with the longest-waiting eligible person, or put them in the queue.
function findRandom(userId) {
  const me = online.get(userId);
  if (!me || me.peer || !me.user.photoKey || queue.includes(userId)) return;
  const idx = queue.findIndex((id) => id !== userId && online.get(id) && !online.get(id).peer && !recentlySkipped(userId, id));
  if (idx !== -1) {
    const [other] = queue.splice(idx, 1);
    startCall(other, userId);
  } else {
    queue.push(userId);
    me.socket.emit("waiting");
  }
}

const roomService = LK_CONFIGURED ? new RoomServiceClient(LK_URL.replace(/^ws/, "http"), LK_KEY, LK_SECRET) : null;

// Moderation callbacks fire from the server-side video scanner, keyed by the publisher's user id.
const scanner = createScanner(); // NSFW model, shared by live video and profile photos
const moderator = LK_CONFIGURED
  ? createModerator({
      scanner, url: LK_URL, apiKey: LK_KEY, apiSecret: LK_SECRET,
      onViolation: (userId, score) => strike(userId, "server-scan", { score }),
      onSuspect: (userId) => setClean(userId, false),
      onClean: (userId) => setClean(userId, true),
    })
  : null;
const moderationReady = () => !!moderator && scanner.ready();

// Tell the viewer whether the other person's video has passed the server check.
// The remote video stays blurred in the browser until this says it is clean.
function setClean(publisherId, clean) {
  const pub = online.get(publisherId);
  if (!pub || !pub.peer || pub.clean === clean) return;
  pub.clean = clean;
  online.get(pub.peer)?.socket.emit(clean ? "peer-verified" : "peer-flagged");
}

io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth.token, JWT_SECRET);
    const u = userById(payload.id);
    if (!u || u.banned) return next(new Error("unauthorized"));
    socket.user = u;
    next();
  } catch {
    next(new Error("unauthorized"));
  }
});

function broadcastPresence() {
  // Only people with a profile photo are visible in the lobby.
  const list = [...online.values()].filter((s) => s.user.photoKey).map((s) => ({
    ...publicUser(s.user),
    busy: !!s.peer,
  }));
  io.emit("presence", list);
}

function endCall(userId, reason, peerReason = reason) {
  const me = online.get(userId);
  if (!me || !me.peer) return;
  const peerId = me.peer;
  const peer = online.get(peerId);
  const room = me.room;
  me.peer = null; me.room = null; me.clean = false;
  me.socket.emit("call-ended", { reason });
  if (peer) {
    peer.peer = null; peer.room = null; peer.clean = false;
    peer.socket.emit("call-ended", { reason: peerReason });
  }
  if (room) {
    moderator?.leave(room).catch(() => {});
    roomService?.deleteRoom(room).catch(() => {}); // kicks everyone out of the media room
  }
  broadcastPresence();
}

async function mintToken(room, user) {
  const at = new AccessToken(LK_KEY, LK_SECRET, { identity: user.id, name: user.username, ttl: "2h" });
  at.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

async function startCall(callerId, calleeId) {
  const a = online.get(callerId), b = online.get(calleeId);
  if (!a || !b || a.peer || b.peer) return false;
  if (!LK_CONFIGURED || !moderationReady()) {
    for (const x of [a, b]) x.socket.emit("call-failed", { reason: "Video calls are temporarily unavailable (safety check offline)." });
    return false;
  }
  const room = "call-" + crypto.randomBytes(8).toString("hex");
  a.peer = calleeId; b.peer = callerId; a.room = b.room = room; a.clean = b.clean = false;
  broadcastPresence();
  try {
    // The moderator must be in the room before either person publishes video.
    await moderator.join(room);
    const [ta, tb] = await Promise.all([mintToken(room, a.user), mintToken(room, b.user)]);
    a.socket.emit("call-start", { peer: publicUser(b.user), url: LK_URL, token: ta });
    b.socket.emit("call-start", { peer: publicUser(a.user), url: LK_URL, token: tb });
  } catch (err) {
    console.error("startCall failed:", err.message);
    endCall(callerId, "Could not start the call. Please try again.");
    return false;
  }
  return true;
}

function strike(offenderId, source, details) {
  const u = userById(offenderId);
  if (!u) return;
  const off = online.get(offenderId);
  if (!off?.peer) return; // already out of the call; ignore late scan results
  u.strikes += 1;
  addReport({ at: new Date().toISOString(), offender: u.username, source, details });
  if (u.strikes >= MAX_STRIKES) {
    u.banned = true;
    saveUser(u);
    endCall(offenderId, "A user was removed for sharing inappropriate content.");
    off.socket.emit("banned");
    off.socket.disconnect(true);
  } else {
    saveUser(u);
    endCall(offenderId, `Call ended: inappropriate content detected (strike ${u.strikes}/${MAX_STRIKES}).`);
    off.socket.emit("strike", { strikes: u.strikes, max: MAX_STRIKES });
  }
}

io.on("connection", (socket) => {
  const me = socket.user;
  // One session per account: drop any older one.
  const existing = online.get(me.id);
  if (existing) { endCall(me.id, "Signed in elsewhere"); existing.socket.disconnect(true); }
  online.set(me.id, { socket, user: me, peer: null, room: null, clean: false });
  socket.emit("me", { ...publicUser(me), moderation: moderationReady() });
  broadcastPresence();

  const state = () => online.get(me.id);

  socket.on("invite", ({ to }) => {
    if (!me.photoKey) return socket.emit("need-photo");
    const target = online.get(to);
    if (!target || target.peer || state().peer || to === me.id) return socket.emit("invite-failed");
    target.socket.emit("invite", { from: publicUser(me) });
  });
  socket.on("invite-accept", ({ to }) => { startCall(to, me.id).then((ok) => { if (!ok && !state()?.peer) socket.emit("invite-failed"); }); });
  socket.on("invite-decline", ({ to }) => online.get(to)?.socket.emit("invite-declined", { by: me.username }));

  socket.on("random", () => {
    if (!me.photoKey) return socket.emit("need-photo");
    findRandom(me.id);
  });
  socket.on("cancel-random", () => dequeue(me.id));

  // "Next person": leave this call and start looking for someone new. Not paired with them again for a while.
  socket.on("next", () => {
    const peerId = state()?.peer;
    if (!peerId) return;
    skips.set(pairKey(me.id, peerId), Date.now());
    endCall(me.id, "Looking for someone new…", "The other person moved on.");
    findRandom(me.id);
  });

  socket.on("hangup", () => endCall(me.id, "Call ended"));

  socket.on("report", ({ reason }) => {
    const peerId = state()?.peer;
    if (!peerId) return;
    const off = userById(peerId);
    addReport({ at: new Date().toISOString(), offender: off?.username, source: `manual:${me.username}`, details: { reason: String(reason || "").slice(0, 300) } });
    endCall(me.id, "Call ended after your report. Thank you.");
  });

  socket.on("disconnect", () => {
    dequeue(me.id);
    if (online.get(me.id)?.socket === socket) {
      endCall(me.id, "The other user disconnected");
      online.delete(me.id);
      broadcastPresence();
    }
  });
});

store.init()
  .then(async () => {
    users = store.getUsers();
    // Load the model before accepting calls or photos; tell connected clients once it is ready.
    scanner.init().then(() => io.emit("moderation", { ready: moderationReady() }));
    server.listen(PORT, () => console.log(`Flicker on http://localhost:${PORT}`));
  })
  .catch((err) => { console.error("Failed to start:", err); process.exit(1); });
