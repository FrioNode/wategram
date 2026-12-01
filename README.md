# wategram

WhatsApp-to-Telegram bridge. Live in Telegram, keep your WhatsApp number.

- One private Telegram supergroup, **Topics on**. Each WhatsApp chat/group = one topic.
- Type in a topic to reply. Reply to a bridged message to quote it on WhatsApp.
- Text, images, video, voice notes, audio, documents, stickers bridge both ways.
- Calls, Status, disappearing messages, polls, contacts, locations are NOT
  bridged — the bridge says "open WhatsApp to view it" (same as WhatsApp Web).

## Setup

1. Talk to @BotFather, create a bot, copy the token.
2. Create a private Telegram supergroup, turn on Topics (Group settings >
   Topics), add the bot as admin & give it manage topics permissions too.
3. Get the group id (e.g. from @getmyid_bot, looks like `-100...`).
4. `cp .env.example .env` and set `TELEGRAM_BOT_TOKEN` + `TELEGRAM_GROUP_ID`.
   Optional `TG_OWNER_ID` = your Telegram user id.
5. `pnpm install && pnpm start` — scan the QR with WhatsApp > Linked devices.
6. Topics appear as WhatsApp messages arrive.

## Run

`pnpm start` (or pm2: `pm2 start index.js --name wategram`).

State: `auth/` = WhatsApp session (never commit), `data/wategram.db` =
chat <-> topic + message-id mappings for replies/quotes.

## Notes

- Baileys `7.0.0-rc14` (latest; Luna is on `rc9` and stays untouched).
- Connection pattern reused from Luna (`useMultiFileAuthState`,
  `fetchLatestBaileysVersion`, QR, reconnect) — no Luna code or session.
- If WhatsApp logs out, delete `auth/` and restart to pair again.

## Identity & topics

- Topics are keyed by canonical WhatsApp JID, never by topic name — rename
  a topic freely, routing is unaffected. Delete a topic and it recreates
  on the next message from that chat.
- One person can arrive as phone JID or LID; both forms alias to one
  topic (`data/wategram.db` `aliases`).
- DM topic name: phone number first (`+number · pushName`), else `lid:…`.
  Group topic name: the group subject.

## Safety

- Only Owner (TG id in `TG_OWNER_ID`) + the bot belong in the group.
  Any other join is banned immediately; membership is re-checked on boot
  and every 3 hours (count must be exactly 2, owner + bot present).
  Bot API cannot list members, so the checks are count-based.

## Stack

TypeScript, single project. WhatsApp via Baileys (`7.0.0-rc14`),
Telegram via grammY (`1.48`). Run with `tsx src/index.ts`
(`pnpm start`), typecheck with `tsc --noEmit` (`pnpm check`),
compile with `tsc` (`pnpm build` → `dist/`).
