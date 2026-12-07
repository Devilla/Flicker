const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const { AccessToken, RoomServiceClient } = require("livekit-server-sdk");
const store = require("./store");
const { createModerator } = require("./moderator");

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

const MAX_STRIKES = 3; // NSFW strikes before a permanent ban
let users = {}; // username(lowercase) -> user; loaded from storage at startup
const logErr = (what) => (err) => console.error(`${what} failed:`, err.message);
const saveUser = (u) => store.saveUser(u).catch(logErr("saveUser"));
const addReport = (r) => store.addReport(r).catch(logErr("addReport"));

const publicUser = (u) => ({ id: u.id, username: u.username, age: u.age, bio: u.bio });

const app = express();
app.use(express.json());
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
  if (!u || !(await bcrypt.compare(String(password || ""), u.passwordHash)))
    return res.status(401).json({ error: "Invalid username or password" });
  if (u.banned) return res.status(403).json({ error: "This account is banned for violating content rules" });
  res.json({ token: sign(u), user: publicUser(u) });
});

const sign = (u) => jwt.sign({ id: u.id, username: u.username }, JWT_SECRET, { expiresIn: "12h" });
const userById = (id) => Object.values(users).find((u) => u.id === id);

// ---------- Realtime ----------
const server = http.createServer(app);
const io = new Server(server);

const online = new Map(); // userId -> { socket, user, peer, room, clean }
let waiting = null; // userId waiting for a random match

const roomService = LK_CONFIGURED ? new RoomServiceClient(LK_URL.replace(/^ws/, "http"), LK_KEY, LK_SECRET) : null;

// Moderation callbacks fire from the server-side video scanner, keyed by the publisher's user id.
const moderator = LK_CONFIGURED
  ? createModerator({
      url: LK_URL, apiKey: LK_KEY, apiSecret: LK_SECRET,
      onViolation: (userId, score) => strike(userId, "server-scan", { score }),
      onSuspect: (userId) => setClean(userId, false),
      onClean: (userId) => setClean(userId, true),
    })
  : null;
const moderationReady = () => !!moderator && moderator.ready();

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
  const list = [...online.entries()].map(([id, s]) => ({
    ...publicUser(s.user),
    busy: !!s.peer,
  }));
  io.emit("presence", list);
}

function endCall(userId, reason) {
  const me = online.get(userId);
  if (!me || !me.peer) return;
  const peerId = me.peer;
  const peer = online.get(peerId);
  const room = me.room;
  me.peer = null; me.room = null; me.clean = false;
  me.socket.emit("call-ended", { reason });
  if (peer) {
    peer.peer = null; peer.room = null; peer.clean = false;
    peer.socket.emit("call-ended", { reason });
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
    const target = online.get(to);
    if (!target || target.peer || state().peer || to === me.id) return socket.emit("invite-failed");
    target.socket.emit("invite", { from: publicUser(me) });
  });
  socket.on("invite-accept", ({ to }) => { startCall(to, me.id).then((ok) => { if (!ok && !state()?.peer) socket.emit("invite-failed"); }); });
  socket.on("invite-decline", ({ to }) => online.get(to)?.socket.emit("invite-declined", { by: me.username }));

  socket.on("random", () => {
    if (state().peer) return;
    if (waiting && waiting !== me.id && online.has(waiting) && !online.get(waiting).peer) {
      const other = waiting; waiting = null;
      startCall(other, me.id);
    } else {
      waiting = me.id;
      socket.emit("waiting");
    }
  });
  socket.on("cancel-random", () => { if (waiting === me.id) waiting = null; });

  socket.on("hangup", () => endCall(me.id, "Call ended"));

  socket.on("report", ({ reason }) => {
    const peerId = state()?.peer;
    if (!peerId) return;
    const off = userById(peerId);
    addReport({ at: new Date().toISOString(), offender: off?.username, source: `manual:${me.username}`, details: { reason: String(reason || "").slice(0, 300) } });
    endCall(me.id, "Call ended after your report. Thank you.");
  });

  socket.on("disconnect", () => {
    if (waiting === me.id) waiting = null;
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
    if (moderator) {
      // Load the model before accepting calls; tell connected clients once it is ready.
      moderator.init().then(() => io.emit("moderation", { ready: moderationReady() }));
    }
    server.listen(PORT, () => console.log(`Flicker on http://localhost:${PORT}`));
  })
  .catch((err) => { console.error("Failed to start:", err); process.exit(1); });
