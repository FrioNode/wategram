// WhatsApp side of wategram. Reuses Luna's connection pattern
// (useMultiFileAuthState + fetchLatestBaileysVersion + QR + reconnect)
// but nothing Luna-specific: no commands, no Mongo, no status watcher.
// Auth lives in ./auth/ (fresh QR login — Luna's heart/ was empty).
import makeWASocket, {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  jidNormalizedUser,
} from "baileys";
import type { WASocket, WAMessage, WAMessageContent } from "baileys";
import NodeCache from "node-cache";
import pino from "pino";
import qrCode from "qrcode-terminal";
import * as path from "path";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

const AUTH_DIR = path.join(__dirname, "..", "auth");
const retryCache = new NodeCache({ stdTTL: 60 * 5, checkperiod: 60, useClones: false, maxKeys: 10000 });
const msgStore = new Map<string, WAMessage>(); // waId -> full WA message (for retries + quoted replies)
const groupNameCache = new Map<string, string>();

export type WaKind =
  | "text" | "image" | "video" | "audio" | "voice" | "document"
  | "sticker" | "contact" | "location" | "poll" | "reaction" | "unsupported";

export interface WaIncoming {
  jid: string;
  altJid: string | null;
  id: string;
  isGroup: boolean;
  pushName: string;
  senderJid: string;
  senderName: string;
  name: string;
  text: string;
  kind: WaKind;
  unsupportedLabel: string | null;
  quotedWaId: string | null;
  buffer: Buffer | null;
  mimetype: string | null;
  fileName: string | null;
  stub: WAMessage;
}

export interface WaGroupEvent {
  jid: string;
  name: string;
  text: string;
}

export type WaSendKind = "photo" | "video" | "voice" | "audio" | "document" | "sticker" | "gif";

export interface WaSendMedia {
  kind: WaSendKind;
  buffer: Buffer;
  mimetype: string | null;
  fileName: string | null;
  caption?: string;
  quotedStub?: WAMessage | null;
}

function remember(msg: WAMessage): void {
  if (!msg.key.id) return;
  msgStore.set(msg.key.id, msg);
  if (msgStore.size > 1000) {
    const first = msgStore.keys().next().value;
    if (first) msgStore.delete(first);
  }
}

function textOf(m: WAMessageContent | undefined): string {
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

function quotedWaIdOf(m: WAMessageContent | undefined): string | null {
  if (!m) return null;
  const ctx =
    m.extendedTextMessage?.contextInfo ??
    m.imageMessage?.contextInfo ??
    m.videoMessage?.contextInfo ??
    m.audioMessage?.contextInfo ??
    m.documentMessage?.contextInfo ??
    m.stickerMessage?.contextInfo ??
    null;
  return ctx?.stanzaId ?? null;
}

function jidLabel(jid: string | undefined | null, notify?: string | null): string {
  if (notify) return notify;
  const number = jid ? phoneFromJid(jid) : null;
  if (number) return `+${number}`;
  const lid = jid ? lidFromJid(jid) : null;
  if (lid) return `lid:${lid}`;
  return jid ?? "";
}

// System noise: security-code changes, deletions, key distributions,
// message-history notices ("X sent Y message history").
// These carry a protocol/system message but no user content, so drop
// them silently instead of posting an "open WhatsApp" notice for each
// one. A real message can carry a sender key alongside its content, so
// only skip when there is no user content at all.
function isSystemNoise(m: WAMessageContent | undefined): boolean {
  if (!m) return true;
  const hasProtocol = !!(m.protocolMessage || (m as { senderKeyDistributionMessage?: unknown }).senderKeyDistributionMessage || m.messageHistoryNotice);
  if (!hasProtocol) return false;
  return !(m.conversation || m.extendedTextMessage || m.imageMessage || m.videoMessage || m.audioMessage || m.documentMessage || m.stickerMessage || m.contactMessage || m.contactsArrayMessage || m.locationMessage || m.liveLocationMessage || m.pollCreationMessage || m.pollUpdateMessage || m.reactionMessage);
}

// WhatsApp drops replies that quote a full media proto: the server acks
// the send but no client ever shows the message (seen 2026-12-01: a reply
// to an image+caption vanished, replies to text arrive fine). Quote the
// caption as plain text instead — text quotes are proven to arrive, and
// the caption still shows as the quoted context. Text (and other simple
// protos) pass through unchanged.
function quoteForSend(stub: WAMessage | null | undefined): WAMessage | null {
  if (!stub) return null;
  const kind = classify(stub.message ?? undefined);
  if (kind === "text" || kind === "contact" || kind === "location" || kind === "poll") return stub;
  const label = textOf(stub.message ?? undefined) || (kind === "image" ? "[Photo]" : kind === "video" ? "[Video]" : kind === "audio" ? "[Audio]" : kind === "voice" ? "[Voice message]" : kind === "document" ? "[Document]" : kind === "sticker" ? "[Sticker]" : "[Message]");
  return {
    ...stub,
    message: { extendedTextMessage: { text: label } },
  };
}

function classify(m: WAMessageContent | undefined): WaKind {
  if (!m) return "unsupported";
  if (m.conversation || m.extendedTextMessage) return "text";
  if (m.imageMessage) return "image";
  if (m.videoMessage) return "video";
  if (m.audioMessage) return m.audioMessage.ptt ? "voice" : "audio";
  if (m.documentMessage) return "document";
  if (m.stickerMessage) return "sticker";
  if (m.contactMessage || m.contactsArrayMessage) return "contact";
  if (m.locationMessage || m.liveLocationMessage) return "location";
  if (m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3 || m.pollUpdateMessage) return "poll";
  if (m.reactionMessage) return "reaction";
  if (m.protocolMessage) return "unsupported";
  return "unsupported";
}

const UNSUPPORTED_LABEL: Partial<Record<WaKind, string>> = {
  contact: "Contact card",
  location: "Location",
  poll: "Poll",
  reaction: "Reaction",
  unsupported: "Message",
};

// --- Identity: phone number first, then LID. pushName is label-only. ---
function phoneFromJid(j: string | null | undefined): string | null {
  if (!j) return null;
  return j.endsWith("@s.whatsapp.net") ? j.replace("@s.whatsapp.net", "") : null;
}

function lidFromJid(j: string | null | undefined): string | null {
  if (!j) return null;
  return j.endsWith("@lid") ? j.replace("@lid", "") : null;
}

// DM topic label: phone number if available (from the JID itself, or from
// the old-JID form in remoteJidAlt when the main JID is a hidden LID),
// else the LID. pushName appended when present — never the key.
function dmLabel(args: { jid: string; altJid: string | null; pushName: string | null | undefined }): string {
  const number = phoneFromJid(args.jid) || phoneFromJid(args.altJid);
  const lid = lidFromJid(args.jid) || lidFromJid(args.altJid);
  let label = number ? `+${number}` : lid ? `lid:${lid}` : args.jid;
  if (args.pushName && args.pushName !== label) label += ` · ${args.pushName}`;
  return label;
}

function senderLabel(args: { participant: string | null; participantAlt: string | null; pushName: string | null | undefined }): string {
  const number = phoneFromJid(args.participant) || phoneFromJid(args.participantAlt);
  const lid = lidFromJid(args.participant) || lidFromJid(args.participantAlt);
  if (args.pushName) return args.pushName;
  if (number) return `+${number}`;
  if (lid) return `lid:${lid}`;
  return "";
}

// WA ids the bridge itself just sent from Telegram, so their upsert echo
// is not bridged back as a duplicate. Entries live 2 minutes.
const recentlySent = new Map<string, number>();
function markSent(waId: string): void {
  recentlySent.set(waId, Date.now());
  const cutoff = Date.now() - 120_000;
  for (const [id, t] of recentlySent) if (t < cutoff) recentlySent.delete(id);
}
async function sendAndTrack(p: Promise<WAMessage | undefined>): Promise<WAMessage | undefined> {
  const sent = await p;
  if (sent?.key.id) markSent(sent.key.id);
  return sent;
}

// Telegram stickers come in three shapes and WhatsApp only takes webp
// (512x512, static under 100KB, animated under 500KB), so normalize
// before sending. Any failure falls back to the original buffer.
type StickerSource = "webp" | "webm" | "tgs" | "unknown";
function stickerSource(buf: Buffer): StickerSource {
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "webm";
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "tgs";
  if (buf.length > 0 && buf[0] === 0x7b) return "tgs";
  return "unknown";
}
async function ffmpegToWebp(input: string, output: string, quality: number): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-i", input,
    "-vf", "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=15",
    "-c:v", "libwebp_anim", "-loop", "0", "-pix_fmt", "yuva420p",
    "-q:v", String(quality), "-an", "-t", "3", output,
  ], { timeout: 30000 });
}
export async function convertSticker(buf: Buffer, log: (...a: unknown[]) => void): Promise<Buffer> {
  const kind = stickerSource(buf);
  if (kind === "unknown") {
    log("sticker: unrecognized format, passing through unchanged");
    return buf;
  }
  const animated = kind !== "webp" || buf.includes(Buffer.from("ANIM", "ascii"));
  const cap = animated ? 500_000 : 100_000;
  const dir = await mkdtemp(path.join(tmpdir(), "wategram-sticker-"));
  try {
    const input = path.join(dir, kind === "webp" ? "in.webp" : kind === "webm" ? "in.webm" : "in.tgs");
    const output = path.join(dir, "out.webp");
    await writeFile(input, buf);
    let source = input;
    if (kind === "tgs") {
      const gif = path.join(dir, "out.gif");
      await execFileAsync("python3", [path.join(__dirname, "..", "scripts", "tgs-to-gif.py"), input, gif], { timeout: 60000 });
      source = gif;
    }
    for (const quality of [75, 60, 45, 30]) {
      await ffmpegToWebp(source, output, quality);
      const size = (await stat(output)).size;
      if (size <= cap) {
        log(`sticker: converted ${kind} -> webp 512x512 q${quality} (${size} bytes)`);
        return readFile(output);
      }
    }
    log(`sticker: converted ${kind} but still over ${cap} bytes at lowest quality, sending smallest`);
    return readFile(output);
  } catch (e) {
    log(`sticker: conversion failed (${(e as Error)?.message || String(e)}), passing through unchanged`);
    return buf;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type WaSenders = {
  sendText: (jid: string, text: string, quotedStub?: WAMessage | null) => Promise<WAMessage | undefined>;
  sendMedia: (jid: string, media: WaSendMedia) => Promise<WAMessage | undefined>;
};
let liveSenders: WaSenders | null = null;

export async function startWhatsApp(args: {
  log: (...a: unknown[]) => void;
  onMessage: (m: WaIncoming) => void;
  onOpen?: (sock: WASocket) => void;
  onGroupEvent?: (ev: WaGroupEvent) => void;
}): Promise<{ sock: WASocket; sendText: (jid: string, text: string, quotedStub?: WAMessage | null) => Promise<WAMessage | undefined>; sendMedia: (jid: string, media: WaSendMedia) => Promise<WAMessage | undefined> }> {
  const { log, onMessage, onOpen, onGroupEvent } = args;
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  // WhatsApp rejects a stale Web client version with 405. The version from
  // fetchLatestBaileysVersion trails the live one (it only tracks the
  // Baileys repo), so fetch the live version from WhatsApp Web itself
  // first and only fall back to the repo version.
  const waWeb = await fetchLatestWaWebVersion();
  let version = waWeb.version;
  if (waWeb.isLatest) {
    log(`WA Web version v${version.join(".")} (latest)`);
  } else {
    const waWebError = (waWeb as { error?: unknown }).error;
    log(`WA Web version not latest (error: ${String(waWebError ?? "none")}), trying Baileys version...`);
    const baileysVer = await fetchLatestBaileysVersion();
    version = baileysVer.version;
    log(`Baileys version v${version.join(".")} (latest: ${baileysVer.isLatest})`);
  }

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    browser: ["Ubuntu", "Chrome", "120.0.0.0"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" }).child({})),
    },
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => {
      const msg = msgStore.get(key.id ?? "");
      return msg?.message ?? undefined;
    },
    msgRetryCounterCache: retryCache,
    defaultQueryTimeoutMs: 60000,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { qr, connection, lastDisconnect } = update;
    if (qr) {
      log("Scan this QR with WhatsApp (Linked devices):");
      qrCode.generate(qr, { small: true });
    }
    if (connection === "open") {
      log(`WhatsApp connected as ${jidNormalizedUser(sock.user?.id ?? "")}`);
      if (onOpen) onOpen(sock);
    }
    if (connection === "close") {
      const err = lastDisconnect?.error as { output?: { statusCode?: number; payload?: { message?: string } }; message?: string; data?: unknown } | undefined;
      const code = err?.output?.statusCode;
      log(`WhatsApp close detail: ${JSON.stringify({ msg: err?.message, payload: err?.output?.payload, data: err?.data ?? undefined }).slice(0, 600)}`);
      if (code === DisconnectReason.loggedOut) {
        log("Logged out of WhatsApp. Delete auth/ and restart to pair again.");
        process.exit(1);
      }
      log(`WhatsApp closed (code ${code}), reconnecting in 5s...`);
      setTimeout(() => {
        startWhatsApp({ log, onMessage, onOpen, onGroupEvent }).catch((e: unknown) => {
          log("Reconnect failed: " + ((e as Error)?.message || String(e)));
          process.exit(1);
        });
      }, 5000);
    }
  });

  if (onGroupEvent) {
    sock.ev.on("group-participants.update", async (update) => {
      try {
        const jid = jidNormalizedUser(update.id);
        const name = await groupSubject(jid);
        const lines: string[] = [];
        for (const p of update.participants) {
          const who = jidLabel(p.id, p.notify);
          const by = update.author && update.author !== p.id ? jidLabel(update.author) : null;
          if (update.action === "add") lines.push(by ? `👋 ${who} was added by ${by}` : `👋 ${who} joined`);
          else if (update.action === "remove") lines.push(by ? `👋 ${who} was removed by ${by}` : `👋 ${who} left`);
          else if (update.action === "promote") lines.push(`⭐ ${who} is now an admin`);
          else if (update.action === "demote") lines.push(`⭐ ${who} is no longer an admin`);
        }
        if (lines.length) onGroupEvent({ jid, name, text: lines.join("\n") });
      } catch (e) {
        log("group-participants.update error: " + ((e as Error)?.message || String(e)));
      }
    });
    sock.ev.on("groups.update", async (updates) => {
      try {
        for (const u of updates) {
          const jid = jidNormalizedUser(u.id);
          const lines: string[] = [];
          if (u.subject !== undefined) {
            const old = groupNameCache.get(jid);
            if (old !== undefined && u.subject !== old) lines.push(`✏️ Group name changed to "${u.subject}"`);
            groupNameCache.set(jid, u.subject || jid);
          }
          if (u.desc !== undefined) lines.push(u.desc ? `📝 Description changed to: ${u.desc}` : "📝 Description removed");
          if (u.announce !== undefined) lines.push(u.announce ? "🔒 Group closed — only admins can send" : "🔓 Group opened — everyone can send");
          if (lines.length) {
            const name = u.subject ?? (await groupSubject(jid));
            onGroupEvent({ jid, name, text: lines.join("\n") });
          }
        }
      } catch (e) {
        log("groups.update error: " + ((e as Error)?.message || String(e)));
      }
    });
  }

  async function groupSubject(jid: string): Promise<string> {
    const cached = groupNameCache.get(jid);
    if (cached) return cached;
    try {
      const meta = await sock.groupMetadata(jid);
      groupNameCache.set(jid, meta.subject || jid);
      return meta.subject || jid;
    } catch {
      return jid;
    }
  }

  sock.ev.on("messages.upsert", async (update) => {
    if (update.type !== "notify") return;
    for (const msg of update.messages) {
      try {
        if (!msg.message) continue;
        // Own messages are bridged too, so replies to them can be tagged.
        // Only skip echoes of messages the bridge itself just sent from Telegram.
        if (msg.key.fromMe && msg.key.id && recentlySent.has(msg.key.id)) continue;
        const rawJid = msg.key.remoteJid;
        if (!rawJid) continue;
        const jid = jidNormalizedUser(rawJid);
        const altJid = msg.key.remoteJidAlt ? jidNormalizedUser(msg.key.remoteJidAlt) : null;
        if (jid === "status@broadcast") continue;
        // Channels (newsletters) are not bridged: they are mostly media,
        // and WhatsApp sends no usable media key for channel posts, so their
        // media cannot be downloaded at all.
        if (jid.endsWith("@newsletter")) continue;
        remember(msg);
        const m = msg.message;
        const kind = classify(m);
        // Reactions are not bridged: showing one on the Telegram message
        // would carry the bot tag, so the reactor would be unknown anyway.
        if (kind === "reaction") continue;
        if (kind === "unsupported" && isSystemNoise(m)) continue;
        const isGroup = jid.endsWith("@g.us");
        const name = isGroup
          ? await groupSubject(jid)
          : dmLabel({ jid, altJid, pushName: msg.pushName });
        const participant = msg.key.participant ? jidNormalizedUser(msg.key.participant) : null;
        const participantAlt = msg.key.participantAlt ? jidNormalizedUser(msg.key.participantAlt) : null;
        const stub: WAMessage = { key: msg.key, message: m };
        const out: WaIncoming = {
          jid, altJid, id: msg.key.id ?? "", isGroup,
          pushName: msg.pushName ?? "",
          senderJid: participant ?? jid,
          senderName: isGroup
            ? senderLabel({ participant, participantAlt, pushName: msg.pushName })
            : "",
          name, text: textOf(m), kind, quotedWaId: quotedWaIdOf(m),
          unsupportedLabel: UNSUPPORTED_LABEL[kind] ?? null,
          buffer: null, mimetype: null, fileName: null,
          stub,
        };
        if (["image", "video", "audio", "voice", "document", "sticker"].includes(kind)) {
          try {
            // Same pattern Luna uses (bloom/base/utils.js): pass a reupload
            // request so Baileys can ask the sender to re-upload media that
            // has expired on WhatsApp servers (410/404) instead of failing.
            out.buffer = await downloadMediaMessage(msg, "buffer", {}, {
              logger: pino({ level: "silent" }),
              reuploadRequest: sock.updateMediaMessage,
            });
            out.mimetype =
              (m.imageMessage?.mimetype || m.videoMessage?.mimetype ||
              m.audioMessage?.mimetype || m.documentMessage?.mimetype ||
              m.stickerMessage?.mimetype || null) ?? null;
            out.fileName =
              (m.documentMessage?.fileName ||
              (kind === "image" ? "image.jpg" : kind === "video" ? "video.mp4" : kind === "sticker" ? "sticker.webp" : null)) ?? null;
          } catch (e) {
            log(`Media download failed for ${msg.key.id} in ${jid}: ${(e as Error)?.message || String(e)}`);
            out.kind = "unsupported";
            out.unsupportedLabel = "Media (download failed)";
          }
        }
        onMessage(out);
      } catch (e) {
        log("messages.upsert error: " + ((e as Error)?.message || String(e)));
      }
    }
  });

  async function sendText(jid: string, text: string, quotedStub?: WAMessage | null): Promise<WAMessage | undefined> {
    const quoted = quoteForSend(quotedStub);
    if (quotedStub && quoted !== quotedStub) log(`TG->WA quote sanitized (was ${classify(quotedStub.message ?? undefined)} -> text)`);
    const opts = quoted ? { quoted } : {};
    return sendAndTrack(sock.sendMessage(jid, { text }, opts));
  }

  async function sendMedia(jid: string, media: WaSendMedia): Promise<WAMessage | undefined> {
    const quoted = quoteForSend(media.quotedStub);
    if (media.quotedStub && quoted !== media.quotedStub) log(`TG->WA quote sanitized (was ${classify(media.quotedStub.message ?? undefined)} -> text)`);
    const opts = quoted ? { quoted } : {};
    if (media.kind === "photo") return sendAndTrack(sock.sendMessage(jid, { image: media.buffer, caption: media.caption || undefined, mimetype: media.mimetype ?? undefined }, opts));
    if (media.kind === "video") return sendAndTrack(sock.sendMessage(jid, { video: media.buffer, caption: media.caption || undefined, mimetype: media.mimetype ?? undefined }, opts));
    if (media.kind === "voice") return sendAndTrack(sock.sendMessage(jid, { audio: media.buffer, mimetype: media.mimetype || "audio/ogg; codecs=opus", ptt: true }, opts));
    if (media.kind === "audio") return sendAndTrack(sock.sendMessage(jid, { audio: media.buffer, mimetype: media.mimetype || "audio/mpeg" }, opts));
    if (media.kind === "sticker") {
      const normalized = await convertSticker(media.buffer, log);
      return sendAndTrack(sock.sendMessage(jid, { sticker: normalized }, opts));
    }
    if (media.kind === "gif") return sendAndTrack(sock.sendMessage(jid, { video: media.buffer, gifPlayback: true, caption: media.caption || undefined, mimetype: media.mimetype ?? "video/mp4" }, opts));
    return sendAndTrack(sock.sendMessage(jid, { document: media.buffer, mimetype: media.mimetype || "application/octet-stream", fileName: media.fileName || "file", caption: media.caption || undefined }, opts));
  }

  liveSenders = { sendText, sendMedia };
  // Delegate to the live socket: after a reconnect the caller must send on
  // the new socket, not the closed one it was first handed.
  return {
    sock,
    sendText: (jid, text, quotedStub) => {
      if (!liveSenders) throw new Error("WhatsApp not connected");
      return liveSenders.sendText(jid, text, quotedStub);
    },
    sendMedia: (jid, media) => {
      if (!liveSenders) throw new Error("WhatsApp not connected");
      return liveSenders.sendMedia(jid, media);
    },
  };
}
