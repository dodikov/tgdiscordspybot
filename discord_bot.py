import asyncio
import html
import json
import os
import re
import time
import aiohttp
import discord

TRACKING_FILENAME = "tracking_config.json"
TRACKING_FILE = os.path.join(os.getcwd(), TRACKING_FILENAME)

tracking_config = {
    "users": [],
    "servers": [],
    "channels": [],
    "statusUsers": []
}

# Очистка токена от случайных кавычек и пробелов
DISCORD_TOKEN = os.getenv("DISCORD_USER_TOKEN", "").strip().strip('"').strip("'")
DISCORD_PROXY = os.getenv("DISCORD_PROXY", "").strip() or None
TELEGRAM_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()
GIST_ID = os.getenv("GIST_ID", "").strip()
GITHUB_TOKEN = os.getenv("GITHUB_TOKEN", "").strip()


# --- Telegram access control ---
# Жёсткий фильтр по ID: команды обрабатываются только из разрешённого чата.
# Аналог ALLOWED_USER_ID / isAllowed в steam.js и фильтра chat.id в telegram.js.
def _parse_allowed_chat_id(value: str) -> int | None:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed or None  # 0 и не-числа недопустимы, как !ALLOWED_USER_ID в steam.js


ALLOWED_CHAT_ID = _parse_allowed_chat_id(TELEGRAM_CHAT_ID)


def is_allowed(chat_id) -> bool:
    try:
        return ALLOWED_CHAT_ID is not None and int(chat_id) == ALLOWED_CHAT_ID
    except (TypeError, ValueError):
        return False


http_session: aiohttp.ClientSession | None = None
is_discord_alert_sent = False
known_presences: dict[str, str] = {}
bot_start_time = time.time()


def esc(text: str) -> str:
    return html.escape(str(text or ""), quote=False)


def format_uptime(seconds: float) -> str:
    total = int(seconds)
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, secs = divmod(rem, 60)
    parts = []
    if days > 0:
        parts.append(f"{days}д")
    if hours > 0:
        parts.append(f"{hours}ч")
    if minutes > 0:
        parts.append(f"{minutes}м")
    parts.append(f"{secs}с")
    return " ".join(parts)


# --- 1. GitHub Gist Load & Save ---
async def load_tracking_config():
    global tracking_config
    if GIST_ID and GITHUB_TOKEN and http_session:
        try:
            headers = {
                "Authorization": f"Bearer {GITHUB_TOKEN}",
                "Accept": "application/vnd.github+json",
                "User-Agent": "Discord-Telegram-Tracker-Bot"
            }
            async with http_session.get(f"https://api.github.com/gists/{GIST_ID}", headers=headers) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"GitHub API responded with status {resp.status}")
                gist_data = await resp.json()
                file_obj = (gist_data.get("files") or {}).get(TRACKING_FILENAME)
                if file_obj and file_obj.get("content"):
                    data = json.loads(file_obj["content"])
                    tracking_config["users"] = data.get("users", [])
                    tracking_config["servers"] = data.get("servers", [])
                    tracking_config["channels"] = data.get("channels", [])
                    tracking_config["statusUsers"] = data.get("statusUsers", [])
                    print("✅ [Discord] Successfully loaded tracking_config.json from GitHub Gist!")
                    return
                else:
                    print("⚠️ [Discord] tracking_config.json not found in Gist yet. Initializing...")
                    from_env = os.getenv("TARGET_DISCORD_USER_ID", "")
                    if from_env:
                        tracking_config["users"] = [x.strip() for x in from_env.split(",") if x.strip()]
                    await save_tracking_config()
                    return
        except Exception as e:
            print(f"❌ [Discord] Failed to load config from GitHub Gist, falling back to local file: {e}")

    if os.path.exists(TRACKING_FILE):
        try:
            with open(TRACKING_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            tracking_config["users"] = data.get("users", [])
            tracking_config["servers"] = data.get("servers", [])
            tracking_config["channels"] = data.get("channels", [])
            tracking_config["statusUsers"] = data.get("statusUsers", [])
        except Exception as e:
            print(f"Failed to parse local tracking_config.json: {e}")
    else:
        from_env = os.getenv("TARGET_DISCORD_USER_ID", "")
        if from_env:
            tracking_config["users"] = [x.strip() for x in from_env.split(",") if x.strip()]
            await save_tracking_config()


async def save_tracking_config():
    json_content = json.dumps(tracking_config, indent=2)
    if GIST_ID and GITHUB_TOKEN and http_session:
        try:
            headers = {
                "Authorization": f"Bearer {GITHUB_TOKEN}",
                "Accept": "application/vnd.github+json",
                "Content-Type": "application/json",
                "User-Agent": "Discord-Telegram-Tracker-Bot"
            }
            payload = {"files": {TRACKING_FILENAME: {"content": json_content}}}
            async with http_session.patch(
                f"https://api.github.com/gists/{GIST_ID}", headers=headers, json=payload
            ) as resp:
                if resp.status != 200:
                    raise RuntimeError(f"GitHub API responded with status {resp.status}")
                print("💾 [Discord] Saved tracking_config.json to GitHub Gist!")
        except Exception as e:
            print(f"❌ [Discord] Failed to save tracking_config.json to GitHub Gist: {e}")

    try:
        with open(TRACKING_FILE, "w", encoding="utf-8") as f:
            f.write(json_content)
    except Exception as e:
        print(f"Failed to save local tracking_config.json: {e}")


# --- 2. Telegram Helper ---
async def send_telegram(chat_id: str | int, text: str):
    if not http_session or not TELEGRAM_TOKEN:
        return
    url = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}/sendMessage"
    payload = {"chat_id": str(chat_id), "text": text, "parse_mode": "HTML"}
    try:
        async with http_session.post(url, json=payload) as resp:
            if resp.status != 200:
                err_text = await resp.text()
                print(f"Telegram sendMessage failed ({resp.status}): {err_text}")
    except Exception as e:
        print(f"Failed to send message to Telegram: {e}")


async def notify_discord_error(reason: str):
    global is_discord_alert_sent
    if is_discord_alert_sent:
        return
    is_discord_alert_sent = True
    text = (
        f"🚨 <b>Внимание: Discord перестал отвечать!</b>\n\n"
        f"<b>Причина:</b> <code>{esc(reason)}</code>\n\n"
        f"⚠️ Скорее всего, ваш <code>DISCORD_USER_TOKEN</code> истек, изменился пароль или сессия была сброшена. "
        f"Пожалуйста, обновите токен."
    )
    await send_telegram(TELEGRAM_CHAT_ID, text)


# --- 3. Discord Client Setup ---
client_kwargs = {"proxy": DISCORD_PROXY} if DISCORD_PROXY else {}
client = discord.Client(**client_kwargs)


def get_all_tracked_users() -> list[str]:
    return list(dict.fromkeys(tracking_config["users"] + tracking_config.get("statusUsers", [])))


def get_user_status(user_id_str: str) -> str:
    uid = int(user_id_str)
    for guild in client.guilds:
        member = guild.get_member(uid)
        if member and member.status and str(member.status) != "offline":
            return str(member.status)
    for rel in getattr(client, "relationships", []):
        if rel.user and rel.user.id == uid and rel.status and str(rel.status) != "offline":
            return str(rel.status)
    return "offline"


def check_presences_manually():
    for user_id in get_all_tracked_users():
        current_status = get_user_status(user_id)
        old_status = known_presences.get(user_id, "offline")
        if old_status != current_status:
            known_presences[user_id] = current_status
            if user_id in tracking_config.get("statusUsers", []):
                emoji_map = {"online": "🟢", "idle": "🌙", "dnd": "🔴"}
                status_emoji = emoji_map.get(current_status, "⚪")
                user_obj = client.get_user(int(user_id))
                username = user_obj.name if user_obj else "Target User"
                if (old_status == "offline") != (current_status == "offline"):
                    presence = "offline" if current_status == "offline" else "online"
                    print(f"[Discord Status] {username if user_obj else user_id} — {presence}", flush=True)
                msg = (
                    f"{status_emoji} <b>{esc(username)}</b>'s status changed: \n"
                    f"From: <code>{esc(old_status)}</code> \n"
                    f"To: <code>{esc(current_status)}</code>"
                )
                asyncio.create_task(send_telegram(TELEGRAM_CHAT_ID, msg))


async def subscribe_and_query_users():
    all_users = get_all_tracked_users()
    if not client.is_ready() or not all_users:
        return

    user_ints = [int(u) for u in all_users if u.isdigit()]
    user_objs = [discord.Object(id=uid) for uid in user_ints]

    guilds_to_scan = (
        [client.get_guild(int(gid)) for gid in tracking_config["servers"] if gid.isdigit()]
        if tracking_config["servers"]
        else list(client.guilds)
    )

    for guild in guilds_to_scan:
        if not guild:
            continue
        try:
            await guild.subscribe_to(members=user_objs)
        except Exception:
            pass
        try:
            await guild.query_members(user_ids=user_ints, presences=True)
        except Exception:
            pass


@client.event
async def on_ready():
    global is_discord_alert_sent
    is_discord_alert_sent = False
    print(f"✅ Discord bot logged in as {client.user} ({client.user.id})")
    await subscribe_and_query_users()
    check_presences_manually()


@client.event
async def on_presence_update(before, after):
    target_user = getattr(after, "user", after)
    user_id = str(target_user.id)
    if user_id in get_all_tracked_users():
        check_presences_manually()


@client.event
async def on_voice_state_update(member: discord.Member, before: discord.VoiceState, after: discord.VoiceState):
    user_id = str(member.id)
    if user_id not in tracking_config["users"]:
        return

    if tracking_config["servers"] and str(member.guild.id) not in tracking_config["servers"]:
        return

    old_ch_id = str(before.channel.id) if before.channel else None
    new_ch_id = str(after.channel.id) if after.channel else None

    is_old_tracked = bool(old_ch_id) and (
        not tracking_config["channels"] or old_ch_id in tracking_config["channels"]
    )
    is_new_tracked = bool(new_ch_id) and (
        not tracking_config["channels"] or new_ch_id in tracking_config["channels"]
    )

    if not is_old_tracked and not is_new_tracked:
        return

    safe_user = esc(member.name or "Target User")
    safe_guild = esc(member.guild.name)

    if not is_old_tracked and is_new_tracked:
        safe_ch = esc(after.channel.name if after.channel else "Unknown Channel")
        await send_telegram(
            TELEGRAM_CHAT_ID,
            f"🎤 <b>{safe_user}</b> joined voice channel <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
        )
    elif is_old_tracked and not is_new_tracked:
        safe_old_ch = esc(before.channel.name if before.channel else "Unknown Channel")
        await send_telegram(
            TELEGRAM_CHAT_ID,
            f"👋 <b>{safe_user}</b> left voice channel <code>{safe_old_ch}</code> in server <code>{safe_guild}</code>"
        )
    elif is_old_tracked and is_new_tracked and old_ch_id != new_ch_id:
        safe_old_ch = esc(before.channel.name if before.channel else "Unknown Channel")
        safe_new_ch = esc(after.channel.name if after.channel else "Unknown Channel")
        await send_telegram(
            TELEGRAM_CHAT_ID,
            f"🔄 <b>{safe_user}</b> moved from <code>{safe_old_ch}</code> to <code>{safe_new_ch}</code> in server <code>{safe_guild}</code>"
        )
    elif is_old_tracked and is_new_tracked and old_ch_id == new_ch_id:
        safe_ch = esc(after.channel.name if after.channel else "Unknown Channel")

        # 1. Self-Deafen
        if bool(before.self_deaf) != bool(after.self_deaf):
            if after.self_deaf:
                await send_telegram(
                    TELEGRAM_CHAT_ID,
                    f"🔇 <b>{safe_user}</b> turned off sound (deafened) in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
                )
            else:
                mute_note = " (mic still muted)" if after.self_mute else ""
                await send_telegram(
                    TELEGRAM_CHAT_ID,
                    f"🔊 <b>{safe_user}</b> turned on sound (undeafened){mute_note} in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
                )
        # 2. Self-Mute
        elif bool(before.self_mute) != bool(after.self_mute):
            if after.self_mute:
                await send_telegram(
                    TELEGRAM_CHAT_ID,
                    f"🎙️❌ <b>{safe_user}</b> muted their mic in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
                )
            else:
                await send_telegram(
                    TELEGRAM_CHAT_ID,
                    f"🎙️✅ <b>{safe_user}</b> unmuted their mic in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
                )

        # 3. Server-side Deafen
        if bool(before.deaf) != bool(after.deaf):
            action = "server-deafened" if after.deaf else "server-undeafened"
            emoji = "🔇🛡️" if after.deaf else "🔊🛡️"
            await send_telegram(
                TELEGRAM_CHAT_ID,
                f"{emoji} <b>{safe_user}</b> was <b>{action}</b> in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
            )

        # 4. Server-side Mute
        if bool(before.mute) != bool(after.mute):
            action = "server-muted" if after.mute else "server-unmuted"
            emoji = "🎙️🛡️" if after.mute else "🗣️🛡️"
            await send_telegram(
                TELEGRAM_CHAT_ID,
                f"{emoji} <b>{safe_user}</b> was <b>{action}</b> in <code>{safe_ch}</code> in server <code>{safe_guild}</code>"
            )


# --- 4. Background Loops (Presence Poll + Connection Watchdog) ---
async def background_monitor_loop():
    disconnected_since = None
    tick = 0
    while True:
        await asyncio.sleep(15)
        tick += 1

        if client.is_ready():
            disconnected_since = None
            # Раз в 30 секунд обновляем presences
            if tick % 2 == 0:
                await subscribe_and_query_users()
                check_presences_manually()
        else:
            if disconnected_since is None:
                disconnected_since = time.time()
            elif time.time() - disconnected_since > 90:
                await notify_discord_error(
                    "Соединение с Discord разорвано и не восстанавливается более 90 секунд"
                )


# --- 5. Telegram Command Polling ---
async def handle_telegram_command(chat_id: int, text: str):
    if not is_allowed(chat_id):
        print(f"Unauthorized access attempt from Chat ID: {chat_id}")
        return
    parts = text.strip().split()
    if not parts:
        return
    command = parts[0].split("@")[0]
    new_id = parts[1] if len(parts) > 1 else ""

    if command in ("/start", "/id"):
        await send_telegram(
            chat_id,
            f"Your Telegram Chat ID is: {chat_id}\n"
            f"Copy this into the TELEGRAM_CHAT_ID environment variable.\n\n"
            f"Commands:\n/alive - Check Discord token status\n/list - View tracked users & servers"
        )
        return

    manage_cmds = {
        "/add": ("users", "user", True),
        "/remove": ("users", "user", False),
        "/addserver": ("servers", "server", True),
        "/removeserver": ("servers", "server", False),
        "/addchannel": ("channels", "channel", True),
        "/removechannel": ("channels", "channel", False),
        "/status": ("statusUsers", "status tracking user", True),
        "/removestatus": ("statusUsers", "status tracking user", False),
    }

    if command in manage_cmds:
        if not new_id or not re.match(r"^\d+$", new_id):
            await send_telegram(
                chat_id,
                f"Please provide a valid Discord ID.\nUsage: <code>{esc(command)} 1234567890</code>"
            )
            return

        key, label, is_add = manage_cmds[command]
        target_list = tracking_config.setdefault(key, [])

        if is_add:
            if new_id in target_list:
                await send_telegram(chat_id, f"ID <code>{new_id}</code> is already in the {label} list.")
                return
            target_list.append(new_id)
        else:
            if new_id not in target_list:
                await send_telegram(chat_id, f"ID <code>{new_id}</code> is not in the {label} list.")
                return
            target_list.remove(new_id)

        await save_tracking_config()
        if key in ("users", "statusUsers") and is_add:
            await subscribe_and_query_users()

        await send_telegram(
            chat_id,
            f"✅ {'Added' if is_add else 'Removed'} {label} <code>{new_id}</code> "
            f"{'to' if is_add else 'from'} tracking list."
        )
        return

    if command == "/list":
        if not client.is_ready():
            await send_telegram(chat_id, "Discord bot is not ready yet.")
            return

        await send_telegram(chat_id, "🔄 <i>Fetching current status, please wait...</i>")
        await subscribe_and_query_users()

        all_users = get_all_tracked_users()
        response = "📋 <b>Tracked Users:</b>\n"
        if not all_users:
            response += "<i>None</i>\n"

        emoji_map = {"online": "🟢", "idle": "🌙", "dnd": "🔴"}
        for uid in all_users:
            tags = []
            if uid in tracking_config["users"]:
                tags.append("Voice")
            if uid in tracking_config.get("statusUsers", []):
                tags.append("Status")
            tags_str = f" [{', '.join(tags)}]" if tags else ""

            status = get_user_status(uid)
            status_emoji = emoji_map.get(status, "⚪")

            user_obj = client.get_user(int(uid))
            if not user_obj:
                try:
                    user_obj = await client.fetch_user(int(uid))
                except Exception:
                    user_obj = None

            uname = esc(user_obj.name) if user_obj else "Unknown User"
            response += f"• {status_emoji} <b>{uname}</b> (<code>{uid}</code>){tags_str}\n"

        response += "\n🏢 <b>Tracked Servers (Guilds):</b>\n"
        if not tracking_config["servers"]:
            response += "<i>All (No filter)</i>\n"
        for gid in tracking_config["servers"]:
            guild = client.get_guild(int(gid))
            if not guild:
                try:
                    guild = await client.fetch_guild(int(gid))
                except Exception:
                    guild = None
            gname = esc(guild.name) if guild else "Unknown Server"
            response += f"• <b>{gname}</b> (<code>{gid}</code>)\n"

        response += "\n🎤 <b>Tracked Channels:</b>\n"
        if not tracking_config["channels"]:
            response += "<i>All (No filter)</i>\n"
        for cid in tracking_config["channels"]:
            ch = client.get_channel(int(cid))
            if not ch:
                try:
                    ch = await client.fetch_channel(int(cid))
                except Exception:
                    ch = None
            cname = esc(getattr(ch, "name", "Unknown")) if ch else "Unknown Channel"
            response += f"• <b>{cname}</b> (<code>{cid}</code>)\n"

        await send_telegram(chat_id, response)
        return

    if command == "/alive":
        is_ready = client.is_ready()
        if not is_ready or client.is_closed():
            await send_telegram(
                chat_id,
                f"⚠️ <b>Discord клиент не готов!</b>\n\n"
                f"• <b>Сессия готова:</b> <code>{'Да' if is_ready else 'Нет'}</code>\n"
                f"• <b>Соединение закрыто:</b> <code>{'Да' if client.is_closed() else 'Нет'}</code>\n\n"
                f"Возможно, идет переподключение или токен истек."
            )
            return

        user = client.user
        ws_ping = round((client.latency or 0) * 1000)
        uptime_str = format_uptime(time.time() - bot_start_time)
        guilds_count = len(client.guilds)

        reply = (
            f"✅ <b>Discord сессия активна и работает!</b>\n\n"
            f"👤 <b>Аккаунт:</b> <code>{esc(str(user))}</code> (<code>{user.id}</code>)\n"
            f"🟢 <b>Состояние:</b> В сети (Gateway активен)\n"
            f"📡 <b>WebSocket Ping:</b> <code>{ws_ping} ms</code>\n"
            f"⏱ <b>Время работы:</b> <code>{uptime_str}</code>\n"
            f"🏢 <b>Серверов доступно:</b> <code>{guilds_count}</code>"
        )
        await send_telegram(chat_id, reply)


async def telegram_polling_loop():
    offset = 0
    url = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}/getUpdates"
    print("Discord Telegram bot active.")

    while True:
        try:
            params = {"timeout": 30, "offset": offset}
            async with http_session.get(url, params=params, timeout=aiohttp.ClientTimeout(total=40)) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    for update in data.get("result", []):
                        offset = update["update_id"] + 1
                        msg = update.get("message")
                        if msg and msg.get("chat") and msg.get("text"):
                            chat_id = msg["chat"]["id"]
                            # Жёсткий фильтр: всё, что не из разрешённого чата, игнорируется
                            # до вызова обработчика (как msg.chat.id !== this.chat в telegram.js).
                            if not is_allowed(chat_id):
                                print(f"[Telegram] Unauthorized access attempt from Chat ID: {chat_id}")
                                continue
                            await handle_telegram_command(chat_id, msg["text"])
                else:
                    await asyncio.sleep(3)
        except asyncio.CancelledError:
            break
        except Exception as e:
            print(f"Discord Telegram polling error: {e}")
            await asyncio.sleep(3)


# --- 6. Entrypoint ---
async def main():
    global http_session
    if not DISCORD_TOKEN or not TELEGRAM_TOKEN or not TELEGRAM_CHAT_ID:
        print("Missing Discord bot configuration! Set DISCORD_USER_TOKEN, TELEGRAM_BOT_TOKEN, and TELEGRAM_CHAT_ID.")
        return
    if ALLOWED_CHAT_ID is None:
        # Как в steam.js: без валидного числового ID запуск останавливается.
        print("❌ Error: A valid TELEGRAM_CHAT_ID environment variable is required (numeric chat ID, like ALLOWED_USER_ID).")
        return

    http_session = aiohttp.ClientSession()
    await load_tracking_config()

    tg_task = asyncio.create_task(telegram_polling_loop())
    bg_task = asyncio.create_task(background_monitor_loop())

    try:
        await client.start(DISCORD_TOKEN)
    except discord.LoginFailure as e:
        print(f"Failed to login to Discord (4004 / Invalid Token): {e}")
        await notify_discord_error("Discord отклонил токен (код 4004: Authentication Failed)")
        # Держим Telegram-бота живым, чтобы работали /alive и уведомления до обновления токена
        await tg_task
    except Exception as e:
        print(f"Discord client encountered a fatal error: {e}")
        await notify_discord_error(f"Ошибка авторизации/соединения: {e}")
        await tg_task
    finally:
        tg_task.cancel()
        bg_task.cancel()
        await http_session.close()


if __name__ == "__main__":
    asyncio.run(main())
