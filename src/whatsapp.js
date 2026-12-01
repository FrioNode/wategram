// WhatsApp side of wategram. Reuses Luna's connection pattern
// (useMultiFileAuthState + fetchLatestBaileysVersion + QR + reconnect)
// but nothing Luna-specific: no commands, no Mongo, no status watcher.
// Auth lives in ./auth/ (fresh QR login — Luna's heart/ was empty).
const {
  default: makeWASocket,
  fetchLatestBaileysVersion,
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  jidNormalizedUser,
} = require("baileys");
const NodeCache = require("node-cache");
const pino = require("pino");
const qrCode = require("qrcode-terminal");
const path = require("path");

const AUTH_DIR = path.join(__dirname, "..", "auth");
const retryCache = new NodeCache({ stdTTL: 60 * 5, checkperiod: 60, useClones: false, maxKeys: 10000 });
const msgStore = new Map(); // waId -> full WA message (for retries + quoted replies)
const groupNameCache = new Map();

function remember(msg) {
  msgStore.set(msg.key.id, msg);
  if (msgStore.size > 1000) msgStore.delete(msgStore.keys().next().value);
}

function textOf(m) {
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  );
}

// kind: text | image | video | audio | voice | document | sticker | contact
//       | location | poll | reaction | call | status | unsupported
function classify(m) {
  if (!m) return "unsupported";
  if (m.conversation || m.extendedTextMessage) return "text";
  if (m.imageMessage) return "image";
  if (m.videoMessage) return "video";
  if (m.audioMessage) return m.audioMessage.ptt ? "voice" : "audio";
  if (m.documentMessage) return "document";
  if (m.stickerMessage) return "sticker";
  if (m.contactMessage || m.contactsArrayMessage) return "contact";
  if (m.locationMessage || m.liveLocationMessage) return "location";
  if (m.pollCreationMessage || m.pollUpdateMessage) return "poll";
  if (m.reactionMessage) return "reaction";
  if (m.protocolMessage) return "unsupported";
  return "unsupported";
}

const UNSUPPORTED_LABEL = {
  contact: "Contact card",
  location: "Location",
  poll: "Poll",
  reaction: "Reaction",
  unsupported: "Message",
};

// --- Identity: phone number first, then LID. pushName is label-only. ---
function phoneFromJid(j) {
  if (!j) return null;
  return j.endsWith("@s.whatsapp.net") ? j.replace("@s.whatsapp.net", "") : null;
}
function lidFromJid(j) {
  if (!j) return null;
  return j.endsWith("@lid") ? j.replace("@lid", "") : null;
}
// DM topic label: phone number if available (from the JID itself, or from
// the old-JID form in remoteJidAlt when the main JID is a hidden LID),
// else the LID. pushName appended when present — never the key.
function dmLabel({ jid, altJid, pushName }) {
  const number = phoneFromJid(jid) || phoneFromJid(altJid);
  const lid = lidFromJid(jid) || lidFromJid(altJid);
  let label = number ? `+${number}` : lid ? `lid:${lid}` : jid;
  if (pushName && pushName !== label) label += ` · ${pushName}`;
  return label;
}
function senderLabel({ participant, participantAlt, pushName }) {
  const number = phoneFromJid(participant) || phoneFromJid(participantAlt);
  const lid = lidFromJid(participant) || lidFromJid(participantAlt);
  if (pushName) return pushName;
  if (number) return `+${number}`;
  if (lid) return `lid:${lid}`;
  return "";
}

async function startWhatsApp({ log, onMessage, onOpen }) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  log(`Baileys v${version.join(".")} (latest: ${isLatest})`);

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    browser: ["Wategram", "Chrome", "120.0.0.0"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" }).child({})),
    },
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => {
      const msg = msgStore.get(key.id);
      return msg?.message || undefined;
    },
    msgRetryCounterCache: retryCache,
    defaultQueryTimeoutMs: 60000,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { qr, connection, lastDisconnect } = update;
    if (qr) {
      log("Scan this QR with WhatsApp (Linked devices):");
      qrCode.generate(qr, { small: true });
    }
    if (connection === "open") {
      log(`WhatsApp connected as ${jidNormalizedUser(sock.user?.id || "")}`);
      if (onOpen) onOpen(sock);
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log("Logged out of WhatsApp. Delete auth/ and restart to pair again.");
        process.exit(1);
      }
      log(`WhatsApp closed (code ${code}), reconnecting in 5s...`);
      setTimeout(() => startWhatsApp({ log, onMessage, onOpen }).catch((e) => {
        log("Reconnect failed: " + (e?.message || e));
        process.exit(1);
      }), 5000);
    }
  });

  async function groupSubject(jid) {
    if (groupNameCache.has(jid)) return groupNameCache.get(jid);
    try {
      const meta = await sock.groupMetadata(jid);
      groupNameCache.set(jid, meta.subject || jid);
      return meta.subject || jid;
    } catch { return jid; }
  }

  sock.ev.on("messages.upsert", async (update) => {
    if (update.type !== "notify") return;
    for (const msg of update.messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = jidNormalizedUser(msg.key.remoteJid);
        const altJid = msg.key.remoteJidAlt ? jidNormalizedUser(msg.key.remoteJidAlt) : null;
        if (jid === "status@broadcast") continue;
        remember(msg);
        const m = msg.message;
        const kind = classify(m);
        const isGroup = jid.endsWith("@g.us");
        const name = isGroup
          ? await groupSubject(jid)
          : dmLabel({ jid, altJid, pushName: msg.pushName });
        const participant = msg.key.participant ? jidNormalizedUser(msg.key.participant) : null;
        const participantAlt = msg.key.participantAlt ? jidNormalizedUser(msg.key.participantAlt) : null;
        const out = {
          jid, altJid, id: msg.key.id, isGroup,
          pushName: msg.pushName || "",
          senderJid: participant || jid,
          senderName: isGroup
            ? senderLabel({ participant, participantAlt, pushName: msg.pushName })
            : "",
          name, text: textOf(m), kind,
          unsupportedLabel: UNSUPPORTED_LABEL[kind] || null,
          buffer: null, mimetype: null, fileName: null,
          stub: { key: msg.key, message: m },
        };
        if (["image", "video", "audio", "voice", "document", "sticker"].includes(kind)) {
          try {
            out.buffer = await downloadMediaMessage(msg, "buffer", {});
            out.mimetype =
              m.imageMessage?.mimetype || m.videoMessage?.mimetype ||
              m.audioMessage?.mimetype || m.documentMessage?.mimetype ||
              m.stickerMessage?.mimetype || null;
            out.fileName =
              m.documentMessage?.fileName ||
              (kind === "image" ? "image.jpg" : kind === "video" ? "video.mp4" : kind === "sticker" ? "sticker.webp" : null);
          } catch (e) {
            log(`Media download failed for ${msg.key.id}: ${e?.message || e}`);
            out.kind = "unsupported";
            out.unsupportedLabel = "Media (download failed)";
          }
        }
        onMessage(out);
      } catch (e) {
        log("messages.upsert error: " + (e?.message || e));
      }
    }
  });

  async function sendText(jid, text, quotedStub) {
    const opts = quotedStub ? { quoted: quotedStub } : {};
    return sock.sendMessage(jid, { text }, opts);
  }

  async function sendMedia(jid, { kind, buffer, mimetype, fileName, caption, quotedStub }) {
    const opts = quotedStub ? { quoted: quotedStub } : {};
    if (kind === "photo" || kind === "image") return sock.sendMessage(jid, { image: buffer, caption: caption || undefined, mimetype }, opts);
    if (kind === "video") return sock.sendMessage(jid, { video: buffer, caption: caption || undefined, mimetype }, opts);
    if (kind === "voice") return sock.sendMessage(jid, { audio: buffer, mimetype: mimetype || "audio/ogg; codecs=opus", ptt: true }, opts);
    if (kind === "audio") return sock.sendMessage(jid, { audio: buffer, mimetype: mimetype || "audio/mpeg" }, opts);
    if (kind === "sticker") return sock.sendMessage(jid, { sticker: buffer }, opts);
    return sock.sendMessage(jid, { document: buffer, mimetype: mimetype || "application/octet-stream", fileName: fileName || "file", caption: caption || undefined }, opts);
  }

  return { sock, sendText, sendMedia };
}

module.exports = { startWhatsApp };
