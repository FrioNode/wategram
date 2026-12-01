// wategram — WhatsApp-to-Telegram bridge.
// Live in Telegram, keep your WhatsApp number. One private supergroup,
// one forum topic per WhatsApp chat/group. Type in a topic to reply.
// Calls, Status, disappearing messages, polls etc. are NOT bridged:
// the bridge just says "open WhatsApp to view it" (same as WhatsApp Web).
//
// Identity: topics are keyed by canonical WhatsApp JID, never by topic
// name — rename a topic freely, routing is unaffected. One person can
// arrive as phone JID (@s.whatsapp.net) or LID (@lid); both forms are
// aliased to the same canonical JID and one topic (see src/store.js).
// Topic names: phone number first (+number · pushName), else LID.
require("dotenv").config();
const store = require("./src/store");
const { startWhatsApp } = require("./src/whatsapp");
const { startTelegram } = require("./src/telegram");

const log = (...a) => console.log(`[wategram ${new Date().toLocaleString("en-GB")}]`, ...a);

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const GROUP_ID = process.env.TELEGRAM_GROUP_ID;
const OWNER_ID = process.env.TG_OWNER_ID || "";
if (!TOKEN || !GROUP_ID) {
  log("Missing config. Copy .env.example to .env and set TELEGRAM_BOT_TOKEN + TELEGRAM_GROUP_ID.");
  process.exit(1);
}

async function main() {
  const tg = await startTelegram({
    log, token: TOKEN, groupId: GROUP_ID, ownerId: OWNER_ID,
    onMessage: onTelegramMessage,
  });
  const wa = await startWhatsApp({
    log,
    onMessage: onWhatsAppMessage,
    onOpen: () => log("Bridge live: WhatsApp <-> Telegram topics."),
  });

  // ---- WhatsApp -> Telegram ----
  async function onWhatsAppMessage(m) {
    // Canonicalise: the same person may arrive under their LID or phone JID.
    const canonical = store.resolveJid(m.jid);
    if (m.altJid) store.addAlias(m.altJid, canonical);
    try {
      let threadId = store.jidToTopic(canonical);
      if (!threadId) {
        try {
          threadId = await tg.ensureTopic(canonical, m.name);
          store.setTopic(canonical, threadId, m.name);
          log(`New topic for ${m.name} (${canonical}) -> ${threadId}`);
        } catch (e) {
          log(`Cannot create topic for ${m.name}: ${e?.message || e} (is the bot admin? are Topics on?)`);
          return;
        }
      }
      const prefix = m.isGroup && m.senderName ? `${m.senderName}: ` : "";
      let sent = null;
      try {
        if (m.kind === "text") {
          sent = await tg.sendText(threadId, prefix + m.text);
        } else if (m.kind === "image") {
          sent = await tg.sendPhoto(threadId, m.buffer, prefix + (m.text || ""));
        } else if (m.kind === "video") {
          sent = await tg.sendVideo(threadId, m.buffer, prefix + (m.text || ""));
        } else if (m.kind === "voice") {
          sent = await tg.sendVoice(threadId, m.buffer, prefix + (m.text || ""));
        } else if (m.kind === "audio" || m.kind === "document") {
          sent = await tg.sendDocument(threadId, m.buffer, m.fileName, prefix + (m.text || ""));
        } else if (m.kind === "sticker") {
          try { sent = await tg.sendSticker(threadId, m.buffer); }
          catch { sent = await tg.sendDocument(threadId, m.buffer, "sticker.webp", prefix + "Sticker"); }
        } else {
          // Calls, Status, polls, contacts, locations, disappearing... — his call:
          // don't bridge them, just say open WhatsApp.
          const label = m.unsupportedLabel || "Message";
          sent = await tg.sendText(threadId, `📲 ${label} from ${m.isGroup && m.senderName ? m.senderName : m.name} — open WhatsApp to view it.`);
        }
      } catch (e) {
        // Topic deleted in Telegram? Drop the mapping so it recreates next time.
        if (String(e?.message || "").includes("message thread not found")) {
          store.dropTopic(threadId);
          log(`Topic ${threadId} gone, mapping dropped — will recreate on next message.`);
        } else throw e;
      }
      if (sent) store.linkMessages({ jid: canonical, waId: m.id, tgMsgId: sent.message_id, stub: m.stub });
    } catch (e) {
      log(`WA->TG failed for ${canonical}: ${e?.message || e}`);
    }
  }

  // ---- Telegram -> WhatsApp ----
  async function onTelegramMessage(m) {
    try {
      const jid = store.topicToJid(m.threadId);
      if (!jid) {
        await tg.sendText(m.threadId, "No WhatsApp chat linked to this topic yet. It links when the first message arrives.");
        return;
      }
      const quoted = m.replyToTgMsgId ? store.quotedStubForTg(m.replyToTgMsgId) : null;
      if (m.kind === "text") {
        await wa.sendText(jid, m.text, quoted);
      } else if (["photo", "video", "voice", "audio", "document", "sticker"].includes(m.kind) && m.buffer) {
        await wa.sendMedia(jid, { kind: m.kind, buffer: m.buffer, mimetype: m.mimetype, fileName: m.fileName, caption: m.text || undefined, quotedStub: quoted });
      } else {
        await tg.sendText(m.threadId, "That type can't be sent to WhatsApp from here — open WhatsApp to send it.");
        return;
      }
      log(`TG->WA sent to ${jid} (${m.kind})`);
    } catch (e) {
      log(`TG->WA failed: ${e?.message || e}`);
      try { await tg.sendText(m.threadId, `Failed to send to WhatsApp: ${e?.message || e}`); } catch {}
    }
  }

  log("wategram starting — waiting for WhatsApp connection (scan QR if shown)...");
}

main().catch((e) => { log("Fatal: " + (e?.message || e)); process.exit(1); });
