// Persistent mapping: WhatsApp chat <-> Telegram forum topic, message ids for replies.
// Topics/names/aliases live in data/map.json (small, one entry per chat).
// Reply links (Telegram message <-> WhatsApp message + quoted stub) live in
// data/wategram.db (SQLite, the built-in node:sqlite) — one row per bridged
// message, indexed both ways, capped at 5000. A JSON file rewritten in full on
// every message was the wrong shape for that.
//
// The key rule: mapping is by JID, NEVER by topic name. Renaming a topic in
// Telegram changes nothing — the thread id stays linked to the same JID.
// Aliases exist because one person can arrive as phone JID (@s.whatsapp.net)
// or LID (@lid); both forms point at the same canonical JID and one topic.
import * as fs from "fs";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import type { WAMessage } from "baileys";

export interface TgToWaEntry {
  jid: string;
  waId: string;
  stub: WAMessage | null;
}

interface MapData {
  topics: Record<string, number>;
  names: Record<string, string>;
  aliases: Record<string, string>;
}

// Legacy shape: map.json used to also carry the reply maps. Any entries found
// here are migrated into SQLite once, then dropped from the JSON.
interface LegacyMapData extends MapData {
  tgToWa?: Record<string, TgToWaEntry>;
  waToTg?: Record<string, string>;
}

const DIR = path.join(__dirname, "..", "data");
const FILE = path.join(DIR, "map.json");
const DB_FILE = path.join(DIR, "wategram.db");
const LINK_CAP = 5000;

function empty(): MapData {
  return { topics: {}, names: {}, aliases: {} };
}

let data: MapData = empty();
try {
  if (fs.existsSync(FILE)) {
    data = { ...empty(), ...(JSON.parse(fs.readFileSync(FILE, "utf8")) as LegacyMapData) };
  }
} catch (e) {
  console.log("[wategram] map.json unreadable, starting fresh:", (e as Error).message);
}

let timer: ReturnType<typeof setTimeout> | null = null;
function save(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      const tmp = FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, FILE);
    } catch (e) {
      console.log("[wategram] map save failed:", (e as Error).message);
    }
  }, 300);
}

fs.mkdirSync(DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS links (
    tg_msg_id TEXT PRIMARY KEY,
    jid TEXT NOT NULL,
    wa_id TEXT NOT NULL,
    stub TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_links_wa_id ON links (wa_id);
`);

// One-time migration: reply links that still live in map.json move to SQLite,
// then the JSON is saved without them.
try {
  const legacy = data as LegacyMapData;
  const old = legacy.tgToWa ?? {};
  const keys = Object.keys(old);
  if (keys.length > 0) {
    const insert = db.prepare(
      "INSERT OR REPLACE INTO links (tg_msg_id, jid, wa_id, stub, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const now = Date.now();
    for (const tgMsgId of keys) {
      const e = old[tgMsgId];
      insert.run(tgMsgId, e.jid, e.waId, e.stub ? JSON.stringify(e.stub) : null, now);
    }
    delete legacy.tgToWa;
    delete legacy.waToTg;
    console.log(`[wategram] migrated ${keys.length} reply links from map.json to SQLite`);
    save();
  }
} catch (e) {
  console.log("[wategram] link migration failed:", (e as Error).message);
}

export function resolveJid(jid: string): string {
  let cur = jid;
  for (let i = 0; i < 3; i++) {
    const next = data.aliases[cur];
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

export function addAlias(altJid: string | null, canonicalJid: string): void {
  if (!altJid || altJid === canonicalJid) return;
  const canon = resolveJid(canonicalJid);
  if (data.aliases[altJid] !== canon) {
    data.aliases[altJid] = canon;
    save();
  }
}

export function jidToTopic(jid: string): number | null {
  return data.topics[resolveJid(jid)] ?? null;
}

export function topicToJid(threadId: number): string | null {
  for (const [jid, t] of Object.entries(data.topics)) {
    if (String(t) === String(threadId)) return jid;
  }
  return null;
}

export function setTopic(jid: string, threadId: number, name: string): void {
  const canon = resolveJid(jid);
  data.topics[canon] = threadId;
  if (name) data.names[canon] = name;
  save();
}

export function dropTopic(threadId: number): void {
  for (const [jid, t] of Object.entries(data.topics)) {
    if (String(t) === String(threadId)) delete data.topics[jid];
  }
  save();
}

export function nameFor(jid: string): string | null {
  return data.names[resolveJid(jid)] ?? null;
}

export function setName(jid: string, name: string): void {
  if (name) {
    data.names[resolveJid(jid)] = name;
    save();
  }
}

// Minimal quoted stub Baileys needs: { key, message }. Stored so a Telegram
// reply to a bridged message can quote the original WhatsApp message.
export function linkMessages(args: { jid: string; waId: string; tgMsgId: number; stub: WAMessage }): void {
  const canon = resolveJid(args.jid);
  db.prepare(
    "INSERT OR REPLACE INTO links (tg_msg_id, jid, wa_id, stub, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(String(args.tgMsgId), canon, args.waId, JSON.stringify(args.stub), Date.now());
  // Cap the reply links so the table never grows forever (oldest go first).
  db.prepare(
    "DELETE FROM links WHERE rowid NOT IN (SELECT rowid FROM links ORDER BY rowid DESC LIMIT ?)",
  ).run(LINK_CAP);
}

export function quotedStubForTg(tgMsgId: number): WAMessage | null {
  const row = db.prepare("SELECT stub FROM links WHERE tg_msg_id = ?").get(String(tgMsgId)) as
    | { stub?: unknown }
    | undefined;
  const stub = row?.stub;
  if (typeof stub !== "string" || !stub) return null;
  try {
    return JSON.parse(stub) as WAMessage;
  } catch {
    return null;
  }
}

// Telegram message id for a bridged WhatsApp message id, via the indexed wa_id column.
export function tgMsgIdForWa(waId: string): number | null {
  const row = db.prepare("SELECT tg_msg_id FROM links WHERE wa_id = ?").get(waId) as { tg_msg_id?: unknown } | undefined;
  if (!row || typeof row.tg_msg_id !== "string" || !row.tg_msg_id) return null;
  const n = Number(row.tg_msg_id);
  return Number.isFinite(n) ? n : null;
}
