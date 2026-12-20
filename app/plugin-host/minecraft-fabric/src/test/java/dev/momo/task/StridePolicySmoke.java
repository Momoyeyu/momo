package dev.momo.task;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.EnumSet;
import java.util.Random;

public final class StridePolicySmoke {
    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private static void rejects(byte[] input) {
        try {
            StridePolicy.decode(input==null?null:new ByteArrayInputStream(input));
        } catch (IOException expected) {
            return;
        }
        throw new AssertionError("A damaged policy cannot choose game input");
    }

    private static final EnumSet<StridePolicy.Action> used = EnumSet.noneOf(StridePolicy.Action.class);

    /** Independent damped integrator. Does not claim to replace real Fabric tests. */
    private static void rollout(Random random, int regime) {
        double radius = regime==3 ? .42+random.nextDouble()*1.2 : .5+random.nextDouble()*13.5;
        double direction=random.nextDouble()*2*Math.PI;
        float yaw=(float)(random.nextDouble()*720-360);
        double speed=regime==0?0:random.nextDouble()*(regime==3?.32:.13);
        double momentum=random.nextDouble()*2*Math.PI;
        double scale=regime<2?1:.68+random.nextDouble()*.70;
        double drag=regime<2?.546:.51+random.nextDouble()*.08;
        double x=-Math.sin(direction)*radius, z=Math.cos(direction)*radius;
        double vx=-Math.sin(momentum)*speed, vz=Math.cos(momentum)*speed;
        int stable=0;
        var motion = new ApproachMotion();
        for (int tick=0; tick<124; tick++) {
            boolean inside=Math.abs(x)<.5 && Math.abs(z)<.5;
            stable = inside && ApproachMotion.canStop(-x,-z,vx,vz) ? stable+1 : 0;
            if (stable>=4) {
                check(Math.abs(x+vx*drag/(1-drag))<.5 && Math.abs(z+vz*drag/(1-drag))<.5,
                    "Coasting after release would leave the cell");
                return;
            }
            var step=motion.next(yaw,6,6,-x,-z,vx,vz,inside);
            check(step!=null,"Unexpected handoff on a short unobstructed approach");
            check(Math.abs(ViewMotion.wrap(step.yaw()-yaw))<=ApproachMotion.MAX_YAW+.001,
                "Sudden body turn");
            yaw=step.yaw();
            var action=step.action();
            used.add(action);
            double strafe=switch(action) {
                case DIAGONAL -> 45.;
                case SIDE -> 90.;
                default -> 0.;
            };
            double heading=Math.toRadians(yaw+(step.left()?-strafe:strafe));
            double rate=action==StridePolicy.Action.COAST?0:
                (regime!=2 && action==StridePolicy.Action.SPRINT?.1274:.098)*scale;
            check(rate==0 || x*Math.sin(heading)-z*Math.cos(heading)>=-.001*radius,
                "Commanded movement points away from goal");
            vx=vx*drag-Math.sin(heading)*rate;
            vz=vz*drag+Math.cos(heading)*rate;
            if (rate==0 && Math.hypot(vx,vz)<.0045) {vx=0;vz=0;}
            x+=vx;
            z+=vz;
        }
        throw new AssertionError("Did not settle within budget");
    }

    public static void main(String[] args) throws IOException {
        check(StridePolicy.available(),"Missing packaged stride policy");
        try (var in=StridePolicy.class.getResourceAsStream("/momo/stride-q1.txt")) {
            var bytes=StridePolicy.decode(in);
            check(bytes.length==8778,"Unexpected policy grid");
            bytes[23]^=1;
            rejects(bytes);
        }
        rejects(null);
        rejects(new byte[8777]);
        rejects(new byte[8779]);
        for(double bad:new double[]{Double.NaN,Double.POSITIVE_INFINITY,Double.NEGATIVE_INFINITY}) {
            check(StridePolicy.decide(bad,0,0)==StridePolicy.Action.COAST,"Invalid distance");
            check(StridePolicy.decide(5,bad,0)==StridePolicy.Action.COAST,"Invalid velocity");
            check(StridePolicy.decide(5,0,bad)==StridePolicy.Action.COAST,"Invalid heading");
        }
        check(StridePolicy.index(14,.35,100)==8777,"Final policy row");
        check(StridePolicy.index(0,-.1,0)==0,"Initial policy row");
        check(StridePolicy.decide(7,0,-121)==StridePolicy.Action.COAST,"Turn before stepping away");
        check(StridePolicy.decide(4,.2,33)==StridePolicy.decide(4,.2,-33),"Reflect steering sides");
        var blocked=new ApproachMotion();
        for(int i=0;i<20;i++)check(blocked.next(0,0,0,0,5,0,0,false)!=null,"Ended early");
        check(blocked.next(0,0,0,0,5,0,0,false)==null,"Collision must yield to path planning");
        check(new ApproachMotion().next(0,0,0,20,0,0,0,false)==null,"Range check");
        check(new ApproachMotion().next(0,0,0,7,0,.45,0,false)==null,"Unexpected speed");
        check(!ApproachMotion.canStop(.41,0,-.16,0),"A fast grazing pass does not count");
        check(new ApproachMotion().follow(90,0,0,2.6,0,0,0).action()==StridePolicy.Action.COAST,
            "Release keys when the followed player is already close");
        var pacing=new ApproachMotion();
        for (int n=0; n<260; n++) {
            var step=pacing.follow(0,0,0,0,6,0,.18);
            check(step!=null,"Keeping pace with a moving target is real progress");
        }
        var stuck=new ApproachMotion();
        for (int n=0;n<20;n++)
            check(stuck.follow(0,0,0,0,6,0,0)!=null,"Blocked companion early exit");
        check(stuck.follow(0,0,0,0,6,0,0)==null,"A blocked follower must replan");
        var leases=new TaskRuntime();
        leases.submit("move","navigate",new TaskRuntimeSmoke.Work(),1,100);
        check(!leases.acceptsInput(1),"Queued input cannot move");
        leases.tick(2);
        check(leases.acceptsInput(100) && !leases.acceptsInput(101),"Before-tick lease boundary");
        leases.pause();
        check(!leases.acceptsInput(3),"A paused task cannot steer");
        leases.resume();
        check(leases.acceptsInput(4),"An explicitly resumed task can steer again");
        leases.cancel("move","requested");
        check(!leases.acceptsInput(5),"No action survives cancellation");
        for(int regime=0;regime<4;regime++) {
            Random random=new Random(128+regime);
            for(int i=0;i<6000;i++) rollout(random,regime);
        }
        check(used.equals(EnumSet.allOf(StridePolicy.Action.class)),"Uncovered step option");
    }
}
