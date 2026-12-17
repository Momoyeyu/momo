"""Bounded, read-only Minecraft views for Pi. No frames or game text are cached."""

import base64
from dataclasses import dataclass
import hashlib
import io
import json
import re

from . import observation, vision


PIXEL_VIEWS = frozenset({"", "scene", "center", "details"})
FACT_VIEWS = frozenset({"state", "vitals", "inventory", "terrain", "entities", "station", "chat"})
MAX_CENTER_EDGE = 768


def valid_view(query):
    return query in PIXEL_VIEWS | FACT_VIEWS or re.fullmatch(r"slot:[0-9]{1,3}", query) is not None


def observation_has_pixels(query=""):
    return query in PIXEL_VIEWS


@dataclass
class CaptureQuality:
    """Bound image cost by recent game performance, independently of the Pi context limit.

    Access under the activity lock. No device identifiers, frames or model
    timings are needed. An explicit details request can still use full quality.
    """
    tier: int = 2
    pressure: int = 0
    recovery: int = 0
    last_fps_at: float = -1.0

    @property
    def edge(self):
        return (512, 768, 960)[self.tier]

    def observe(self, *, now, fps, frame_seconds):
        # Minecraft reports one FPS sample per second. Multiple facts queries
        # in a tool batch must not turn one bad frame into a hardware downgrade.
        fresh = type(fps) in (int, float) and 0 < fps <= 2000 and now - self.last_fps_at >= 1
        if fresh:
            self.last_fps_at = now
        if not fresh and frame_seconds is None:
            return
        slow = frame_seconds is not None and frame_seconds > 0.15
        can_improve = fresh and fps >= (34 if self.tier == 0 else 48) and (
            frame_seconds is None or frame_seconds <= 0.08
        )
        if slow or (fresh and fps < (42 if self.tier == 2 else 28)):
            self.recovery = 0
            self.pressure += 1
            if self.pressure >= 2:
                self.tier = max(0, self.tier - 1)
                self.pressure = 0
        elif fresh or frame_seconds is not None:
            self.pressure = 0
            if not fresh:
                return
            self.recovery = self.recovery + 1 if can_improve else 0
            if self.recovery >= 4:
                self.tier = min(2, self.tier + 1)
                self.recovery = 0


def observation_command(view, capabilities, quality=960):
    if not valid_view(view):
        raise ValueError("Unknown Minecraft view")
    command = {"frame": observation_has_pixels(view)}
    edge = min(observation._capture_edge.get(), 960 if view == "details" else quality)
    center = capabilities.get("centerFrameProtocol")
    focused = capabilities.get("observationProtocol")
    if view == "center" and type(center) is int and center == 1:
        command["centerMaxEdge"] = min(MAX_CENTER_EDGE, edge)
    if type(focused) is int and focused == 1:
        if view in ("", "scene", "details"):
            command["sceneMaxEdge"] = edge
        elif "centerMaxEdge" in command or (not command["frame"] and view != "state"):
            command["focus"] = view
    return command


def pending_view(messages, event):
    """Retain the latest requested field of view when compaction discards its frame."""
    reads = {call.get("id") for message in messages if message.get("role") == "assistant"
             for call in message.get("tool_calls", [])
             if call.get("function", {}).get("name") == "minecraft_action"}
    for message in reversed(messages):
        if message.get("role") != "tool" or message.get("tool_call_id") not in reads:
            continue
        try:
            result = json.loads(message["content"])
        except (ValueError, TypeError):
            continue
        if isinstance(result, dict) and result.get("pixelsFollow"):
            return "center" if result.get("view") == "center" else "scene"
    return event.get("view") if event.get("pixelsFollow") else None


def _center_geometry(source_width, source_height, max_edge):
    if not all(type(n) is int and 1 <= n <= 16384 for n in (source_width, source_height)):
        raise ValueError("Invalid Minecraft framebuffer size")
    if type(max_edge) is not int or not 1 <= max_edge <= MAX_CENTER_EDGE:
        raise ValueError("Invalid Minecraft center limit")
    width, height = max(1, source_width // 2), max(1, source_height // 2)
    longest = max(width, height)
    edge = min(longest, max_edge)
    region = {"sourceWidth": source_width, "sourceHeight": source_height,
              "x": (source_width - width) // 2, "y": (source_height - height) // 2,
              "width": width, "height": height}
    return region, (max(1, width * edge // longest), max(1, height * edge // longest))


def center_hit(value):
    """Only bounded registry identifiers and block positions can describe a sighting."""
    if not isinstance(value, dict):
        return None
    name = value.get("block")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9_.-]{1,64}:[a-z0-9_./-]{1,96}", name):
        return None
    coords = {key:value.get(key) for key in ("x", "y", "z")}
    if any(type(v) is not int or abs(v) > 30_000_000 for v in coords.values()):
        return None
    return {"block":name, **coords}


def take_frame(result, view, command):
    """Separate the one-use pixels from this read. Validate or crop exactly once."""
    frame = result.pop("frame", None)
    hit = center_hit(result.pop("centerBlock", None))
    supplied = "frameRegion" in result
    region = result.pop("frameRegion", None)
    # Older companions may still return a screenshot for a facts-only read.
    if not command["frame"]:
        return None, {}
    if supplied and (view != "center" or "centerMaxEdge" not in command or not isinstance(region, dict)):
        raise ValueError("Unexpected Minecraft crop")
    if frame is None and not supplied:
        return None, {}
    prefix = "data:image/png;base64,"
    if not isinstance(frame, str) or not frame.startswith(prefix) or len(frame) > 5_400_000:
        raise ValueError("Invalid Minecraft frame")
    raw = base64.b64decode(frame[len(prefix):], validate=True)
    if view != "center":
        return raw, {}
    from PIL import Image

    with Image.open(io.BytesIO(raw), formats=["PNG"]) as image:
        if image.width * image.height > vision.MAX_PIXELS or image.is_animated:
            raise ValueError("Invalid Minecraft frame")
        if supplied:
            expected, size = _center_geometry(region.get("sourceWidth"), region.get("sourceHeight"),
                                              command["centerMaxEdge"])
            expected.update(encodedWidth=size[0], encodedHeight=size[1])
            if (result.get("pixelsCaptured") is not True or image.size != size or region != expected
                    or any(type(n) is not int for n in region.values())):
                raise ValueError("Invalid Minecraft crop geometry")
        else:
            # An old adapter can pass through new capabilities but ignore the
            # optional request field. A full frame has no region metadata.
            region, size = _center_geometry(*image.size, min(MAX_CENTER_EDGE, observation._capture_edge.get()))
            x, y = region["x"], region["y"]
            crop = image.crop((x, y, x + region["width"], y + region["height"]))
            if crop.size != size:
                crop = crop.resize(size, Image.Resampling.LANCZOS)
                region.update(encodedWidth=size[0], encodedHeight=size[1])
            output = io.BytesIO()
            crop.save(output, "PNG")
            raw = output.getvalue()
        notice = "Center zoom complete. "
        if (hit and command.get("focus") == "center" and result.get("focus") == "center" and supplied
                and result.get("screen") == "world" and not result.get("sceneObservationRequired")):
            result["centerBlock"] = hit
            notice += "Name centerBlock.block first. Use pixels for surrounding detail."
        else:
            notice += ("No confirmed block hit. Describe only what is visible, or say the target is unclear.")
        return raw, {
            "frameRegion": region,
            "screenInput": "Map this crop to full-scene x,y in [0,1] before screen input.",
            "notice": notice + " Answer now. Only recheck after a change.",
        }


# Exclude elapsed ticks, FPS and capture timestamps. Comparing only the bounded
# model view would miss real slot changes when its byte budget omits an item.
_GROUPS = {
    "position": ("x", "y", "z", "yaw", "pitch"),
    "screen": ("screen", "screenHandler", "perspective"),
    "health": ("health",), "food": ("food",),
    "survival": ("air", "onFire", "inWater", "riding", "sleeping", "survival"),
    "daylight": ("daylight",),
    "inventory": ("slots", "emptySlots", "selectedHotbar", "cursor"),
    "terrain": ("targetBlock", "visibleBlocks", "visibleLandmarks", "biome"),
    "entities": ("visibleEntities", "visiblePlayers", "nearbyDrops"),
    "station": ("station",), "chat": ("recentChat",),
}


@dataclass(frozen=True)
class DecisionSample:
    scope: tuple
    observed_at: float
    dimension: str | None
    screen: str | None
    fingerprints: dict[str, bytes]
    vitals: dict[str, float]
    slot_fingerprints: dict[int, bytes]

    @classmethod
    def read(cls, scope, result):
        def digest(value):
            return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).digest()
        groups = {name: digest([result.get(key) for key in keys]) for name, keys in _GROUPS.items()}
        vitals = {key: result[key] for key in ("health", "food") if type(result.get(key)) in (int, float)}
        slots = {slot["id"]: digest(slot) for slot in result.get("slots", [])[:256]
                 if type(slot.get("id")) is int}
        return cls(scope, result["observedAt"], result.get("dimension"), result.get("screen"),
                   groups, vitals, slots)

    def needs_scene(self, result):
        # A fresh scene can be revealed by the facts even before the next
        # heartbeat. Ordinary task outcomes and chat need no image.
        return (self.dimension != result.get("dimension")
                or (self.screen == "death") != (result.get("screen") == "death"))

    def changes_from(self, previous):
        if (previous is None or previous.scope != self.scope or self.dimension != previous.dimension
                or self.observed_at < previous.observed_at):
            return {}
        changed = [name for name, value in self.fingerprints.items() if previous.fingerprints[name] != value]
        summary = {"since": previous.observed_at, "fields": changed}
        before = {key: previous.vitals[key] for key in self.vitals if key in changed and key in previous.vitals}
        if before:
            summary["previous"] = before
        if "inventory" in changed and "screen" not in changed:
            ids = sorted(self.slot_fingerprints.keys() | previous.slot_fingerprints.keys())
            slots = [key for key in ids if self.slot_fingerprints.get(key) != previous.slot_fingerprints.get(key)]
            if slots:
                summary["changedSlotIds"] = slots[:8]
                if len(slots) > 8:
                    summary["moreSlotsChanged"] = True
        return {"changes": summary}


def task_receipt(activity, task):
    """A reference and a few observed outcomes, never intent or inferred effects."""
    receipt = {"activityId": activity, **{
        key: task[key] for key in ("taskId", "state", "skill", "dimension", "reason") if key in task
    }}
    if task["state"] in {"succeeded", "failed", "cancelled"}:
        proof = task.get("evidence", {})
        if any(step.get("partial") or step.get("skipped") for step in proof.get("steps", []) if isinstance(step, dict)):
            receipt["partial"] = True
        fields = ("plannedOnly", "worldStateChecked")
        if not proof.get("plannedOnly") and proof.get("worldStateChecked") is not False:
            fields += ("item", "countBefore", "countAfter", "elapsedGameTicks", "arrived",
                       "serverBlockSeq", "x", "y", "z", "entityId", "aligned", "nearby", "distance",
                       "visible", "climbing", "stableTicks", "released")
        evidence = {key: proof[key] for key in fields
                    if isinstance(proof.get(key), (int, float, bool))
                    or isinstance(proof.get(key), str) and len(proof[key]) <= 128}
        if evidence:
            receipt["evidence"] = evidence
        if proof != evidence:
            receipt["detailsAvailable"] = True
    return receipt
