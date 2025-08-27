import express from "express";
import fs from "node:fs";
import path from "node:path";

// ---------- Config ----------
const PORT = Number(process.env.PORT ?? 9191);
// const DATA_DIR = process.env.DATA_DIR ?? "/data";
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const DB_FILE = path.join(DATA_DIR, "db.json");

// ---------- DB Types ----------
type Item = {
  id: string;       // YouTube 11-char id
  tags: string[];   // folders/labels
  addedAt: number;  // epoch ms
  title?: string;
  channel?: string;
};
type DB = { items: Item[] };

// ---------- Ensure data dir ----------
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Helpers ----------
const YT_ID = /[-_A-Za-z0-9]{11}/;
const RX_WATCH  = /https?:\/\/(?:www\.)?youtube\.com\/watch\?[^ \n\r\t]*\bv=([-_A-Za-z0-9]{11})/gi;
const RX_SHORTS = /https?:\/\/(?:www\.)?youtube\.com\/shorts\/([-_A-Za-z0-9]{11})(?:\b|\/|$)/gi;
const RX_EMBED  = /https?:\/\/(?:www\.)?youtube\.com\/embed\/([-_A-Za-z0-9]{11})(?:\b|\/|$)/gi;
const RX_YB     = /https?:\/\/(?:www\.)?youtu\.be\/([-_A-Za-z0-9]{11})(?:\b|\/|$)/gi;

function extractIds(raw: string): string[] {
  const s = raw.replaceAll("https://", "\nhttps://").replaceAll("http://", "\nhttp://");
  const ids: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = RX_WATCH.exec(s)))  ids.push(m[1]);
  while ((m = RX_SHORTS.exec(s))) ids.push(m[1]);
  while ((m = RX_EMBED.exec(s)))  ids.push(m[1]);
  while ((m = RX_YB.exec(s)))     ids.push(m[1]);
  for (const token of s.split(/[\s,;]+/)) {
    if (token.length === 11 && YT_ID.test(token) && !ids.includes(token)) ids.push(token);
  }
  return ids;
}

function loadDB(): DB {
  if (fs.existsSync(DB_FILE)) {
    try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
    catch { /* if corrupt, fall through to fresh */ }
  }
  const fresh: DB = { items: [] };
  saveDB(fresh);
  return fresh;
}

function saveDB(db: DB) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function upsertIds(db: DB, ids: string[], tags: string[] = []): { added: number; total: number } {
  const set = new Set(db.items.map(x => x.id));
  let added = 0;
  const now = Date.now();
  for (const id of ids) {
    if (!set.has(id)) {
      db.items.push({ id, tags: [...new Set(tags)], addedAt: now });
      set.add(id);
      added++;
    } else if (tags.length) {
      const item = db.items.find(x => x.id === id)!;
      item.tags = Array.from(new Set([...item.tags, ...tags]));
    }
  }
  saveDB(db);
  return { added, total: db.items.length };
}

function removeId(db: DB, id: string): boolean {
  const before = db.items.length;
  db.items = db.items.filter(x => x.id !== id);
  if (db.items.length !== before) { saveDB(db); return true; }
  return false;
}

function retagId(db: DB, id: string, action: "add"|"remove", tag: string): boolean {
  const item = db.items.find(x => x.id === id);
  if (!item) return false;
  if (action === "add") {
    if (!item.tags.includes(tag)) item.tags.push(tag);
  } else {
    item.tags = item.tags.filter(t => t !== tag);
  }
  saveDB(db);
  return true;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function filterSort(db: DB, q?: string, tag?: string, sort: "newest"|"oldest" = "newest"): Item[] {
  let items = db.items.slice();
  if (q) {
    const qq = q.toLowerCase();
    items = items.filter(i => i.id.toLowerCase().includes(qq));
  }
  if (tag) items = items.filter(i => i.tags.includes(tag));
  items.sort((a, b) => sort === "newest" ? b.addedAt - a.addedAt : a.addedAt - b.addedAt);
  return items;
}

async function fetchTitle(videoId: string): Promise<string | null> {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
    if (!r.ok) return null;
    const data = await r.json();
    return data.title || '(No title)';
  } catch {
    return '(No title)';
  }
}

async function fetchChannel(videoId: string): Promise<string | null> {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`);
    if (!r.ok) return null;
    const data = await r.json();
    return data.author_name  || '(No title)';
  } catch {
    return '(No title)';
  }
}

async function fetchMeta(videoId: string): Promise<{ title: string; channel: string }> {
  try {
    const r = await fetch(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`
    );
    if (!r.ok) return { title: "(No title)", channel: "(Unknown)" };
    const data = await r.json();
    return {
      title: (data?.title ?? "(No title)") as string,
      channel: (data?.author_name ?? "(Unknown)") as string,
    };
  } catch {
    return { title: "(No title)", channel: "(Unknown)" };
  }
}

// ---------- App ----------
const app = express();
app.use(express.urlencoded({ extended: true, limit: "2mb" }));
app.use(express.json({ limit: "2mb" }));

// Static UI
app.use("/", express.static(path.join(process.cwd(), "src", "public")));

// State
const db = loadDB();

// --- APIs ---

// Ingest (paste links) + optional tags
app.post("/api/ingest", async (req, res) => {
  const raw: string = String(req.body.links ?? "");
  const tagsIn =
    Array.isArray(req.body.tags)
      ? (req.body.tags as string[]).map(String)
      : typeof req.body.tags === "string"
        ? String(req.body.tags).split(",")
        : [];
  const cleanTags = Array.from(new Set(tagsIn.map(t => t.trim()).filter(Boolean)));

  if (!raw.trim()) return res.status(400).json({ ok: false, error: "No links provided" });

  const ids = extractIds(raw);
  if (!ids.length) return res.status(400).json({ ok: false, error: "No valid YouTube IDs found" });

  // upsert with meta
  const set = new Set(db.items.map(x => x.id));
  let added = 0;
  const now = Date.now();

  for (const id of ids) {
    if (!set.has(id)) {
      const meta = await fetchMeta(id);
      db.items.push({
        id,
        tags: [...cleanTags],
        addedAt: now,
        title: meta.title,
        channel: meta.channel,
      });
      set.add(id);
      added++;
    } else if (cleanTags.length) {
      // merge tags on existing
      const item = db.items.find(x => x.id === id)!;
      item.tags = Array.from(new Set([...item.tags, ...cleanTags]));
      // backfill title/channel if missing
      if (!item.title || !item.channel) {
        const meta = await fetchMeta(id);
        item.title = item.title || meta.title;
        item.channel = item.channel || meta.channel;
      }
    }
  }

  saveDB(db);
  res.json({ ok: true, added, total: db.items.length });
});


// Paginated playlist (+filter by tag, search)
app.get("/api/playlist", async (req, res) => {
  const offset = Math.max(0, Number(req.query.offset ?? 0));
  const limit  = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
  const tag    = (req.query.tag ? String(req.query.tag) : undefined);
  const q      = (req.query.q ? String(req.query.q) : undefined);
  const sort   = (req.query.sort === "oldest" ? "oldest" : "newest");

  const itemsFiltered = filterSort(db, q, tag, sort);

  // Backfill meta for any items lacking title/channel
  let mutated = false;
  const slice = itemsFiltered.slice(offset, offset + limit);
  for (const it of slice) {
    if (!it.title || !it.channel) {
      const meta = await fetchMeta(it.id);
      if (!it.title) it.title = meta.title;
      if (!it.channel) it.channel = meta.channel;
      mutated = true;
    }
  }
  if (mutated) saveDB(db);

  res.json({
    count: itemsFiltered.length,
    offset,
    limit,
    items: slice,
    tags: Array.from(new Set(db.items.flatMap(i => i.tags))).sort(),
  });
});


// Bulk URLs (respects filters)
app.get("/api/bulk", (req, res) => {
  const tag = (req.query.tag ? String(req.query.tag) : undefined);
  const q   = (req.query.q ? String(req.query.q) : undefined);
  const ids = filterSort(db, q, tag).map(i => i.id);
  const groups = chunk(ids, 45).map(g => `https://www.youtube.com/watch_videos?video_ids=${g.join(",")}`);
  res.json({ groups });
});

// Remove a single video
app.delete("/api/item/:id", (req, res) => {
  const ok = removeId(db, String(req.params.id));
  res.json({ ok });
});

// Tag add/remove on a single video
app.patch("/api/item/:id", (req, res) => {
  const id = String(req.params.id);
  const action = req.body?.action === "remove" ? "remove" : "add";
  const tag = String(req.body?.tag ?? "").trim();
  if (!tag) return res.status(400).json({ ok: false, error: "Missing tag" });
  const ok = retagId(db, id, action, tag);
  res.json({ ok });
});

// Health
app.get("/healthz", (_req, res) => res.send("ok"));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[yt-sharelinks] listening on 0.0.0.0:${PORT}`);
  console.log(`DATA_DIR=${DATA_DIR}`);
  console.log(`DB_FILE=${DB_FILE}`);
});

