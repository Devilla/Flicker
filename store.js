// Storage layer: Postgres when DATABASE_URL is set, otherwise local JSON files (dev only).
// Users are cached in memory (single instance) and written through to storage on every change.
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const REPORTS_FILE = path.join(DATA_DIR, "reports.json");
const SWIPES_FILE = path.join(DATA_DIR, "swipes.json");
const PHOTOS_DIR = path.join(DATA_DIR, "photos");

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

let pool = null;
let users = {};   // lowercase username -> user
let reports = []; // JSON mode only
let swipes = {};  // fromUserId -> { toUserId: liked(boolean) }

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require("pg");
    const local = /@(localhost|127\.0\.0\.1)/.test(process.env.DATABASE_URL);
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: local || process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false },
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_lower TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        age INT NOT NULL,
        bio TEXT NOT NULL DEFAULT '',
        strikes INT NOT NULL DEFAULT 0,
        banned BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS users_google_sub_idx ON users (google_sub) WHERE google_sub IS NOT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_key TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS photo BYTEA;
      CREATE UNIQUE INDEX IF NOT EXISTS users_photo_key_idx ON users (photo_key) WHERE photo_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS swipes (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        liked BOOLEAN NOT NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (from_id, to_id)
      );
      CREATE TABLE IF NOT EXISTS reports (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        offender TEXT,
        source TEXT,
        details JSONB
      );`);
    const { rows } = await pool.query("SELECT id, username, username_lower, password_hash, age, bio, strikes, banned, photo_key, google_sub FROM users");
    users = {};
    for (const r of rows)
      users[r.username_lower] = { id: r.id, username: r.username, passwordHash: r.password_hash, age: r.age, bio: r.bio, strikes: r.strikes, banned: r.banned, photoKey: r.photo_key || null, googleSub: r.google_sub || null };
    swipes = {};
    for (const r of (await pool.query("SELECT from_id, to_id, liked FROM swipes")).rows) (swipes[r.from_id] ||= {})[r.to_id] = r.liked;
    console.log(`Storage: Postgres (${rows.length} users)`);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    users = readJson(USERS_FILE, {});
    reports = readJson(REPORTS_FILE, []);
    swipes = readJson(SWIPES_FILE, {});
    fs.mkdirSync(PHOTOS_DIR, { recursive: true });
    console.log("Storage: local JSON files (set DATABASE_URL to use Postgres)");
  }
}

const getUsers = () => users;

// Persist (insert or update) one user. Throws if the DB write fails.
async function saveUser(u) {
  if (!pool) return writeJson(USERS_FILE, users);
  await pool.query(
    `INSERT INTO users (id, username, username_lower, password_hash, age, bio, strikes, banned, google_sub)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET strikes = EXCLUDED.strikes, banned = EXCLUDED.banned, bio = EXCLUDED.bio`,
    [u.id, u.username, u.username.toLowerCase(), u.passwordHash, u.age, u.bio, u.strikes, u.banned, u.googleSub || null]
  );
}

async function addReport(r) {
  if (!pool) { reports.push(r); return writeJson(REPORTS_FILE, reports); }
  await pool.query("INSERT INTO reports (at, offender, source, details) VALUES ($1,$2,$3,$4)", [r.at, r.offender, r.source, JSON.stringify(r.details || {})]);
}

const getSwipes = () => swipes;

async function saveSwipe(from, to, liked) {
  (swipes[from] ||= {})[to] = liked;
  if (!pool) return writeJson(SWIPES_FILE, swipes);
  await pool.query(
    "INSERT INTO swipes (from_id, to_id, liked) VALUES ($1,$2,$3) ON CONFLICT (from_id, to_id) DO UPDATE SET liked = EXCLUDED.liked, at = now()",
    [from, to, liked]
  );
}

// Store a (already validated + re-encoded) JPEG under an unguessable key. Returns the previous key, if any.
async function savePhoto(user, key, jpeg) {
  const old = user.photoKey;
  if (!pool) {
    fs.writeFileSync(path.join(PHOTOS_DIR, `${key}.jpg`), jpeg);
    if (old) fs.rmSync(path.join(PHOTOS_DIR, `${old}.jpg`), { force: true });
  } else {
    await pool.query("UPDATE users SET photo_key = $2, photo = $3 WHERE id = $1", [user.id, key, jpeg]);
  }
  return old;
}

async function getPhoto(key) {
  if (!/^[a-f0-9]{32}$/.test(key)) return null;
  if (!pool) {
    try { return fs.readFileSync(path.join(PHOTOS_DIR, `${key}.jpg`)); } catch { return null; }
  }
  const { rows } = await pool.query("SELECT photo FROM users WHERE photo_key = $1", [key]);
  return rows[0]?.photo || null;
}

module.exports = { init, getUsers, saveUser, addReport, getSwipes, saveSwipe, savePhoto, getPhoto };
