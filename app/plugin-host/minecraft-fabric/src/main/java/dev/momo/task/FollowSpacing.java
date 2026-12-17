package dev.momo.task;

/** Hysteresis keeps a player pacing around the three-block boundary from thrashing the pathfinder. */
final class FollowSpacing {
    private boolean moving,tracking;
    private int closeTicks;

    boolean approach(double distanceSquared, boolean arrived) {
        if(!Double.isFinite(distanceSquared) || distanceSquared<0)throw new IllegalArgumentException("distance");
        // A reachable edge next to a fence can be slightly over three blocks
        // from the target. Let a route in progress finish closing the gap, but
        // never start a new route until the target leaves the outer band.
        if (distanceSquared >= 12.25) {
            moving=true;
            tracking=false;
            closeTicks=0;
        } else if (distanceSquared < 9 || arrived || ++closeTicks>=5) {
            moving=false;
            closeTicks=0;
        }
        return moving;
    }

    // A nearby companion can move within the view without forcing constant tiny corrections.
    boolean face(double angle, double halfFieldOfView) {
        if(moving)return false;
        double edge=Math.clamp(halfFieldOfView*.8,15.,45.);
        if (angle>edge)tracking=true;
        else if(angle<4)tracking=false;
        return tracking;
    }
    void reset(){moving=tracking=false;closeTicks=0;}
}
