package dev.momo.task;

/** Smooth the rendered path heading. Pathfinding owns the movement direction. */
final class RouteView {
    private final Object owner = new Object();
    private float yaw, pitch;
    private final ViewMotion entry = new ViewMotion();
    private int entryTicks;
    private boolean entering;
    private boolean following;
    private int reversing;

    void start(float heading, float tilt) {
        yaw = heading;
        pitch = tilt;
        entry.reset();
        entering = true;
        entryTicks = 0;
        following = true;
        reversing = 0;
    }

    void track(int player, int age, float heading, float tilt, double bearing, boolean walking, long now) {
        if (!following) return;
        float previousYaw = yaw, previousPitch = pitch;
        if (entering) {
            double remaining = ViewMotion.wrap(bearing-yaw);
            double error = ViewMotion.wrap(heading-yaw);
            // On a hard turn the controller may already have committed a step.
            // Never spend the first half-second looking away from the path.
            if (Math.abs(remaining)>60 || (walking && Math.abs(error)>42)) {
                yaw += step(walking && Math.abs(error)>42 ? error : remaining, 22);
                pitch += step(6-pitch,14);
                entry.reset();
            } else {
                var next=entry.next(yaw,pitch,bearing,6,walking);
                yaw=next.yaw();
                pitch=next.pitch();
            }
            if (++entryTicks >= 12 || Math.abs(ViewMotion.wrap(bearing-yaw)) < 8 ||
                walking && Math.abs(ViewMotion.wrap(heading-yaw)) < 18) entering=false;
        } else {
            followCourse(heading,tilt,bearing);
        }
        TurnFrames.CURRENT.route(owner, player, age, previousYaw, previousPitch,
            yaw, pitch, heading, tilt, now);
    }

    private void followCourse(float heading,float tilt,double bearing) {
        // A player looks a few steps ahead in a bend. Limit that lead so the
        // camera still faces the direction of travel on a switchback.
        double lead = Math.clamp(ViewMotion.wrap(bearing - heading), -32., 32.) * .75;
        double error = ViewMotion.wrap(heading + lead - yaw);
        // Pathfinding brakes on stairs by briefly turning backwards. Wait
        // through this countersteer before committing to a genuine U-turn.
        if (Math.abs(error) > 110) {
            if (++reversing <= 3) error = 0;
        } else reversing = 0;
        yaw += step(error, 18);
        pitch += step(tilt - pitch, 14);
    }

    private static float step(double error, double limit) {
        if (Math.abs(error) < .05) return (float)error;
        double gain = Math.clamp(.25 + Math.abs(error) * .012, .25, .65);
        return (float)Math.clamp(error * gain, -limit, limit);
    }

    // A skill can become reachable on the same tick that the navigator turns
    // sharply. Continue from the last visible pose. Cancellation never calls this.
    TurnFrames.Pose handoff(int player, int age, long now) {
        return following ? TurnFrames.CURRENT.lastShown(owner,player,age,now) : null;
    }

    void stop() {
        following = false;
        TurnFrames.CURRENT.clear(owner);
    }
}
