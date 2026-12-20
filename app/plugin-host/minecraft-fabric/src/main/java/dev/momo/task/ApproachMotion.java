package dev.momo.task;

/**
 * Turn and choose the next key combination from actual progress every tick.
 * Can be replayed without a world. No velocity or position writes.
 */
final class ApproachMotion {
    record Step(float yaw, float pitch, StridePolicy.Action action, boolean left) {}
    static final float MAX_YAW = 9f;
    // Median normalized turn speeds at 10% angular progress knots.
    // Generated from 599 horizontal demonstrations by training/stride-sweep.py.
    private static final double[] SWEEP = {.05882,.44699,.67521,.79895,.85299,.87361,.82377,.74750,.61694,.41303,.04587};
    private final ViewMotion profile = new ViewMotion();
    private double best = Double.POSITIVE_INFINITY;
    private int slowTicks, age;
    private boolean sweeping;
    private double lastChange;
    private double sweepLength, swept;

    Step next(float yaw, float pitch, float horizon, double dx, double dz, double vx, double vz, boolean inside) {
        return step(yaw,pitch,horizon,dx,dz,vx,vz,inside,false);
    }

    private Step step(float yaw, float pitch, float horizon, double dx, double dz,
                      double vx, double vz, boolean inside, boolean following) {
        double distance=Math.hypot(dx,dz);
        if (!Double.isFinite(distance) || !Double.isFinite(vx) || !Double.isFinite(vz)
                || !Float.isFinite(yaw) || !Float.isFinite(pitch) || !Float.isFinite(horizon)
                || distance>14.25 || Math.hypot(vx,vz)>.36) return null;
        // Retry planning when a contact, server correction or stop removes
        // progress. Let legitimate large turns complete before declaring a stall.
        double speed = (dx*vx+dz*vz)/Math.max(.0001,distance);
        // A moving companion may keep exactly the same distance while both
        // players advance. The live task and its lease bound the follow.
        if (distance < best-.02 || (following && speed>.02)) {
            best = distance;
            slowTicks = 0;
        }
        if (++age > (following ? 1800 : 120) || ++slowTicks > 20) return null;
        // Estimate coasting distance on ordinary ground, then confirm actual
        // arrival separately. This is a braking proposal, never a success.
        if (inside || (distance<.78 && distance-speed*1.20<.38))
            return new Step(yaw,pitch,StridePolicy.Action.COAST,false);

        double bearing=Math.toDegrees(Math.atan2(-dx,dz));
        double error=ViewMotion.wrap(bearing-yaw);
        double angle=Math.abs(error);
        if (angle>44 && !sweeping) {
            sweeping=true;
            sweepLength=angle;
            swept=0;
        }
        float nextPitch;
        double change;
        if (sweeping) {
            // Do not keep starting new small profiles while turning around.
            double phase=Math.min(.99,(swept+3.)/Math.max(swept+angle,sweepLength));
            double angularSpeed=.68*MAX_YAW+.32*sweepSpeed(phase);
            change=Math.copySign(Math.min(angularSpeed,angle*.58+1.8),error);
            nextPitch=tilt(pitch,horizon);
            if (angle<=3) {sweeping=false; profile.reset();}
        } else {
            var step=profile.next(yaw,pitch,bearing,horizon,Math.hypot(vx,vz)>.05);
            change=step.yaw()-yaw;
            nextPitch=tilt(pitch,step.pitch());
        }
        change=Math.clamp(change,-MAX_YAW,MAX_YAW);
        change=Math.clamp(change,lastChange-7.5,lastChange+7.5);
        if (change*error<0) change=0;
        lastChange=Math.copySign(Math.min(angle,Math.abs(change)),change);
        if (sweeping) swept+=Math.abs(lastChange);
        float nextYaw=(float)(yaw+lastChange);
        double residual=ViewMotion.wrap(bearing-nextYaw);
        return new Step(nextYaw,nextPitch,StridePolicy.decide(Math.min(distance,14),speed,residual),residual<0);
    }

    private static double sweepSpeed(double phase) {
        double k=phase*(SWEEP.length-1);
        int i=(int)k;
        return (SWEEP[i]+(k-i)*(SWEEP[i+1]-SWEEP[i]))*(MAX_YAW/SWEEP[5]);
    }

    /** Aim short of the moving target. FollowSpacing controls when to resume. */
    Step follow(float yaw, float pitch, float horizon, double dx, double dz, double vx, double vz) {
        double distance=Math.hypot(dx,dz);
        double fraction=Math.max(0,1-2.25/Math.max(.01,distance));
        return step(yaw,pitch,horizon,dx*fraction,dz*fraction,vx,vz,distance<3,true);
    }

    static boolean canStop(double dx, double dz, double vx, double vz) {
        return Math.abs(dx-1.45*vx)<.5 && Math.abs(dz-1.45*vz)<.5;
    }

    private static float tilt(float pitch,float target) {
        return pitch+Math.clamp(target-pitch,-7f,7f);
    }
}
