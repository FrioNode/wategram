// wategram — WhatsApp-to-Telegram bridge (TypeScript, single project).
// Live in Telegram, keep your WhatsApp number. One private supergroup,
// one forum topic per WhatsApp chat/group. Type in a topic to reply.
// Calls, Status, disappearing messages, polls etc. are NOT bridged:
// the bridge just says "open WhatsApp to view it" (same as WhatsApp Web).
//
// Identity: topics are keyed by canonical WhatsApp JID, never by topic
// name — rename a topic freely, routing is unaffected. One person can
// arrive as phone JID (@s.whatsapp.net) or LID (@lid); both forms are
// aliased to the same canonical JID and one topic (see store.ts).
// Topic names: phone number first (+number · pushName), else LID.
import dotenv from "dotenv";
dotenv.config();
import * as store from "./store";
import { startWhatsApp } from "./whatsapp";
import type { WaIncoming, WaGroupEvent } from "./whatsapp";
import { startTelegram } from "./telegram";
import type { TgIncoming } from "./telegram";

const log = (...a: unknown[]): void => console.log(`[wategram ${new Date().toLocaleString("en-GB")}]`, ...a);

const TOKEN: string = process.env.TELEGRAM_BOT_TOKEN ?? "";
const GROUP_ID: string = process.env.TELEGRAM_GROUP_ID ?? "";
const OWNER_ID = process.env.TG_OWNER_ID ?? "";
if (!TOKEN || !GROUP_ID) {
  log("Missing config. Copy .env.example to .env and set TELEGRAM_BOT_TOKEN + TELEGRAM_GROUP_ID.");
  process.exit(1);
}

async function main(): Promise<void> {
  const tg = await startTelegram({
    log, token: TOKEN, groupId: GROUP_ID, ownerId: OWNER_ID,
    onMessage: onTelegramMessage,
  });
  const wa = await startWhatsApp({
    log,
    onMessage: onWhatsAppMessage,
    onOpen: () => log("Bridge live: WhatsApp <-> Telegram topics."),
    onGroupEvent: onWhatsAppGroupEvent,
  });

  // ---- WhatsApp group events -> Telegram ----
  async function onWhatsAppGroupEvent(ev: WaGroupEvent): Promise<void> {
    try {
      const threadId = store.jidToTopic(ev.jid);
      if (!threadId) return; // no topic yet; the group gets one when its first message arrives
      await tg.sendText(threadId, ev.text);
      log(`WA group event -> TG topic ${threadId}: ${ev.text.split("\n")[0]}`);
    } catch (e) {
      log(`WA group event failed: ${(e as Error)?.message || String(e)}`);
    }
  }

  // ---- WhatsApp -> Telegram ----
  async function onWhatsAppMessage(m: WaIncoming): Promise<void> {
    // Canonicalise: the same person may arrive under their LID or phone JID.
    const canonical = store.resolveJid(m.jid);
    if (m.altJid) store.addAlias(m.altJid, canonical);
    // Dedup: Baileys re-delivers recent messages as 'notify' after a
    // reconnect/sync (e.g. reopening WhatsApp), which would otherwise
    // re-bridge them as duplicates in Telegram. The links table already
    // holds every bridged message's WA id, so skip any id seen before.
    const alreadyBridged = m.id ? store.tgMsgIdForWa(m.id) : null;
    if (alreadyBridged !== null) {
      log(`WA->TG duplicate skipped for ${canonical}: wa ${m.id} already bridged as tg ${alreadyBridged}`);
      return;
    }
    // Polls are dropped silently: in a busy group they flood the topic
    // with "open WhatsApp to view it" lines and the notice carries no
    // usable info (no question/options). Read polls in WhatsApp.
    if (m.kind === "poll") return;
    try {
      let threadId = store.jidToTopic(canonical);
      if (!threadId) {
        try {
          threadId = await tg.ensureTopic(canonical, m.name);
          store.setTopic(canonical, threadId, m.name);
          log(`New topic for ${m.name} (${canonical}) -> ${threadId}`);
        } catch (e) {
          const msg = (e as Error)?.message || String(e);
          log(`Cannot create topic for ${m.name}: ${msg} (is the bot admin? are Topics on?)`);
          if (msg.includes("not enough rights")) {
            await tg.alertTopicRights(m.name);
          }
          return;
        }
      }
      const replyTo = m.quotedWaId ? store.tgMsgIdForWa(m.quotedWaId) : null;
      const prefix = m.isGroup && m.senderName ? `${m.senderName}: ` : "";
      const who = m.isGroup && m.senderName ? m.senderName : m.name;
      // Telegram limits that used to silently drop media: caption 1024 chars,
      // text 4096 chars, bot file upload ~50MB. Cap/split/notice instead of losing it.
      const fullCaption = prefix + (m.text || "");
      const caption = fullCaption.length > 1024 ? fullCaption.slice(0, 1021) + "…" : fullCaption;
      const TG_FILE_LIMIT = 49 * 1024 * 1024;
      const threadGone = (e: unknown) => String((e as Error)?.message || "").includes("message thread not found");
      let sent: { message_id: number } | null = null;
      try {
        if (m.kind === "text") {
          const body = prefix + m.text;
          for (let i = 0; i < body.length; i += 4096) {
            const s = await tg.sendText(threadId, body.slice(i, i + 4096), i === 0 ? replyTo : null);
            if (i === 0) sent = s;
          }
        } else if (m.kind === "image") {
          try {
            sent = await tg.sendPhoto(threadId, m.buffer as Buffer, caption, replyTo);
          } catch (e) {
            if (threadGone(e)) throw e;
            // e.g. PHOTO_INVALID_DIMENSIONS — a document has no dimension limit.
            log(`WA->TG photo rejected (${(e as Error)?.message}), sending as document.`);
            sent = await tg.sendDocument(threadId, m.buffer as Buffer, m.fileName ?? "photo.jpg", caption, replyTo);
          }
        } else if (m.kind === "video") {
          const buf = m.buffer as Buffer;
          if (buf.length > TG_FILE_LIMIT) {
            const mb = (buf.length / 1024 / 1024).toFixed(1);
            sent = await tg.sendText(threadId, `📲 Video from ${who} (${mb} MB, too large for Telegram) — open WhatsApp to view it.`, replyTo);
          } else {
            try {
              sent = await tg.sendVideo(threadId, buf, caption, replyTo);
            } catch (e) {
              if (threadGone(e)) throw e;
              log(`WA->TG video rejected (${(e as Error)?.message}), sending as document.`);
              sent = await tg.sendDocument(threadId, buf, m.fileName ?? "video.mp4", caption, replyTo);
            }
          }
        } else if (m.kind === "voice") {
          try {
            sent = await tg.sendVoice(threadId, m.buffer as Buffer, caption, replyTo);
          } catch (e) {
            if (threadGone(e)) throw e;
            sent = await tg.sendDocument(threadId, m.buffer as Buffer, m.fileName ?? "voice.ogg", caption, replyTo);
          }
        } else if (m.kind === "audio" || m.kind === "document") {
          const buf = m.buffer as Buffer;
          if (buf.length > TG_FILE_LIMIT) {
            const mb = (buf.length / 1024 / 1024).toFixed(1);
            sent = await tg.sendText(threadId, `📲 ${m.kind === "audio" ? "Audio" : "File"} from ${who} (${mb} MB, too large for Telegram) — open WhatsApp to view it.`, replyTo);
          } else {
            sent = await tg.sendDocument(threadId, buf, m.fileName ?? "file", caption, replyTo);
          }
        } else if (m.kind === "sticker") {
          try {
            sent = await tg.sendSticker(threadId, m.buffer as Buffer, replyTo);
          } catch {
            sent = await tg.sendDocument(threadId, m.buffer as Buffer, "sticker.webp", prefix + "Sticker", replyTo);
          }
        } else {
          // Calls, Status, polls, contacts, locations, disappearing... — his call:
          // don't bridge them, just say open WhatsApp.
          const label = m.unsupportedLabel || "Message";
          sent = await tg.sendText(threadId, `📲 ${label} from ${who} — open WhatsApp to view it.`, replyTo);
        }
        // Caption was truncated to fit Telegram: post the full text so nothing is lost.
        if (sent && m.kind !== "text" && fullCaption.length > 1024) {
          try {
            for (let i = 0; i < fullCaption.length; i += 4096) {
              await tg.sendText(threadId, fullCaption.slice(i, i + 4096), null);
            }
          } catch (e) {
            log(`WA->TG full-caption follow-up failed: ${(e as Error)?.message || String(e)}`);
          }
        }
      } catch (e) {
        // Topic deleted in Telegram? Drop the mapping so it recreates next time.
        if (threadGone(e)) {
          store.dropTopic(threadId);
          log(`Topic ${threadId} gone, mapping dropped — will recreate on next message.`);
        } else {
          // Never silently drop: tell Benson something arrived that couldn't bridge.
          log(`WA->TG send failed for ${canonical} (${m.kind}): ${(e as Error)?.message || String(e)} — posting notice.`);
          try {
            sent = await tg.sendText(threadId, `📲 ${m.kind} from ${who} — couldn't bridge it, open WhatsApp to view it.`, replyTo);
          } catch (e2) {
            log(`WA->TG notice also failed for ${canonical}: ${(e2 as Error)?.message || String(e2)}`);
          }
        }
      }
      if (sent) store.linkMessages({ jid: canonical, waId: m.id, tgMsgId: sent.message_id, stub: m.stub });
    } catch (e) {
      log(`WA->TG failed for ${canonical}: ${(e as Error)?.message || String(e)}`);
    }
  }

  // ---- Telegram -> WhatsApp ----
  async function onTelegramMessage(m: TgIncoming): Promise<void> {
    try {
      const jid = store.topicToJid(m.threadId);
      if (!jid) {
        await tg.sendText(m.threadId, "No WhatsApp chat linked to this topic yet. It links when the first message arrives.");
        return;
      }
      const quoted = m.replyToTgMsgId ? store.quotedStubForTg(m.replyToTgMsgId) : null;
      if (m.replyToTgMsgId) {
        const qid = quoted ? quoted.key.id ?? "?" : "none";
        const qchat = quoted ? quoted.key.remoteJid ?? "none" : "none";
        log(`TG->WA reply topic ${m.threadId} -> ${jid}: replyToTg=${m.replyToTgMsgId} stub=${qid} stubChat=${qchat}${qchat !== "none" && qchat !== jid ? " MISMATCH" : ""}`);
      }
      let sent: Awaited<ReturnType<typeof wa.sendText>>;
      if (m.kind === "text") {
        sent = await wa.sendText(jid, m.text, quoted);
      } else if (
        m.buffer &&
        (m.kind === "photo" || m.kind === "video" || m.kind === "voice" ||
          m.kind === "audio" || m.kind === "document" || m.kind === "sticker" || m.kind === "gif")
      ) {
        sent = await wa.sendMedia(jid, {
          kind: m.kind, buffer: m.buffer, mimetype: m.mimetype,
          fileName: m.fileName, caption: m.text || undefined, quotedStub: quoted,
        });
      } else {
        await tg.sendText(m.threadId, "That type can't be sent to WhatsApp from here — open WhatsApp to send it.");
        return;
      }
      // Link TG->WA sends too, so a reply to a message Benson sent from
      // Telegram can quote it on WhatsApp (previously only WA->TG was linked).
      if (sent && sent.key.id) store.linkMessages({ jid, waId: sent.key.id, tgMsgId: m.tgMsgId, stub: sent });
      log(`TG->WA sent to ${jid} (${m.kind})`);
    } catch (e) {
      log(`TG->WA failed: ${(e as Error)?.message || String(e)}`);
      try {
        await tg.sendText(m.threadId, `Failed to send to WhatsApp: ${(e as Error)?.message || String(e)}`);
      } catch { /* already logged */ }
    }
  }

  log("wategram starting — waiting for WhatsApp connection (scan QR if shown)...");
}

main().catch((e: unknown) => {
  log("Fatal: " + ((e as Error)?.message || String(e)));
  process.exit(1);
});
