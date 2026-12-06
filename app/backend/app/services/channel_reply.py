"""Deliver a settled channel turn through the owner's authorized command port."""

from ..core.plugin_host import HostError
from . import checkpoint, delivery_ledger
from .qq_reply import group_reply


def deliver_qq(row, events, generation, *, command, show_draft):
    run_id = row["run_id"]
    sentences = [e for e in events if e["t"] == "sentence" and e.get("text")]
    starts = {i for i, sentence in enumerate(sentences) if i and sentence.get("startsSegment")}
    if any(e["t"] == "reply_boundary_fallback" for e in events):
        starts.clear()
    try:
        segments = group_reply([sentence["text"] for sentence in sentences], segment_starts=starts)
    except ValueError:
        return "failed"
    for index, segment in enumerate(segments):
        show_draft(run_id, index, segment.text, "sending")
        segment_id = f"out:{run_id}:{index}"
        params = {
            "text": segment.text, "accountId": row["account_id"], "selfId": row["self_id"],
            "pluginId": "momo-qq", "peerId": row["peer_id"],
            "policyRevision": int(row["policy_revision"] or 0), "audience": row["audience"],
            "_segment": {"id": segment_id, "index": index, "start": segment.start,
                         "end": segment.end, "text": segment.text, "generation": generation},
        }
        try:
            result = command("channels.send", params, run_id)
        except HostError:
            status = delivery_ledger.segment_status(run_id, segment_id)
            return status if status in {"failed", "unknown"} else "interrupted"
        receipt = result.get("receipt", result)
        shown = delivery_ledger.segment_presented(run_id, receipt.get("commandId"), segment_id)
        if receipt.get("status") not in {"completed", "delivered"} or not shown:
            return "unknown" if receipt.get("status") == "unknown" else "failed"
    return "completed" if segments else "failed"


def deliver_virtual(row, text, events, *, command):
    run_id = row["run_id"]
    result = command("virtual.deliver", {"text": text, "accountId": row["account_id"]}, run_id)
    status = result.get("receipt", result).get("status")
    if status in {"completed", "delivered"}:
        generation = next(e["generation"] for e in events if e["t"] == "sentence")
        checkpoint.acknowledge(run_id, text, generation)
        return "completed"
    return "unknown" if status == "unknown" else "failed"
