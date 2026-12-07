"""Host-local clock shared by chat activation and the common_time tool.

The Web backend runs on the player's computer. UTC is supplementary, never a
value the model must convert to discover the player's current wall-clock time.
"""
from __future__ import annotations
from datetime import datetime, timezone


def now_info() -> dict[str, str]:
    now = datetime.now().astimezone()
    offset = now.strftime('%z')
    zone = f'UTC{offset[:3]}:{offset[3:]}'
    hour = now.hour
    period = ('late night' if hour < 5 else 'morning' if hour < 12 else
              'afternoon' if hour < 18 else 'evening' if hour < 22 else 'night')
    return {
        'local': now.isoformat(timespec='seconds'),
        'local_24h': now.strftime('%Y-%m-%d %H:%M:%S'),
        'time_of_day': period,
        'tz': zone,
        'utc': now.astimezone(timezone.utc).isoformat(timespec='seconds'),
    }


def chat_opened_clock() -> str:
    info = now_info()
    return (f"Chat opened at {info['local_24h']} ({info['tz']}, player-computer local time). "
            "This is background context. Mention the time only if relevant. "
            "Call common_time when the current date or time matters.")
