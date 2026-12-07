// Server-side video moderation.
// For every call the server joins the LiveKit room as a hidden participant, subscribes to each
// participant's video track, samples frames and classifies them with NSFWJS. Because the server
// receives the media itself, a modified browser cannot bypass the check.

// tfjs-node 4.x calls util helpers that Node >= 23 removed.
const util = require("util");
for (const [n, f] of Object.entries({
  isNullOrUndefined: (v) => v == null,
  isArray: Array.isArray,
  isNull: (v) => v === null,
  isUndefined: (v) => v === undefined,
})) if (!util[n]) util[n] = f;

const tf = require("@tensorflow/tfjs-node");
const nsfw = require("nsfwjs");
const { AccessToken } = require("livekit-server-sdk");
const { Room, RoomEvent, TrackKind, VideoStream, VideoBufferType } = require("@livekit/rtc-node");

const SCAN_MS = Number(process.env.MODERATION_SCAN_MS) || 1500; // one classified frame per track per interval
const THRESHOLD = Number(process.env.NSFW_THRESHOLD) || 0.7;    // Porn + Hentai probability that counts as a hit
const HITS_REQUIRED = Number(process.env.NSFW_HITS_REQUIRED) || 2; // consecutive hits before a violation

function createModerator({ url, apiKey, apiSecret, onViolation, onSuspect, onClean }) {
  let model = null;
  let loadError = null;
  const rooms = new Map(); // roomName -> { room, stopped }

  async function init() {
    try {
      model = await nsfw.load();
      console.log("Moderation model loaded");
    } catch (err) {
      loadError = err;
      console.error("Moderation model failed to load:", err.message);
    }
  }

  const ready = () => !!model;

  async function classifyFrame(frame) {
    const rgbFrame = frame.convert(VideoBufferType.RGB24);
    const { width, height, data } = rgbFrame;
    const rgb = tf.tidy(() => tf.tensor3d(new Uint8Array(data.buffer, data.byteOffset, width * height * 3), [height, width, 3], "int32"));
    try {
      const preds = await model.classify(rgb);
      const p = Object.fromEntries(preds.map((x) => [x.className, x.probability]));
      return (p.Porn || 0) + (p.Hentai || 0);
    } finally {
      rgb.dispose();
    }
  }

  // Consume one participant's video track, scoring a frame every SCAN_MS.
  async function watchTrack(state, track, identity) {
    let hits = 0, last = 0, busy = false;
    try {
      for await (const ev of new VideoStream(track)) {
        if (state.stopped) break;
        const now = Date.now();
        if (busy || now - last < SCAN_MS) continue; // keep draining the stream, skip frames
        busy = true; last = now;
        try {
          const score = await classifyFrame(ev.frame);
          if (score >= THRESHOLD) {
            hits += 1;
            onSuspect(identity, score);
            if (hits >= HITS_REQUIRED) { hits = 0; onViolation(identity, score); }
          } else {
            hits = 0;
            onClean(identity);
          }
        } catch (err) {
          console.error("frame scan failed:", err.message);
        }
        busy = false;
      }
    } catch (err) {
      if (!state.stopped) console.error("video stream error:", err.message);
    }
  }

  // Join a call room as a hidden, subscribe-only participant.
  async function join(roomName) {
    const at = new AccessToken(apiKey, apiSecret, { identity: `moderator-${roomName}`, ttl: "2h" });
    at.addGrant({ room: roomName, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true });
    const room = new Room();
    const state = { room, stopped: false };
    rooms.set(roomName, state);
    room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      if (track.kind === TrackKind.KIND_VIDEO) watchTrack(state, track, participant.identity);
    });
    await room.connect(url, await at.toJwt(), { autoSubscribe: true, dynacast: false });
  }

  async function leave(roomName) {
    const state = rooms.get(roomName);
    if (!state) return;
    state.stopped = true;
    rooms.delete(roomName);
    try { await state.room.disconnect(); } catch { /* already gone */ }
  }

  return { init, ready, join, leave, get loadError() { return loadError; } };
}

module.exports = { createModerator };
