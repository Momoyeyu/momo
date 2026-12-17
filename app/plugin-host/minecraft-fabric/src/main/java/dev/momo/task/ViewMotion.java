package dev.momo.task;

import java.util.Locale;

/** Game-thread controller for one active target. Recheck the target on every tick. */
final class ViewMotion {
    enum Mode { AUTO, SMOOTH, SHADOW }
    record Step(float yaw, float pitch, double remaining, boolean learned) {}

    private final TurnPolicy model = new TurnPolicy();
    private final Mode mode;
    private final Budget budget;
    private int tick, modelTicks, predictions, movingTicks;
    private double startX, startY, expectedX, expectedY, shadowDifference;
    private boolean sampled;

    ViewMotion() { this(configuredMode(), Budget.CLIENT); }
    ViewMotion(Mode mode) { this(mode, new Budget()); }
    ViewMotion(Mode mode, Budget budget) { this.mode=mode; this.budget=budget; }

    static Mode configuredMode() {
        // Local diagnostics only. Nothing on the bridge can change the policy.
        return switch (System.getProperty("momo.turnMode","auto").toLowerCase(Locale.ROOT)) {
            case "smooth" -> Mode.SMOOTH;
            case "shadow" -> Mode.SHADOW;
            default -> Mode.AUTO;
        };
    }

    static String capability() {
        if (!TurnPolicy.available() || configuredMode()==Mode.SMOOTH) return "smooth";
        return configuredMode()==Mode.SHADOW ? "shadow" : "local";
    }

    void reset() { tick=movingTicks=0; sampled=false; }
    int modelTicks() { return modelTicks; }
    int predictions() { return predictions; }
    boolean interpolateFrames() { return mode!=Mode.SHADOW; }
    boolean comparing() { return mode==Mode.SHADOW && modelTicks>0; }
    double meanShadowDifference() { return shadowDifference/Math.max(1,modelTicks); }

    static final class Budget {
        // The clock and the late count survive changes of skill. No world state is shared.
        static final Budget CLIENT = new Budget();
        private int consecutive;
        private long after;
        private boolean cooling;
        void record(long start, long end) {
            consecutive = end-start >= 1_000_000L ? consecutive+1 : 0;
            if (consecutive>=2) {
                cooling=true;
                after=end+30_000_000_000L;
                consecutive=0;
            }
        }
        boolean available(long now) {
            if (cooling && now-after>=0) cooling=false;
            return !cooling;
        }
    }

    private void begin(double dx, double dy, boolean walking) {
        startX=dx;
        startY=dy;
        tick=0;
        double distance=Math.hypot(dx,dy);
        sampled=movingTicks<2 && mode!=Mode.SMOOTH && TurnPolicy.available() && distance>=4 &&
                distance<=80 && Math.abs(dy)<=65 && budget.available(System.nanoTime());
        if (sampled) {
            var start=System.nanoTime();
            model.predict(dx,dy,walking);
            predictions++;
            budget.record(start,System.nanoTime());
        }
    }

    Step next(float yaw, float pitch, double targetYaw, double targetPitch, boolean walking) {
        if (!Float.isFinite(yaw) || !Float.isFinite(pitch) ||
            !Double.isFinite(targetYaw) || !Double.isFinite(targetPitch))
            throw new IllegalArgumentException("Non-finite view");
        targetPitch=Math.clamp(targetPitch,-90.,90.);
        double dx=wrap(targetYaw-yaw), dy=targetPitch-pitch;
        boolean shifted=tick>0 && Math.hypot(wrap(dx-expectedX),dy-expectedY)>4;
        movingTicks=shifted ? movingTicks+1 : 0;
        // A small drift changes this tick's residual. A real turn of the target
        // discards the old profile. Fast motion must not keep restarting tick 1.
        if (tick==0 || shifted || Math.hypot(expectedX,expectedY)<.075 && Math.hypot(dx,dy)>=.075)
            begin(dx,dy,walking);
        tick++;
        boolean learned=sampled && movingTicks<2 && tick<=TurnPolicy.HORIZON;
        double vx=dx-startX*(1-(learned ? model.yaw(tick) : smooth(startX)));
        double vy=dy-startY*(1-(learned ? model.pitch(tick) : smooth(startY)));
        if (movingTicks>=2) {
            vx=dx*.65;
            vy=dy*.65;
        }
        double turn=bounded(vx,dx,18), tilt=bounded(vy,dy,14);
        if (learned) modelTicks++;
        if (mode==Mode.SHADOW) {
            double legacyX=bounded(dx,dx,18), legacyY=bounded(dy,dy,14);
            if (learned) shadowDifference+=Math.hypot(turn-legacyX,tilt-legacyY);
            turn=legacyX;
            tilt=legacyY;
        }
        float nextYaw=(float)(yaw+turn), nextPitch=(float)Math.clamp(pitch+tilt,-90.,90.);
        expectedX=wrap(targetYaw-nextYaw);
        expectedY=targetPitch-nextPitch;
        return new Step(nextYaw,nextPitch,Math.hypot(expectedX,expectedY),learned && mode==Mode.AUTO);
    }

    static double wrap(double degrees) {
        double value=degrees%360;
        return value>=180 ? value-360 : value< -180 ? value+360 : value;
    }

    private double smooth(double initial) {
        double duration=Math.max(2,Math.rint(1.86885787+1.21572367*Math.sqrt(Math.abs(initial))));
        double t=Math.min(1,tick/duration);
        return t*t*t*(10+t*(-15+6*t));
    }

    private static double bounded(double proposed, double error, double limit) {
        if (Math.abs(error)<.075) return error;
        return Math.copySign(Math.clamp(proposed*Math.signum(error),0.,Math.min(Math.abs(error),limit)),error);
    }
}
