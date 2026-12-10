// Telegram side of wategram (grammY): one private supergroup, Topics on.
// Each WhatsApp chat = one forum topic. Bot posts into the topic,
// Benson types in the topic to reply. No labels, no flat mixed chat.
//
// Safety: ONLY Benson + the bot belong in this group. Any other join is
// banned immediately, and a membership check runs on boot + every 3 hours.
// (Bot API cannot list members, so the checks are count-based: the group
// must have exactly 2 members, owner present, bot present.)
import { Bot, InputFile } from "grammy";
import * as fs from "node:fs";

export type TgKind =
  | "text" | "photo" | "video" | "voice" | "audio" | "document" | "sticker" | "gif" | "unsupported";

export interface TgIncoming {
  threadId: number;
  tgMsgId: number;
  replyToTgMsgId: number | null;
  text: string;
  kind: TgKind;
  buffer: Buffer | null;
  mimetype: string | null;
  fileName: string | null;
}

function cleanTopicName(name: string): string {
  return name.replace(/[\r\n]+/g, " ").trim().slice(0, 120) || "WhatsApp";
}

export async function startTelegram(args: {
  log: (...a: unknown[]) => void;
  token: string;
  groupId: string;
  ownerId: string;
  onMessage: (m: TgIncoming) => void;
}) {
  const { log, token, groupId, ownerId, onMessage } = args;
  // botInfo is set explicitly so polling/handleUpdate never fails with
  // "Bot not initialized" (Dec 10: the bot lost its init state and the
  // bridge stopped sending/receiving until a restart). Values are from
  // getMe for @wategrambot; if the token ever changes to a different bot,
  // update these to that bot's getMe result.
  const bot = new Bot(token, {
    botInfo: {
      id: 9262618329,
      is_bot: true,
      first_name: "Wategram",
      username: "wategrambot",
      active_usernames: ["wategrambot"],
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      needs_inline_query_location: false,
      supports_guest_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      has_topic_sidebar: false,
      allows_users_to_create_topics: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    },
  });
  bot.catch((err) => {
    log("Telegram error: " + err.message);
  });

  const me = await bot.api.getMe();
  const botId = me.id;
  log(`Telegram bot @${me.username} (id ${me.id})`);

  const guardOn = Boolean(ownerId);
  if (!guardOn) log("WARNING: TG_OWNER_ID not set — membership guard is off, anyone added to the group stays.");
  const isAllowed = (id: number): boolean =>
    String(id) === String(botId) || (guardOn && String(id) === String(ownerId));

  async function verifyMembership(reason: string): Promise<boolean> {
    try {
      const count = await bot.api.getChatMemberCount(groupId);
      let ownerOk = false;
      let botOk = false;
      if (guardOn) {
        try {
          const m = await bot.api.getChatMember(groupId, Number(ownerId));
          ownerOk = ["member", "administrator", "creator"].includes(m.status);
        } catch { /* owner lookup failed — treated as absent */ }
      }
      try {
        const m = await bot.api.getChatMember(groupId, botId);
        botOk = ["member", "administrator"].includes(m.status);
      } catch { /* bot lookup failed — treated as absent */ }
      const ok = count === 2 && botOk && (!guardOn || ownerOk);
      if (!ok) {
        const alert = `⚠️ wategram membership check (${reason}): members=${count}, owner present=${ownerOk}, bot present=${botOk}. Only you + the bot should be in this group — check who the extra member is and remove them.`;
        log(alert);
        try {
          await bot.api.sendMessage(groupId, alert);
        } catch { /* alert send failed — log already has it */ }
        return false;
      }
      log(`Membership check (${reason}): OK — 2 members (you + bot).`);
      return true;
    } catch (e) {
      log(`Membership check (${reason}) failed: ${(e as Error)?.message || String(e)}`);
      return false;
    }
  }

  // Boot check, then a scan every 3 hours.
  void verifyMembership("boot");
  setInterval(() => {
    void verifyMembership("3h scan");
  }, 3 * 60 * 60 * 1000);

  bot.on("message", async (ctx) => {
    try {
      const msg = ctx.message;
      // Membership guard runs before any other filter: service messages
      // about joins carry no topic and must never be treated as bridge traffic.
      if (msg.new_chat_members?.length) {
        for (const u of msg.new_chat_members) {
          if (isAllowed(u.id)) {
            log(`Member joined (allowed): ${u.username ?? u.id}`);
            continue;
          }
          if (!guardOn) {
            log(`Member joined (guard off, kept): ${u.username ?? u.id}`);
            continue;
          }
          try {
            await ctx.api.banChatMember(groupId, u.id);
            log(`Removed intruder ${u.username ?? ""} (${u.id}) from wategram group`);
            await ctx.api.sendMessage(groupId, `Removed ${u.first_name ?? u.id} — only you + the bot belong in this group.`);
          } catch (e) {
            log(`FAILED to remove ${u.id}: ${(e as Error)?.message || String(e)}`);
            try {
              await ctx.api.sendMessage(groupId, `⚠️ Someone joined (${u.first_name ?? u.id}) and I could not remove them — check the group now.`);
            } catch { /* already logged */ }
          }
        }
        return;
      }
      if (msg.left_chat_member) {
        log(`Member left: ${msg.left_chat_member.username ?? msg.left_chat_member.id}`);
        return;
      }

      // Service messages (topic renamed/created/closed, pins, etc.) are not
      // bridge traffic. Delete them silently so the topic stays clean; if
      // deleting is impossible (no delete right), just ignore them — never
      // complain about them.
      const isService =
        !!msg.forum_topic_created || !!msg.forum_topic_edited || !!msg.forum_topic_closed || !!msg.forum_topic_reopened ||
        !!msg.pinned_message || !!msg.group_chat_created || !!msg.supergroup_chat_created || !!msg.channel_chat_created ||
        !!msg.migrate_to_chat_id || !!msg.migrate_from_chat_id || !!msg.delete_chat_photo || !!msg.new_chat_photo ||
        !!msg.new_chat_title || !!msg.message_auto_delete_timer_changed || !!msg.video_chat_started || !!msg.video_chat_ended ||
        !!msg.video_chat_scheduled || !!msg.video_chat_participants_invited;
      if (isService) {
        try {
          await ctx.api.deleteMessage(groupId, msg.message_id);
        } catch {
          // no delete right — ignore silently
        }
        return;
      }

      if (String(ctx.chat.id) !== groupId) return;
      const threadId = msg.message_thread_id;
      if (!threadId) return; // only topic messages are bridge traffic
      if (guardOn && String(ctx.from?.id) !== ownerId) return;
      if (ctx.from?.is_bot) return;

      const out: TgIncoming = {
        threadId,
        tgMsgId: msg.message_id,
        replyToTgMsgId: msg.reply_to_message?.message_id ?? null,
        text: msg.text ?? msg.caption ?? "",
        kind: "text",
        buffer: null,
        mimetype: null,
        fileName: null,
      };

      let fileId: string | null = null;
      if (msg.photo?.length) {
        out.kind = "photo";
        fileId = msg.photo[msg.photo.length - 1].file_id;
      } else if (msg.video) {
        out.kind = "video";
        fileId = msg.video.file_id;
        out.mimetype = msg.video.mime_type ?? null;
        out.fileName = msg.video.file_name ?? null;
      } else if (msg.animation) {
        out.kind = "gif";
        fileId = msg.animation.file_id;
        out.mimetype = msg.animation.mime_type ?? null;
      } else if (msg.voice) {
        out.kind = "voice";
        fileId = msg.voice.file_id;
        out.mimetype = msg.voice.mime_type ?? null;
      } else if (msg.audio) {
        out.kind = "audio";
        fileId = msg.audio.file_id;
        out.mimetype = msg.audio.mime_type ?? null;
        out.fileName = msg.audio.file_name ?? null;
      } else if (msg.sticker) {
        out.kind = "sticker";
        fileId = msg.sticker.file_id;
      } else if (msg.document) {
        out.kind = "document";
        fileId = msg.document.file_id;
        out.mimetype = msg.document.mime_type ?? null;
        out.fileName = msg.document.file_name ?? null;
      } else if (!msg.text && !msg.caption) {
        out.kind = "unsupported";
      }

      if (fileId && out.kind !== "text") {
        try {
          const f = await ctx.api.getFile(fileId);
          if (!f.file_path) throw new Error("Telegram gave no file path");
          const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          out.buffer = Buffer.from(await res.arrayBuffer());
        } catch (e) {
          log(`Telegram file download failed: ${(e as Error)?.message || String(e)}`);
          out.kind = "unsupported";
          out.buffer = null;
        }
      }
      onMessage(out);
    } catch (e) {
      log("Telegram message error: " + ((e as Error)?.message || String(e)));
    }
  });

  // ---- Supervised long polling (replaces bot.start()) ----
  // grammY's built-in loop rethrows 401/409 out of bot.start() — an
  // unhandled rejection that kills the whole bridge (Dec 8: a 409 from a
  // second poller crashed the process) — and a hung long-poll stalls the
  // loop silently with no error at all (Dec 9: polling dead, TG->WA sends
  // stopped, queued updates only flushed after a manual restart). This
  // loop owns polling so it heals itself instead:
  // - every getUpdates round (even empty) refreshes a heartbeat file the
  //   external watchdog reads, so a stall is visible within minutes;
  // - each HTTP call has a client-side timeout, so a stalled long-poll can
  //   never hang the loop forever;
  // - 409 (second poller) / 401: alert the group once per episode, back
  //   off, keep retrying — never crash the bridge, never drop queued
  //   updates (no drop_pending_updates; offset resumes from the last
  //   update id, same as stock grammY on a fresh boot).
  const HEARTBEAT_FILE = "data/tg-poll-heartbeat.json";
  let lastPollOk = Date.now();
  let lastUpdateId = 0;
  let lastPollError = "";
  let pollAttempts = 0;
  let alerted409 = false;

  function writeHeartbeat(): void {
    try {
      fs.writeFileSync(
        HEARTBEAT_FILE,
        JSON.stringify({ lastPollOk, lastUpdateId, lastPollError, updatedAt: new Date().toISOString() }) + "\n",
      );
    } catch {
      // Heartbeat is best-effort; the watchdog treats a missing/stale file as unhealthy.
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function alertPoller(msg: string): Promise<void> {
    try {
      await bot.api.sendMessage(groupId, `⚠️ wategram poller: ${msg}`);
    } catch {
      // Alert is best-effort; the log already has it.
    }
  }

  // grammY 1.48 types the polling signal as abort-controller@3's
  // AbortSignal; the global signal is runtime-compatible, so cast once here.
  type PollSignal = Parameters<InstanceType<typeof Bot>["api"]["getUpdates"]>[1];

  async function pollLoop(): Promise<void> {
    let backoffMs = 3000;
    for (;;) {
      try {
        const updates = await bot.api.getUpdates(
          { offset: lastUpdateId + 1, timeout: 30 },
          AbortSignal.timeout(45000) as unknown as PollSignal,
        );
        lastPollOk = Date.now();
        lastPollError = "";
        pollAttempts = 0;
        backoffMs = 3000;
        if (alerted409) {
          alerted409 = false;
          log("Telegram polling recovered after 409.");
        }
        writeHeartbeat();
        for (const u of updates) {
          lastUpdateId = Math.max(lastUpdateId, u.update_id);
          await bot.handleUpdate(u);
        }
        writeHeartbeat();
      } catch (e) {
        const err = e as { error_code?: number; message?: string; parameters?: { retry_after?: number } };
        const code = err?.error_code;
        const msg = err?.message ?? String(e);
        lastPollError = msg;
        pollAttempts += 1;
        writeHeartbeat();
        if (code === 409) {
          // Another getUpdates poller is running somewhere — a second
          // wategram instance. Never crash on this; keep retrying with
          // backoff and tell Benson once, so the duplicate gets found.
          log(`Telegram polling conflict (409): another getUpdates poller is running. Retrying in ${backoffMs / 1000}s (attempt ${pollAttempts}).`);
          if (!alerted409) {
            alerted409 = true;
            await alertPoller("conflict (409): another Telegram poller is running on this bot — a second wategram instance is polling somewhere. I keep retrying; please stop the duplicate.");
          }
        } else if (code === 401) {
          log(`Telegram polling unauthorized (401): bad bot token. Retrying in ${backoffMs / 1000}s.`);
        } else {
          const wait =
            code === 429 && err?.parameters?.retry_after
              ? err.parameters.retry_after * 1000
              : backoffMs;
          log(`Telegram polling failed (${code ?? "network"}): ${msg}. Retrying in ${wait / 1000}s.`);
          await sleep(wait);
          backoffMs = Math.min(backoffMs * 2, 5 * 60 * 1000);
          continue;
        }
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 5 * 60 * 1000);
      }
    }
  }

  writeHeartbeat();
  void pollLoop();

  async function ensureTopic(_jid: string, name: string): Promise<number> {
    const topic = await bot.api.createForumTopic(groupId, cleanTopicName(name));
    return topic.message_thread_id;
  }

  // One alert per chat (per run) when the bot lacks the Manage Topics right,
  // so the owner sees the fix in the group instead of only in the logs.
  const rightsAlerted = new Set<string>();
  async function alertTopicRights(name: string): Promise<void> {
    if (rightsAlerted.has(name)) return;
    rightsAlerted.add(name);
    try {
      await bot.api.sendMessage(
        groupId,
        `I cannot create a topic for ${name} - I need the Manage Topics admin right. Group settings -> Administrators -> @wategrambot -> turn on Manage Topics. The next message from that chat will come through.`,
      );
    } catch (e) {
      log("Rights alert failed: " + ((e as Error)?.message || String(e)));
    }
  }

  // Each sender returns the sent Telegram message (for id mapping).
  async function sendText(threadId: number, text: string, replyTo?: number | null) {
    return bot.api.sendMessage(groupId, text, { message_thread_id: threadId, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }
  async function sendPhoto(threadId: number, buffer: Buffer, caption: string, replyTo?: number | null) {
    return bot.api.sendPhoto(groupId, new InputFile(buffer), { message_thread_id: threadId, caption: caption || undefined, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }
  async function sendVideo(threadId: number, buffer: Buffer, caption: string, replyTo?: number | null) {
    return bot.api.sendVideo(groupId, new InputFile(buffer), { message_thread_id: threadId, caption: caption || undefined, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }
  async function sendVoice(threadId: number, buffer: Buffer, caption: string, replyTo?: number | null) {
    return bot.api.sendVoice(groupId, new InputFile(buffer), { message_thread_id: threadId, caption: caption || undefined, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }
  async function sendDocument(threadId: number, buffer: Buffer, fileName: string, caption: string, replyTo?: number | null) {
    return bot.api.sendDocument(groupId, new InputFile(buffer, fileName), { message_thread_id: threadId, caption: caption || undefined, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }
  async function sendSticker(threadId: number, buffer: Buffer, replyTo?: number | null) {
    return bot.api.sendSticker(groupId, new InputFile(buffer), { message_thread_id: threadId, reply_parameters: replyTo ? { message_id: replyTo } : undefined });
  }

  return { bot, ensureTopic, alertTopicRights, sendText, sendPhoto, sendVideo, sendVoice, sendDocument, sendSticker, verifyMembership };
}
