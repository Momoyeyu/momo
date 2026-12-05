"""Sequence one model-issued QQ tool batch on the legacy executor."""
import json

from .qq_context import EXTERNAL


def _args(call):
    raw = call.get("function", {}).get("arguments")
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _reply(call, values):
    return {"role": "tool", "tool_call_id": call.get("id", ""),
            "content": json.dumps({**values, "ok": False, "tool": "qq_send", "handlingNotice": EXTERNAL}, ensure_ascii=False)}


class QQBatch:
    def __init__(self, calls):
        self.previews = set()
        self.unconfirmed_peers = set()
        for call in calls:
            if call.get("function", {}).get("name") == "qq_read":
                args = _args(call)
                if args.get("operation") == "sticker_preview" and isinstance(args.get("stickerId"), str):
                    self.previews.add(args["stickerId"])

    def blocked(self, call):
        if call.get("function", {}).get("name") != "qq_send":
            return None
        args = _args(call)
        peer = args.get("peerId")
        if isinstance(peer, str) and peer in self.unconfirmed_peers:
            return _reply(call, {"code": "QQ_SEND_NOT_DISPATCHED",
                                 "error": "An earlier send to this conversation was not confirmed. Check its receipt before deciding what to do next."})
        parts = args.get("parts")
        if isinstance(parts, list) and any(isinstance(part, dict) and part.get("type") == "sticker"
                and isinstance(part.get("stickerId"), str) and part["stickerId"] in self.previews for part in parts):
            return _reply(call, {"code": "QQ_PREVIEW_PENDING",
                                 "error": "Not sent. Inspect this batch's preview in the next model step before choosing the sticker."})
        return None

    def observe(self, call, reply):
        if call.get("function", {}).get("name") != "qq_send":
            return reply
        try:
            values = json.loads(reply["content"])
        except (KeyError, ValueError, TypeError):
            values = {}
        if not isinstance(values, dict):
            values = {}
        receipt = values.get("receipt")
        if (isinstance(receipt, dict) and receipt.get("status") in ("completed", "delivered")
                and receipt.get("deliveryStatus") == "provider_accepted"
                and isinstance(receipt.get("externalMessageId"), str) and receipt["externalMessageId"]):
            return reply
        peer = _args(call).get("peerId")
        if isinstance(peer, str):
            self.unconfirmed_peers.add(peer)
        if values.get("ok") is not False:
            values.update(code="QQ_SEND_UNCONFIRMED",
                          error="QQ did not confirm this send. Check its receipt; do not automatically retry it.")
        return _reply(call, values)
