// Persistent mapping: WhatsApp chat <-> Telegram forum topic, message ids for replies.
// File: data/map.json  { topics: {waJid: tgThreadId}, names: {waJid: name},
//   aliases: {altJid: canonicalJid}, tgToWa: {tgMsgId: {jid, waId, stub}}, waToTg: {waId: tgMsgId} }
//
// The key rule: mapping is by JID, NEVER by topic name. Renaming a topic in
// Telegram changes nothing — the thread id stays linked to the same JID.
// Aliases exist because one person can arrive as phone JID (@s.whatsapp.net)
// or LID (@lid); both forms point at the same canonical JID and one topic.
const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "data");
const FILE = path.join(DIR, "map.json");

function empty() {
  return { topics: {}, names: {}, aliases: {}, tgToWa: {}, waToTg: {} };
}

let data = empty();
try {
  if (fs.existsSync(FILE)) data = { ...empty(), ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
} catch (e) {
  console.log("[wategram] map.json unreadable, starting fresh:", e.message);
}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(DIR, { recursive: true });
      const tmp = FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, FILE);
    } catch (e) {
      console.log("[wategram] map save failed:", e.message);
    }
  }, 300);
}

function resolveJid(jid) {
  let cur = jid;
  for (let i = 0; i < 3; i++) {
    const next = data.aliases[cur];
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}
function addAlias(altJid, canonicalJid) {
  if (!altJid || !canonicalJid || altJid === canonicalJid) return;
  const canon = resolveJid(canonicalJid);
  if (data.aliases[altJid] !== canon) {
    data.aliases[altJid] = canon;
    save();
  }
}
function jidToTopic(jid) { return data.topics[resolveJid(jid)] || null; }
function topicToJid(threadId) {
  for (const [jid, t] of Object.entries(data.topics)) {
    if (String(t) === String(threadId)) return jid;
  }
  return null;
}
function setTopic(jid, threadId, name) {
  const canon = resolveJid(jid);
  data.topics[canon] = threadId;
  if (name) data.names[canon] = name;
  save();
}
function dropTopic(threadId) {
  for (const [jid, t] of Object.entries(data.topics)) {
    if (String(t) === String(threadId)) delete data.topics[jid];
  }
  save();
}
function nameFor(jid) { return data.names[resolveJid(jid)] || null; }
function setName(jid, name) { if (name) { data.names[resolveJid(jid)] = name; save(); } }

// Minimal quoted stub Baileys needs: { key, message }. Stored so a Telegram
// reply to a bridged message can quote the original WhatsApp message.
function linkMessages({ jid, waId, tgMsgId, stub }) {
  const canon = resolveJid(jid);
  if (tgMsgId) data.tgToWa[String(tgMsgId)] = { jid: canon, waId, stub: stub || null };
  if (waId && tgMsgId) data.waToTg[waId] = String(tgMsgId);
  // Cap the reply maps so the file never grows forever.
  const tgKeys = Object.keys(data.tgToWa);
  if (tgKeys.length > 5000) {
    for (const k of tgKeys.slice(0, tgKeys.length - 5000)) delete data.tgToWa[k];
  }
  save();
}
function quotedStubForTg(tgMsgId) {
  const e = data.tgToWa[String(tgMsgId)];
  return e ? e.stub || null : null;
}

module.exports = { resolveJid, addAlias, jidToTopic, topicToJid, setTopic, dropTopic, nameFor, setName, linkMessages, quotedStubForTg };
