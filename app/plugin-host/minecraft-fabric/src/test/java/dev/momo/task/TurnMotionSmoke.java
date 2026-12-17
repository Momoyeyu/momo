package dev.momo.task;

import java.io.ByteArrayInputStream;
import java.io.IOException;

public final class TurnMotionSmoke {
    private static void check(boolean ok, String reason) {
        if (!ok) throw new AssertionError(reason);
    }

    private static void rejectWeights(byte[] payload) {
        try {
            TurnPolicy.decode(payload == null ? null : new ByteArrayInputStream(payload));
        } catch (IOException expected) {
            return;
        }
        throw new AssertionError("Accepted missing or corrupted weights");
    }

    private static void turns(ViewMotion.Mode mode) {
        for (double target : new double[]{-180.,-160.,-80.,-40.,-4.,-.2,0,.1,3.5,4.,33.,80.,179.,361.}) {
            float yaw=359f, pitch=0f;
            var turn = new ViewMotion(mode);
            double previous=Double.POSITIVE_INFINITY;
            for (int n=0; n<40; n++) {
                var step=turn.next(yaw,pitch,359.+target,0.,false);
                double error=Math.abs(ViewMotion.wrap(359.+target-step.yaw()));
                check(error<=previous+1e-4,"Turn changed direction");
                check(Math.abs(step.yaw()-yaw)<=18.001 && Math.abs(step.pitch()-pitch)<=14.001,
                      "Step exceeded its bound");
                check(step.pitch()==0,"Pitch overshoot");
                if(mode!=ViewMotion.Mode.AUTO)check(!step.learned(),"Model drove a diagnostic turn");
                previous=error;
                yaw=step.yaw();
                pitch=step.pitch();
            }
            check(previous<.076 && Math.abs(pitch)<.076, "Unsettled target "+target+" "+mode);
            if (mode!=ViewMotion.Mode.SMOOTH && Math.abs(target)>=4 && Math.abs(target)<=80)
                check(turn.modelTicks()>0, "The policy was not evaluated");
            if (mode==ViewMotion.Mode.SHADOW && turn.modelTicks()>0)
                check(turn.comparing() && turn.meanShadowDifference()>0,"Missing shadow comparison");
        }
    }

    private static void guards() {
        check(TurnPolicy.available(),"Verified weights missing from the package");
        rejectWeights(null);rejectWeights(new byte[4]);rejectWeights(new byte[8193]);
        var model = new TurnPolicy();
        model.predict(45,30,false);
        check(Math.abs(model.yaw(4)-.347614418)<1e-6 && Math.abs(model.pitch(7)-.805901472)<1e-6,
              "Unexpected layer layout");
        model.predict(45,30,true);
        check(Math.abs(model.yaw(4)-.329412969)<1e-6 && Math.abs(model.pitch(7)-.716593913)<1e-6,
              "Walking input lost");
        check(model.yaw(20)==1 && model.pitch(20)==1,"Unnormalized profile");
        var turn = new ViewMotion(ViewMotion.Mode.AUTO);
        check(turn.next(0,0,40,10,false).learned(),"Eligible local turn unused");
        var budget = new ViewMotion.Budget();
        long now=System.nanoTime();
        budget.record(now,now+1_100_000L);
        check(budget.available(now+2_000_000L),"A single late prediction disabled the model");
        budget.record(now+2_000_000L,now+3_100_000L);
        var next=new ViewMotion(ViewMotion.Mode.AUTO,budget);
        check(!next.next(0,0,40,0,false).learned(),"A new skill bypassed the cooldown");
        check(budget.available(now+31_000_000_000L),"Cooldown never recovered");
        check(next.next(0,0,-40,0,true).learned(),"No inference after cooldown");
        turn.reset();
        check(!turn.next(0,0,81,0,false).learned(),"Out-of-range policy extrapolation");
        check(turn.next(0,0,-35,0,false).yaw()<0,"Moved toward a replaced target");
        check(turn.next(179,0,-179,200,false).pitch()<=14.001,"Invalid pitch");
        try { turn.next(Float.NaN,0,0,0,false);throw new AssertionError("NaN accepted"); }
        catch(IllegalArgumentException expected) {}
    }

    private static void movement() {
        var precise=new ViewMotion(ViewMotion.Mode.AUTO);
        check(precise.next(44.96f,0,45,0,false).yaw()==45,"A sub-degree miss can change the placement face");
        for(boolean walk:new boolean[]{false,true}) {
            var controller=new ViewMotion(ViewMotion.Mode.AUTO);
            float yaw=0,pitch=0;
            for(int i=0;i<23;i++){
                var step=controller.next(yaw,pitch,45,-30,walk);
                check(step.yaw()>=yaw && step.yaw()<=45.001 && step.pitch()<=pitch &&
                        step.pitch()>=-30.001,"Diagonal overshoot");
                yaw=step.yaw();pitch=step.pitch();
            }
            check(Math.abs(yaw-45)<.076&&Math.abs(pitch+30)<.076,"Both axes should settle");
            check(controller.predictions()==1,"Static turns should reuse one prediction");
            for(int i=0;i<21;i++){
                var step=controller.next(yaw,pitch,45+6*i,-30,walk);
                check(step.yaw()>=yaw,"Fell behind after a target change");
                yaw=step.yaw();pitch=step.pitch();
            }
            check(Math.abs(yaw-165)<9,"A moving target restarted the first step forever");
        }
    }

    private static void presentation() {
        var frames = new TurnFrames();
        Object first=new Object(),second=new Object();
        frames.publish(first,1,10,179,2,-179,6,1);
        var pose=frames.sample(1,10,-179,6,.5f,11);
        check(Math.abs(pose.yaw())==180 && pose.pitch()==4,"Frame crossed the long way round");
        check(frames.sample(1,10,-179,6,.2f,13).equals(pose),"A second camera pass rewound the view");
        check(frames.sample(1,10,-178,6,.7f,14)==null&&!frames.active(),"Physical input did not win");
        frames.publish(first,1,11,0,0,18,14,20);
        frames.publish(second,1,11,0,0,5,4,21);
        frames.clear(first);
        check(frames.sample(1,11,5,4,.5f,22).yaw()==2.5f,"Old owner cleared new turn");
        check(frames.sample(1,12,5,4,.5f,24)==null,"Old tick replayed");
        frames.publish(second,1,12,0,0,5,4,27);
        check(frames.sample(2,12,5,4,.2f,30)==null,"Player changed");
        frames.publish(second,1,12,0,0,5,4,27);
        check(frames.sample(1,12,5,4,.5f,100_000_100L)==null,"Stale frame");
        RouteView route=new RouteView();
        route.start(45,0);
        route.track(1,-1,45,0,45,false,0);
        for(int age=0;age<3;age++){
            route.track(1,age,225,0,45,true,age);
            var braking=TurnFrames.CURRENT.sample(1,age,225,0,1,age+1L);
            check(braking!=null&&braking.yaw()==45, "Countersteer rotated the view");
        }
        route.track(1,3,225,0,225,true,3);
        var reversal=TurnFrames.CURRENT.sample(1,3,225,0,1,4L);
        check(Math.abs(reversal.yaw()-45)==18, "A true U-turn must be bounded and make progress");
        check(route.handoff(1,3,5).equals(reversal),"Handoff lost the last displayed pose");
        check(route.handoff(2,3,5)==null&&route.handoff(1,5,5)==null,"Stale route handoff");
        TurnFrames.CURRENT.reset();
        check(route.handoff(1,3,5)==null,"A hidden camera must not rotate the player at handoff");
        route.stop();
        check(!TurnFrames.CURRENT.active()&&route.handoff(1,3,5)==null,"Route left an active frame");
    }

    private static void follow() {
        var spacing = new FollowSpacing();
        check(spacing.approach(16,false),"Did not start following");
        check(!spacing.approach(9.46,true),"Kept walking into a fence");
        for(int i=0;i<30;i++)check(!spacing.approach(i%2==0?8.9:9.67,false),"Oscillating near boundary");
        check(spacing.face(55,35)&&spacing.face(13,35)&&!spacing.face(2,35),"Nearby gaze flicker");
        check(spacing.approach(13,false)&&!spacing.face(80,35),"Failed to give movement priority");
        for(int n=0;n<4;n++)check(spacing.approach(10,false),"Motion stutter");
        check(!spacing.approach(10,false),"Kept trying to walk through an obstacle");
        spacing.reset();
        check(!spacing.approach(10,false),"Resume inherited movement");
    }

    public static void main(String[] args) {
        guards();
        for (var mode : ViewMotion.Mode.values()) turns(mode);
        movement();
        presentation();
        follow();
        System.out.println("PASS local turn, timing, shadow, camera ownership and follow spacing");
    }
}
