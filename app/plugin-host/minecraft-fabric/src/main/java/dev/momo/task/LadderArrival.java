package dev.momo.task;

/** Feet must remain inside the requested rung while vanilla climbing is active. */
final class LadderArrival {
    static final int DEFAULT_HOLD = 20;
    private final int hold;
    private int elapsed, stable;
    private boolean rising, descending;
    private double sideways, forward;

    LadderArrival(int hold) {
        if (hold<8 || hold>200) throw new IllegalArgumentException("Invalid ladder hold");
        this.hold=hold;
    }

    void move(double x, double y, double z, float yaw, int targetX, int targetY, int targetZ) {
        elapsed++;
        rising = y < targetY + .08;
        descending = y >= targetY+1;
        double dx = targetX+.5-x, dz = targetZ+.5-z;
        double rad = Math.toRadians(yaw);
        double sin = Math.sin(rad), cos = Math.cos(rad);
        double distance = Math.hypot(dx,dz);
        double correction = distance < .12 ? 0 : Math.min(2., .75 / distance);
        // Positive strafe means left in vanilla. No position or velocity writes.
        sideways = (dx*cos + dz*sin)*correction;
        forward = (dz*cos - dx*sin)*correction;
        boolean atRung = Math.floor(y) == targetY && Math.floor(x) == targetX &&
            Math.floor(z) == targetZ && !rising;
        stable = atRung ? stable+1 : 0;
    }

    boolean settled() { return stable >= hold; }
    int stableTicks() { return stable; }
    boolean expired() { return elapsed >= hold+32; }
    boolean holding() { return !descending && !rising; }
    boolean rising() { return rising; }
    float forward() { return (float)forward; }
    float sideways() { return (float)sideways; }
}
