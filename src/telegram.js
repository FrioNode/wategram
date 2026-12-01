// Telegram side of wategram: one private supergroup, Topics on.
// Each WhatsApp chat = one forum topic. Bot posts into the topic,
// Benson types in the topic to reply. No labels, no flat mixed chat.
//
// Safety: ONLY Benson + the bot belong in this group. Any other join is
// banned immediately, and a membership check runs on boot + every 3 hours.
// (Bot API cannot list members, so the checks are count-based: the group
// must have exactly 2 members, owner present, bot present.)
const TelegramBot = require("node-telegram-bot-api");

function cleanTopicName(name) {
  return String(name || "WhatsApp").replace(/[\r\n]+/g, " ").trim().slice(0, 120) || "WhatsApp";
}

async function startTelegram({ log, token, groupId, ownerId, onMessage }) {
  const bot = new TelegramBot(token, { polling: true });
  bot.on("polling_error", (e) => log("Telegram polling error: " + (e?.message || e)));

  const me = await bot.getMe();
  const botId = me.id;
  log(`Telegram bot @${me.username} (id ${me.id})`);

  const guardOn = Boolean(ownerId);
  if (!guardOn) log("WARNING: TG_OWNER_ID not set — membership guard is off, anyone added to the group stays.");
  const isAllowed = (id) => String(id) === String(botId) || (guardOn && String(id) === String(ownerId));

  async function verifyMembership(reason) {
    try {
      const count = await bot.getChatMemberCount(groupId);
      let ownerOk = false, botOk = false;
      if (guardOn) {
        try { const m = await bot.getChatMember(groupId, ownerId); ownerOk = ["member", "administrator", "creator"].includes(m.status); } catch {}
      }
      try { const m = await bot.getChatMember(groupId, botId); botOk = ["member", "administrator"].includes(m.status); } catch {}
      const ok = count === 2 && botOk && (!guardOn || ownerOk);
      if (!ok) {
        const alert = `⚠️ wategram membership check (${reason}): members=${count}, owner present=${ownerOk}, bot present=${botOk}. Only you + the bot should be in this group — check who the extra member is and remove them.`;
        log(alert);
        try { await bot.sendMessage(groupId, alert); } catch {}
        return false;
      }
      log(`Membership check (${reason}): OK — 2 members (you + bot).`);
      return true;
    } catch (e) {
      log(`Membership check (${reason}) failed: ${e?.message || e}`);
      return false;
    }
  }

  // Boot check, then a scan every 3 hours.
  verifyMembership("boot");
  setInterval(() => verifyMembership("3h scan"), 3 * 60 * 60 * 1000);

  bot.on("message", async (msg) => {
    try {
      // Membership guard runs before any other filter: service messages
      // about joins carry no topic and must never be treated as bridge traffic.
      if (msg.new_chat_members?.length) {
        for (const u of msg.new_chat_members) {
          if (isAllowed(u.id)) { log(`Member joined (allowed): ${u.username || u.id}`); continue; }
          if (!guardOn) { log(`Member joined (guard off, kept): ${u.username || u.id}`); continue; }
          try {
            await bot.banChatMember(groupId, u.id);
            log(`Removed intruder ${u.username || ""} (${u.id}) from wategram group`);
            await bot.sendMessage(groupId, `Removed ${u.first_name || u.id} — only you + the bot belong in this group.`);
          } catch (e) {
            log(`FAILED to remove ${u.id}: ${e?.message || e}`);
            try { await bot.sendMessage(groupId, `⚠️ Someone joined (${u.first_name || u.id}) and I could not remove them — check the group now.`); } catch {}
          }
        }
        return;
      }
      if (msg.left_chat_member) {
        log(`Member left: ${msg.left_chat_member.username || msg.left_chat_member.id}`);
        return;
      }

      if (String(msg.chat.id) !== String(groupId)) return;
      if (!msg.message_thread_id) return; // only topic messages are bridge traffic
      if (guardOn && String(msg.from?.id) !== String(ownerId)) return;
      if (msg.from?.is_bot) return;

      const out = {
        threadId: msg.message_thread_id, tgMsgId: msg.message_id,
        replyToTgMsgId: msg.reply_to_message?.message_id || null,
        text: msg.text || msg.caption || "", kind: "text",
        buffer: null, mimetype: null, fileName: null,
      };

      const file = msg.photo?.[msg.photo.length - 1] || msg.document || msg.video || msg.voice || msg.audio || msg.sticker;
      if (msg.photo) { out.kind = "photo"; }
      else if (msg.video) { out.kind = "video"; }
      else if (msg.voice) { out.kind = "voice"; }
      else if (msg.audio) { out.kind = "audio"; }
      else if (msg.sticker) { out.kind = "sticker"; }
      else if (msg.document) { out.kind = "document"; }
      else if (!msg.text && !msg.caption) { out.kind = "unsupported"; }

      if (file && out.kind !== "text") {
        try {
          const link = await bot.getFileLink(file.file_id);
          const res = await fetch(link);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          out.buffer = Buffer.from(await res.arrayBuffer());
          out.mimetype = file.mime_type || null;
          out.fileName = file.file_name || null;
        } catch (e) {
          log(`Telegram file download failed: ${e?.message || e}`);
          out.kind = "unsupported";
          out.buffer = null;
        }
      }
      onMessage(out);
    } catch (e) {
      log("Telegram message error: " + (e?.message || e));
    }
  });

  async function ensureTopic(jid, name) {
    const topic = await bot.createForumTopic(groupId, cleanTopicName(name));
    return topic.message_thread_id;
  }

  // Each sender returns the sent Telegram message (for id mapping).
  async function sendText(threadId, text) {
    return bot.sendMessage(groupId, text, { message_thread_id: threadId });
  }
  async function sendPhoto(threadId, buffer, caption) {
    return bot.sendPhoto(groupId, buffer, { message_thread_id: threadId, caption: caption || undefined });
  }
  async function sendVideo(threadId, buffer, caption) {
    return bot.sendVideo(groupId, buffer, { message_thread_id: threadId, caption: caption || undefined });
  }
  async function sendVoice(threadId, buffer, caption) {
    return bot.sendVoice(groupId, buffer, { message_thread_id: threadId, caption: caption || undefined });
  }
  async function sendDocument(threadId, buffer, fileName, caption) {
    return bot.sendDocument(groupId, buffer, { message_thread_id: threadId, caption: caption || undefined }, { filename: fileName || "file" });
  }
  async function sendSticker(threadId, buffer) {
    return bot.sendSticker(groupId, buffer, { message_thread_id: threadId });
  }

  return { bot, ensureTopic, sendText, sendPhoto, sendVideo, sendVoice, sendDocument, sendSticker, verifyMembership };
}

module.exports = { startTelegram };
