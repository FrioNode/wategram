// Persistent mapping: WhatsApp chat <-> Telegram forum topic, message ids for replies.
// File: data/map.json  { topics: {waJid: tgThreadId}, names: {waJid: name},
//   aliases: {altJid: canonicalJid}, tgToWa: {tgMsgId: {jid, waId, stub}}, waToTg: {waId: tgMsgId} }
//
// The key rule: mapping is by JID, NEVER by topic name. Renaming a topic in
// Telegram changes nothing — the thread id stays linked to the same JID.
// Aliases exist because one person can arrive as phone JID (@s.whatsapp.net)
// or LID (@lid); both forms point at the same canonical JID and one topic.
import * as fs from "fs";
import * as path from "path";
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
  tgToWa: Record<string, TgToWaEntry>;
  waToTg: Record<string, string>;
}

const DIR = path.join(__dirname, "..", "data");
const FILE = path.join(DIR, "map.json");

function empty(): MapData {
  return { topics: {}, names: {}, aliases: {}, tgToWa: {}, waToTg: {} };
}

let data: MapData = empty();
try {
  if (fs.existsSync(FILE)) {
    data = { ...empty(), ...(JSON.parse(fs.readFileSync(FILE, "utf8")) as MapData) };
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
  data.tgToWa[String(args.tgMsgId)] = { jid: canon, waId: args.waId, stub: args.stub };
  data.waToTg[args.waId] = String(args.tgMsgId);
  // Cap the reply maps so the file never grows forever.
  const tgKeys = Object.keys(data.tgToWa);
  if (tgKeys.length > 5000) {
    for (const k of tgKeys.slice(0, tgKeys.length - 5000)) delete data.tgToWa[k];
  }
  save();
}

export function quotedStubForTg(tgMsgId: number): WAMessage | null {
  const e = data.tgToWa[String(tgMsgId)];
  return e ? e.stub : null;
}
