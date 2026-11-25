#!/usr/bin/env python3
"""Build and optionally send a weekly recap of the FDE intelligence cards.

Reads the orchestrator database, selects tickets created in the last N days, and
formats a compact digest for the Feishu test group. Dry-run by default; pass
--send to deliver through the bot CLI.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

DEFAULT_DB = Path.home() / ".dsh/state/superagent-e2e/orchestrator.sqlite"
DEFAULT_CHAT = "oc_9d5195712a27b205b37e03dd19b1f488"
DEFAULT_BOT = Path.home() / ".local/bin/lark-bot-e2e"


def collect(db: Path, days: int) -> list[dict]:
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).isoformat().replace("+00:00", "Z")
    connection = sqlite3.connect(db)
    try:
        rows = connection.execute("select id, value from ticket order by rowid desc").fetchall()
        replies = connection.execute("select value from outbox").fetchall()
    finally:
        connection.close()
    by_ticket: dict[str, str] = {}
    for (value,) in replies:
        entry = json.loads(value)
        if entry.get("kind") != "reply" or not entry.get("ticketId"):
            continue
        by_ticket.setdefault(entry["ticketId"], entry.get("text") or "")
    cards = []
    for ticket_id, value in rows:
        ticket = json.loads(value)
        if (ticket.get("createdAt") or "") < since:
            continue
        ended = ticket.get("ended") or {}
        if ended.get("outcome") != "completed":
            continue
        mandate = ticket.get("mandate") or {}
        scope = mandate.get("scope") if isinstance(mandate.get("scope"), str) else ""
        if "情报卡" not in f"{scope} {ticket.get('title') or ''}":
            continue
        # The reply carries the delivered document link and the source headline; the
        # ticket summary is absent for tickets that deliver a document instead of prose.
        text = by_ticket.get(ticket_id) or (ticket.get("summary") or "")
        link = re.search(r"https://[^\s）)]+", text)
        quoted = re.search(r"《([^》]+)》", text)
        headline = (quoted.group(1) if quoted else text.split("。")[0])[:140]
        cards.append({
            "id": ticket_id,
            "title": headline or "FDE 情报卡",
            "createdAt": ticket.get("createdAt"),
            "link": link.group(0) if link else "",
            "headline": headline,
        })
    cards.sort(key=lambda card: card["createdAt"] or "")
    return cards


def render(cards: list[dict], days: int) -> str:
    start = (dt.date.today() - dt.timedelta(days=days)).isoformat()
    end = dt.date.today().isoformat()
    if not cards:
        return f"**FDE 情报周报（{start} ~ {end}）**\n\n本周没有新增情报卡。"
    lines = [f"**FDE 情报周报（{start} ~ {end}）**", "", f"本周共产出 {len(cards)} 张情报卡：", ""]
    for index, card in enumerate(cards, 1):
        date = (card["createdAt"] or "")[:10]
        lines.append(f"{index}. {date}｜{card['title']}")
        if card["link"]:
            lines.append(f"    {card['link']}")
        if card["headline"] and card["headline"] != card["title"]:
            lines.append(f"    {card['headline']}")
        lines.append("")
    lines.append("复盘建议：优先回看标为「未验证」的证据，以及「改变决定的条件」是否已经触发。")
    return "\n".join(lines)


def send(text: str, chat: str, bot: Path) -> dict:
    command = [str(bot), "im", "+messages-send", "--chat-id", chat, "--as", "bot", "--markdown", text]
    result = subprocess.run(command, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        raise SystemExit(f"send failed: {result.stderr[-300:] or result.stdout[-300:]}")
    return {"ok": True, "stdout": result.stdout[-300:]}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--chat-id", default=DEFAULT_CHAT)
    parser.add_argument("--bot", type=Path, default=DEFAULT_BOT)
    parser.add_argument("--send", action="store_true")
    args = parser.parse_args()
    cards = collect(args.db, args.days)
    text = render(cards, args.days)
    print(text)
    if args.send:
        print(json.dumps(send(text, args.chat_id, args.bot), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
