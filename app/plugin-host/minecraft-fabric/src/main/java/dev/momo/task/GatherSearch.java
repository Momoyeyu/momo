package dev.momo.task;

import java.util.ArrayList;
import java.util.List;

/** Four local viewpoints. Prefer the near edge of a matching canopy that was
 * actually seen. A second pass from the same spot provides no new evidence. */
final class GatherSearch {
    record Point(int x, int z) {
        double distance(int otherX, int otherZ) { return Math.hypot(x-otherX, z-otherZ); }
    }

    private final List<Point> visited = new ArrayList<>(4);
    private int direction;
    private Point cue;
    private double nearest = Double.POSITIVE_INFINITY;

    void noteCanopy(int x, int z, int eyeX, int eyeZ, int originX, int originZ) {
        double length = Math.hypot(x-eyeX, z-eyeZ);
        if (length < 5 || length >= nearest) return;
        // Stop just short of the near leaves, close enough to inspect the
        // lower trunk. Stopping several blocks short leaves only the canopy.
        double scale = (length-1.)/length;
        var candidate = new Point(eyeX+(int)Math.round((x-eyeX)*scale),
                                  eyeZ+(int)Math.round((z-eyeZ)*scale));
        if (candidate.distance(originX,originZ)>22 || revisited(candidate)) return;
        cue=candidate;
        nearest=length;
    }
    private boolean revisited(Point candidate) {
        for (var seen : visited) if (seen.distance(candidate.x,candidate.z)<4) return true;
        return false;
    }
    void clearCue() {
        cue=null;
        nearest=Double.POSITIVE_INFINITY;
    }
    Point next(int x,int z,float facing) {
        if (visited.size()>=4) return null;
        var chosen=cue;
        clearCue();
        while (chosen==null && direction<4) {
            double angle=Math.toRadians(facing+90*direction++);
            var fallback=new Point(x-(int)Math.round(Math.sin(angle)*12), z+(int)Math.round(Math.cos(angle)*12));
            if (!revisited(fallback)) chosen=fallback;
        }
        if (chosen!=null) visited.add(chosen);
        return chosen;
    }
    int attempts() { return visited.size(); }
}
