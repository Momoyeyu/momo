package dev.momo.task;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/** The wire contract chooses the samplers before any framebuffer or world read. */
public record ObservationRequest(boolean frame, String focus, Integer centerMaxEdge, Integer sceneMaxEdge) {
    enum Section { DAYLIGHT, CHAT, ENTITIES, TERRAIN, RECIPES, CURSOR, INVENTORY, SLOT, STATION, CENTER }

    private static final List<Section> FULL = List.of(Section.DAYLIGHT, Section.CHAT, Section.ENTITIES,
            Section.TERRAIN, Section.RECIPES, Section.CURSOR, Section.INVENTORY, Section.STATION);
    private static final Map<String,List<Section>> FOCUSED = Map.of(
            "vitals", List.of(),
            "inventory", List.of(Section.DAYLIGHT, Section.CURSOR, Section.INVENTORY),
            "entities", List.of(Section.DAYLIGHT, Section.ENTITIES),
            "terrain", List.of(Section.DAYLIGHT, Section.TERRAIN),
            "station", List.of(Section.CURSOR, Section.STATION),
            "chat", List.of(Section.CHAT),
            "center", List.of(Section.CENTER));
    private static final Pattern SLOT = Pattern.compile("slot:[0-9]{1,3}");

    public ObservationRequest {
        if (centerMaxEdge != null) {
            CenterFrame.requireEdge(centerMaxEdge);
            if (!frame) throw new IllegalArgumentException("Center capture requires a frame");
        }
        if (sceneMaxEdge != null && (!frame || focus != null || centerMaxEdge != null
                || (sceneMaxEdge != 512 && sceneMaxEdge != 768 && sceneMaxEdge != 960)))
            throw new IllegalArgumentException("Invalid scene frame request");
        if (focus != null) {
            if (!FOCUSED.containsKey(focus) && !SLOT.matcher(focus).matches())
                throw new IllegalArgumentException("Unknown observation focus");
            if (focus.equals("center") ? !frame || centerMaxEdge == null : frame)
                throw new IllegalArgumentException("Observation focus and frame disagree");
        }
    }

    public static ObservationRequest parse(JsonObject command) {
        JsonElement frame = command.get("frame"), focus = command.get("focus");
        if (frame != null && (!frame.isJsonPrimitive() || !frame.getAsJsonPrimitive().isBoolean()))
            throw new IllegalArgumentException("Invalid frame mode");
        if (focus != null && (!focus.isJsonPrimitive() || !focus.getAsJsonPrimitive().isString()))
            throw new IllegalArgumentException("Invalid observation focus");
        // The original protocol defaulted to a full screenshot. New options require an explicit mode.
        if (frame == null && (focus != null || command.has("sceneMaxEdge")))
            throw new IllegalArgumentException("Missing frame mode");
        return new ObservationRequest(frame == null || frame.getAsBoolean(),
                focus == null ? null : focus.getAsString(),
                edge(command.get("centerMaxEdge")), edge(command.get("sceneMaxEdge")));
    }

    private static Integer edge(JsonElement value) {
        if (value == null) return null;
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber())
            throw new IllegalArgumentException("Invalid frame limit");
        try {
            return value.getAsBigDecimal().intValueExact();
        } catch (ArithmeticException error) {
            throw new IllegalArgumentException("Invalid frame limit", error);
        }
    }

    List<Section> sections() {
        if (focus == null) return FULL;
        return FOCUSED.getOrDefault(focus, List.of(Section.SLOT));
    }

    int slotId() {
        return Integer.parseInt(focus.substring("slot:".length()));
    }

    /** A slot ID is an address in the active screen handler, never a search across inventories. */
    <T> T singleSlot(List<T> slots) {
        int id = slotId();
        return id < slots.size() ? slots.get(id) : null;
    }

    /** Only a center image has a region. Each request produces at most one image. */
    record FrameSize(int width, int height, CenterFrame center) {}

    FrameSize size(int width, int height) {
        if (!frame || width < 1 || height < 1) throw new IllegalArgumentException("No usable framebuffer");
        if (centerMaxEdge != null) {
            var region = CenterFrame.of(width, height, centerMaxEdge);
            return new FrameSize(region.encodedWidth(), region.encodedHeight(), region);
        }
        // Preserve the old width-only scaling when no scene limit was requested.
        int reference = sceneMaxEdge == null ? width : Math.max(width, height);
        int edge = Math.min(reference, sceneMaxEdge == null ? 960 : sceneMaxEdge);
        return new FrameSize(Math.max(1, (int)((long)width * edge / reference)),
                Math.max(1, (int)((long)height * edge / reference)), null);
    }
}
