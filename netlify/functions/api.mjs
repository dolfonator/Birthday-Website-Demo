/* ============================================================
   AT THIRTY PUBLIC DEMO  -  shared-state API
   One Netlify Function + Netlify Blobs. Everyone who has the
   site link reads and writes the same store: added letters,
   seed-letter edits, Memory Lane photos, and the About section.
   There is no auth  -  the link is the key.

   Storage layout (store "at-thirty-public-demo", strong consistency):
     letter:<id>     one JSON blob per added letter  (concurrent
     mem:<id>        one JSON blob per added photo    adds can't
     override:<id>   per-seed-letter edits            collide)
     photo:<pid>     photo bytes, served at GET /api/photo/<pid>
     doc:about       the About section (JSON null = it was reset)

   Photos arrive as data-URLs (the client downscales to ~1400px
   JPEG first), are stored as raw bytes, and go back out as small
   /api/photo/<pid> URLs so GET /api/state stays light.
   ============================================================ */
import { getStore } from "@netlify/blobs";

export const config = { path: ["/api/state", "/api/photo/*"] };

// The public demo uses its own same-origin API. Omitting cross-origin
// response headers prevents unrelated sites from writing through browsers.
const CORS = {};

const LIMITS = {
  body: 2_500_000,       // request payload cap (bytes)
  photoBytes: 1_500_000, // decoded image cap  -  far above a downscaled JPEG
  letters: 120,
  memories: 60,
};

const store = () => getStore({ name: "at-thirty-public-demo", consistency: "strong" });

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  try {
    if (url.pathname.startsWith("/api/photo/")) {
      if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
      return await servePhoto(url);
    }
    if (url.pathname === "/api/state") {
      if (req.method === "GET") return json(await getState());
      if (req.method === "POST") return await applyOp(req, url);
      return json({ error: "Method not allowed" }, 405);
    }
    return json({ error: "Not found" }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "Something went wrong" }, 500);
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

/* ------------------------- reads ------------------------- */

async function getState() {
  const db = store();
  const [letterKeys, memKeys, ovKeys, about] = await Promise.all([
    db.list({ prefix: "letter:" }),
    db.list({ prefix: "mem:" }),
    db.list({ prefix: "override:" }),
    db.getWithMetadata("doc:about", { type: "json" }),
  ]);
  const [letters, memories, ovValues] = await Promise.all([
    readAll(db, letterKeys.blobs),
    readAll(db, memKeys.blobs),
    readAll(db, ovKeys.blobs),
  ]);
  const out = {
    letters: sortByCreated(letters.filter(Boolean)),
    memories: sortByCreated(memories.filter(Boolean)),
    letterOverrides: {},
  };
  ovKeys.blobs.forEach((b, i) => {
    if (ovValues[i]) out.letterOverrides[b.key.slice("override:".length)] = ovValues[i];
  });
  // about: omitted when never written; null when explicitly reset.
  // The client uses that difference to migrate pre-backend local content up.
  if (about) out.about = about.data;
  return out;
}

function readAll(db, blobs) {
  return Promise.all(blobs.map((b) => db.get(b.key, { type: "json" })));
}

function sortByCreated(items) {
  return items.sort(
    (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id))
  );
}

async function servePhoto(url) {
  const id = url.pathname.slice("/api/photo/".length);
  if (!/^[a-z0-9-]{1,80}$/.test(id)) return json({ error: "Bad photo id" }, 400);
  const bytes = await store().get("photo:" + id, { type: "arrayBuffer" });
  if (!bytes) return json({ error: "Not found" }, 404);
  return new Response(bytes, {
    headers: {
      "Content-Type": "image/jpeg", // uploads are always re-encoded JPEGs
      "X-Content-Type-Options": "nosniff", // bytes are guest-supplied  -  never let a browser reinterpret them
      "Cache-Control": "public, max-age=31536000, immutable", // photo ids are never reused
      ...CORS,
    },
  });
}

/* ------------------------- writes ------------------------ */

async function applyOp(req, url) {
  // header check is a cheap fast-fail; the text-length check is the real
  // guard (Content-Length can be absent or wrong on hand-rolled requests)
  const len = Number(req.headers.get("content-length") || 0);
  if (len > LIMITS.body) return json({ error: "Payload too large" }, 413);
  let body;
  try {
    const text = await req.text();
    if (text.length > LIMITS.body) return json({ error: "Payload too large" }, 413);
    body = JSON.parse(text);
  } catch (e) {
    return json({ error: "Bad JSON" }, 400);
  }
  const { key, op } = body || {};
  const db = store();

  if (key === "about" && op === "set") {
    await db.setJSON("doc:about", sanitizeAbout(body.value));
    return json({ ok: true });
  }
  if (key === "letterOverrides" && op === "merge") {
    const id = safeId(body.id);
    // overrides only exist for baked-in seed letters  -  reject arbitrary
    // ids and cap the count so this can't be used as free blob storage
    if (!id || !/^seed-/.test(id)) return json({ error: "Bad id" }, 400);
    const { blobs } = await db.list({ prefix: "override:" });
    if (blobs.length >= 50 && !blobs.some((b) => b.key === "override:" + id))
      return json({ error: "Too many overrides" }, 409);
    await db.setJSON("override:" + id, sanitizeLetterFields(body.fields));
    return json({ ok: true });
  }
  if (key === "letters") return letterOp(db, op, body);
  if (key === "memories") return memoryOp(db, op, body, url);
  return json({ error: "Unknown operation" }, 400);
}

async function letterOp(db, op, body) {
  if (op === "add") {
    const id = safeId(body.item && body.item.id);
    if (!id) return json({ error: "Bad id" }, 400);
    const { blobs } = await db.list({ prefix: "letter:" });
    if (blobs.length >= LIMITS.letters && !blobs.some((b) => b.key === "letter:" + id))
      return json({ error: "The letter box is full" }, 409);
    const item = Object.assign({ id, seed: false }, sanitizeLetterFields(body.item), {
      createdAt: createdFromId(id),
    });
    if (!item.passages.length) return json({ error: "Empty letter" }, 400);
    await db.setJSON("letter:" + id, item);
    return json({ ok: true, item });
  }
  if (op === "update") {
    const id = safeId(body.id);
    const current = id && (await db.get("letter:" + id, { type: "json" }));
    if (!current) return json({ error: "Letter not found" }, 404);
    const item = Object.assign({}, current, sanitizeLetterFields(body.fields));
    await db.setJSON("letter:" + id, item);
    return json({ ok: true, item });
  }
  if (op === "remove") {
    const id = safeId(body.id);
    if (!id) return json({ error: "Bad id" }, 400);
    await db.delete("letter:" + id);
    return json({ ok: true });
  }
  return json({ error: "Unknown operation" }, 400);
}

async function memoryOp(db, op, body, url) {
  if (op === "add") {
    const id = safeId(body.item && body.item.id);
    if (!id) return json({ error: "Bad id" }, 400);
    const { blobs } = await db.list({ prefix: "mem:" });
    if (blobs.length >= LIMITS.memories && !blobs.some((b) => b.key === "mem:" + id))
      return json({ error: "The wall is full" }, 409);
    const photo = decodeDataURL(body.item && body.item.src);
    if (!photo) return json({ error: "A photo is required" }, 400);
    if (photo.byteLength > LIMITS.photoBytes) return json({ error: "Photo too large" }, 413);
    const previous = await db.get("mem:" + id, { type: "json" });
    const photoId = id + "-" + Date.now().toString(36);
    await db.set("photo:" + photoId, photo);
    const item = Object.assign({ id, seed: false }, sanitizeMemoryFields(body.item), {
      photoId,
      src: photoURL(url, photoId),
      createdAt: createdFromId(id),
    });
    await db.setJSON("mem:" + id, item);
    // a retried add for the same id (client republish racing its own
    // push) supersedes the earlier photo  -  drop the old bytes, last, so
    // a failure here can only orphan a blob, never dangle a reference
    if (previous && previous.photoId && previous.photoId !== photoId)
      await db.delete("photo:" + previous.photoId);
    return json({ ok: true, item });
  }
  if (op === "update") {
    const id = safeId(body.id);
    const current = id && (await db.get("mem:" + id, { type: "json" }));
    if (!current) return json({ error: "Photo not found" }, 404);
    const item = Object.assign({}, current, sanitizeMemoryFields(body.fields));
    const photo = decodeDataURL(body.fields && body.fields.src);
    if (photo) {
      if (photo.byteLength > LIMITS.photoBytes) return json({ error: "Photo too large" }, 413);
      const photoId = id + "-" + Date.now().toString(36);
      await db.set("photo:" + photoId, photo);
      item.photoId = photoId;
      item.src = photoURL(url, photoId);
    }
    await db.setJSON("mem:" + id, item);
    // old bytes go last: a crash mid-op can only orphan a blob (accepted
    // tradeoff at this scale), never leave the item pointing at nothing
    if (photo && current.photoId && current.photoId !== item.photoId)
      await db.delete("photo:" + current.photoId);
    return json({ ok: true, item });
  }
  if (op === "remove") {
    const id = safeId(body.id);
    if (!id) return json({ error: "Bad id" }, 400);
    const current = await db.get("mem:" + id, { type: "json" });
    if (current && current.photoId) await db.delete("photo:" + current.photoId);
    await db.delete("mem:" + id);
    return json({ ok: true });
  }
  return json({ error: "Unknown operation" }, 400);
}

/* ---------------------- sanitizers ----------------------- */

const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const strArr = (v, maxLen, maxStr) => arr(v, maxLen).map((s) => str(s, maxStr)).filter(Boolean);

function safeId(id) {
  return typeof id === "string" && /^[a-z0-9-]{1,60}$/.test(id) ? id : null;
}

// Client ids start with a base36 timestamp (makeId), so content added
// before the backend existed keeps its original spot on the wall.
function createdFromId(id) {
  const ts = parseInt(String(id).split("-")[0], 36);
  return ts > 1500000000000 && ts <= Date.now() + 86400000 ? ts : Date.now();
}

function sanitizeLetterFields(f) {
  f = f && typeof f === "object" ? f : {};
  return {
    title: str(f.title, 200),
    from: str(f.from, 120),
    date: str(f.date, 120),
    passages: strArr(f.passages, 80, 8000),
  };
}

function sanitizeMemoryFields(f) {
  f = f && typeof f === "object" ? f : {};
  return { caption: str(f.caption, 200), date: str(f.date, 120), alt: str(f.alt, 300) };
}

function sanitizeAbout(v) {
  if (v == null || typeof v !== "object" || Array.isArray(v)) return null;
  return {
    portrait: str(v.portrait, 2_000_000),
    lede: str(v.lede, 600),
    paragraphs: strArr(v.paragraphs, 20, 4000),
    specimen: arr(v.specimen, 8).map((r) => [str(r && r[0], 80), str(r && r[1], 120)]),
    tags: strArr(v.tags, 12, 60),
    facts: arr(v.facts, 5).map((r) => [str(r && r[0], 8), str(r && r[1], 160), str(r && r[2], 800)]),
  };
}

// "data:image/jpeg;base64,..." → ArrayBuffer (uploads are always JPEG:
// the client's downscaleImage re-encodes via canvas.toDataURL("image/jpeg"))
function decodeDataURL(src) {
  if (typeof src !== "string") return null;
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(src);
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1], "base64");
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch (e) {
    return null;
  }
}

function photoURL(reqUrl, photoId) {
  // Netlify's URL env var is the site's canonical address, so stored photo
  // links stay valid no matter which deploy or copy of the site wrote them.
  const base = (globalThis.Netlify && Netlify.env.get("URL")) || reqUrl.origin;
  return base.replace(/\/$/, "") + "/api/photo/" + photoId;
}
