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

// Shared NSFW classifier. Used for live video frames and for uploaded profile photos.
function createScanner() {
  let model = null;
  let loadError = null;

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

  // Porn + Hentai probability for an RGB tensor.
  async function score(rgb) {
    const preds = await model.classify(rgb);
    const p = Object.fromEntries(preds.map((x) => [x.className, x.probability]));
    return (p.Porn || 0) + (p.Hentai || 0);
  }

  async function scoreFrame(frame) {
    const rgbFrame = frame.convert(VideoBufferType.RGB24);
    const { width, height, data } = rgbFrame;
    const rgb = tf.tidy(() => tf.tensor3d(new Uint8Array(data.buffer, data.byteOffset, width * height * 3), [height, width, 3], "int32"));
    try { return await score(rgb); } finally { rgb.dispose(); }
  }

  // Validate + scan an uploaded photo. Returns a re-encoded JPEG (metadata such as EXIF/GPS is dropped).
  async function processPhoto(buf, { threshold = THRESHOLD, minSide = 200 } = {}) {
    let img;
    try {
      img = tf.node.decodeImage(new Uint8Array(buf), 3);
    } catch {
      return { error: "That file isn't a valid image." };
    }
    try {
      if (img.rank !== 3) return { error: "Animated images aren't supported." };
      const [h, w] = img.shape;
      if (Math.min(h, w) < minSide) return { error: `Photo is too small (min ${minSide}px).` };
      if (Math.max(h, w) > 4096) return { error: "Photo is too large." };
      const s = await score(img);
      if (s >= threshold) return { error: "This photo can't be used because it appears to contain explicit content.", score: s };
      const jpeg = await tf.node.encodeJpeg(img, "rgb", 85);
      return { jpeg: Buffer.from(jpeg), score: s };
    } finally {
      img.dispose();
    }
  }

  return { init, ready, scoreFrame, processPhoto, get loadError() { return loadError; } };
}

function createModerator({ scanner, url, apiKey, apiSecret, onViolation, onSuspect, onClean }) {
  const rooms = new Map(); // roomName -> { room, stopped }
  const ready = () => scanner.ready();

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
          const score = await scanner.scoreFrame(ev.frame);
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

  return { ready, join, leave };
}

module.exports = { createScanner, createModerator };
