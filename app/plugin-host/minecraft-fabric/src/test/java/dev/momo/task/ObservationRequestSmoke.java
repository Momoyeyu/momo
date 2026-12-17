package dev.momo.task;

import com.google.gson.JsonParser;
import java.util.AbstractList;
import java.util.List;
import net.minecraft.util.hit.BlockHitResult;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Direction;
import net.minecraft.util.math.Vec3d;
import static dev.momo.task.ObservationRequest.Section.*;

/** No client, framebuffer, slot inventory or world is required. */
public final class ObservationRequestSmoke {
    private static ObservationRequest request(String fields) {
        return ObservationRequest.parse(JsonParser.parseString("{" + fields + "}").getAsJsonObject());
    }

    private static ObservationRequest facts(String focus) {
        return request("\"frame\":false,\"focus\":\"" + focus + "\"");
    }

    private static void check(boolean value, String detail) {
        if (!value) throw new AssertionError(detail);
    }

    private static void reject(String fields) {
        try { request(fields); }
        catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("Unexpected observation accepted: " + fields);
    }

    private static void selection() {
        var full = List.of(DAYLIGHT, CHAT, ENTITIES, TERRAIN, RECIPES, CURSOR, INVENTORY, STATION);
        check(request("").frame() && request("").sections().equals(full), "Default full frame");
        check(request("\"frame\":false").sections().equals(full), "Decision facts must remain complete");
        check(request("\"centerMaxEdge\":512").sections().equals(full), "Legacy crop must retain all facts");
        check(facts("vitals").sections().isEmpty(), "Vitals must not consult other samplers");
        check(facts("inventory").sections().equals(List.of(DAYLIGHT, CURSOR, INVENTORY)), "Inventory");
        check(facts("entities").sections().equals(List.of(DAYLIGHT, ENTITIES)), "Visible entities");
        check(facts("terrain").sections().equals(List.of(DAYLIGHT, TERRAIN)), "Visible terrain");
        check(facts("station").sections().equals(List.of(CURSOR, STATION)), "Local station only");
        check(facts("chat").sections().equals(List.of(CHAT)), "Chat only");
        var slot = facts("slot:007");
        check(slot.focus().equals("slot:007") && slot.slotId() == 7 && slot.sections().equals(List.of(SLOT)),
                "Preserve the exact selector");
        var source = new AbstractList<String>() {
            int lookups;
            public int size() { return 8; }
            public String get(int id) {
                if (id != 7 || ++lookups != 1) throw new AssertionError("Unrelated inventory access");
                return "present";
            }
        };
        check("present".equals(slot.singleSlot(source)), "Addressed slot is available");
        check(facts("slot:999").singleSlot(source) == null && source.lookups == 1, "Unknown ID read a slot");
        check(facts("slot:0").singleSlot(List.of("")).isEmpty(), "A present empty slot is distinct from absence");
        for (String focus : List.of("vitals", "inventory", "slot:0", "entities", "terrain", "station", "chat")) {
            check(!facts(focus).frame(), "Facts must never request pixels");
            reject("\"focus\":\"" + focus + "\",\"frame\":true");
            reject("\"focus\":\"" + focus + "\",\"frame\":false,\"centerMaxEdge\":512");
        }
        for (String invalid : List.of("", "state", "scene", "details", "VITALS", "chat ", "slot:",
                "slot:-1", "slot:1.0", "slot:0000", "slot:１", "slot:1/x", "center")) {
            reject("\"frame\":false,\"focus\":\"" + invalid + "\"");
        }
        for (String bad : List.of("false", "null", "123", "{}", "[\"inventory\"]"))
            reject("\"frame\":false,\"focus\":" + bad);
    }

    private static void frames() {
        for (String fields : List.of("\"frame\":null", "\"frame\":1", "\"frame\":\"true\"",
                "\"focus\":\"chat\"", "\"frame\":true,\"focus\":\"center\"",
                "\"focus\":\"center\",\"centerMaxEdge\":512",
                "\"frame\":true,\"focus\":\"center\",\"sceneMaxEdge\":512",
                "\"frame\":true,\"focus\":\"center\",\"sceneMaxEdge\":512,\"centerMaxEdge\":512",
                "\"frame\":true,\"centerMaxEdge\":512,\"sceneMaxEdge\":768",
                "\"frame\":false,\"sceneMaxEdge\":512", "\"sceneMaxEdge\":512"))
            reject(fields);
        for (String bad : List.of("null", "true", "\"512\"", "[512]", "0", "-1", "512.0000000000000001", "1e70")) {
            reject("\"frame\":true,\"sceneMaxEdge\":" + bad);
            reject("\"frame\":true,\"centerMaxEdge\":" + bad);
        }
        for (int bad : new int[]{1, 511, 513, 640, 767, 769, 959, 961, 1024})
            reject("\"frame\":true,\"sceneMaxEdge\":" + bad);
        reject("\"frame\":true,\"centerMaxEdge\":769");
        var center = request("\"frame\":true,\"focus\":\"center\",\"centerMaxEdge\":512");
        check(center.sections().equals(List.of(CENTER)), "Center must not collect broad game facts");
        check(center.size(3840, 2160).center().equals(CenterFrame.of(3840, 2160, 512)), "Center geometry");
        check(request("").size(1080, 1920).equals(new ObservationRequest.FrameSize(960, 1706, null)),
                "A legacy scene retains the width-only cap");
        for (int edge : new int[]{512, 768, 960}) {
            var request = request("\"frame\":true,\"sceneMaxEdge\":" + edge);
            check(request.sections().equals(request("").sections()), "Full scene facts must not be trimmed");
            for (int w : new int[]{1, 17, 497, 1080, 3840, 16384}) {
                for (int h : new int[]{1, 13, 509, 1080, 1920, 16384}) {
                    var size = request.size(w, h);
                    check(size.center() == null, "A scene cannot include a second, cropped frame");
                    check(size.width() >= 1 && size.height() >= 1 && size.width() <= w && size.height() <= h,
                            "A scene cannot be empty or enlarged");
                    check(Math.max(size.width(), size.height()) == Math.min(edge, Math.max(w,h)), "Longest side");
                    check(Math.abs(size.width()*h - size.height()*w) < Math.max(w,h), "Aspect ratio rounding");
                }
            }
        }
    }

    private static void rays() {
        var camera = new Vec3d(1.25, 65.5, -.25);
        var eye = new Vec3d(1.125, 65.5, -.25);
        var forward = new Vec3d(0, 0, 1);
        var pos = new BlockPos(1, 65, 2);
        var point = new Vec3d(1.25, 65.5, 2);
        var hit = new BlockHitResult(point, Direction.NORTH, pos, false);
        int[] casts = {0};
        var visible = CenterSight.firstVisible(camera,forward,eye,4.5, end -> {
            check(++casts[0] == 1 && end.equals(camera.add(0,0,4.5)), "Use one camera ray");
            return hit;
        }, p -> false);
        check(pos.equals(visible), "Visible hit");
        check(CenterSight.firstVisible(camera,forward,eye,4.5, end -> hit, p -> true) == null, "Entity occlusion");
        check(CenterSight.firstVisible(camera,forward,eye,1.5, end -> hit, p -> false) == null, "Beyond reach");
        check(CenterSight.firstVisible(camera,new Vec3d(1,0,0),eye,4.5,end -> hit, p -> false) == null,
                "The body's old hit must not be attributed to another camera direction");
        check(CenterSight.firstVisible(camera,forward,eye,4.5,
                end -> BlockHitResult.createMissed(point,Direction.NORTH,pos), p -> false) == null, "Miss");
        check(CenterSight.firstVisible(camera,forward,eye,4.5,
                end -> new BlockHitResult(point,Direction.NORTH,pos,true),p -> false) == null, "Inside block");
        check(CenterSight.firstVisible(camera,forward,eye.add(12,0,0),4.5,
                end -> { throw new AssertionError("Detached camera sampled the world"); }, p -> false) == null,
                "Detached camera rejected before sampling");
    }

    public static void main(String[] args) {
        selection();
        frames();
        rays();
        System.out.println("PASS focused samplers, scene bounds, slot isolation and camera sight");
    }
}
