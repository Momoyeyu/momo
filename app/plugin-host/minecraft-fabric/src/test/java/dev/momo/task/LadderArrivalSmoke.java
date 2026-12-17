package dev.momo.task;

public final class LadderArrivalSmoke {
    public static void main(String[] args) {
        for (int ticks : new int[]{0,7,201}) {
            try {
                new LadderArrival(ticks);
                throw new AssertionError("Invalid ladder duration accepted");
            } catch (IllegalArgumentException expected) {}
        }
        var rung = new LadderArrival(10);
        rung.move(4.5,65.7,-14.8,0,4,66,-15);
        if (!rung.rising() || rung.holding() || rung.forward()<=0) throw new AssertionError("Climb inwards");
        rung.move(4.6,67.4,-14.5,0,4,66,-15);
        if (rung.rising() || rung.holding()) throw new AssertionError("Descend from above");
        for (int i=0;i<7;i++) rung.move(4.5,66.2,-14.5,10,4,66,-15);
        if (rung.settled() || !rung.holding()) throw new AssertionError("Wait for the requested hold");
        rung.move(4.5,66.2,-15.1,0,4,66,-15);
        if (rung.stableTicks()!=0) throw new AssertionError("Neighbouring column cannot count");
        for(int i=0;i<10;i++) rung.move(4.5,66.25,-14.5,0,4,66,-15);
        if (!rung.settled() || rung.expired() || rung.forward()!=0 || rung.sideways()!=0)
            throw new AssertionError("Stable target was missed");
        var stuck = new LadderArrival(8);
        for (int i=0;i<40;i++) stuck.move(4.5,65,-14.3,35,4,66,-15);
        if (!stuck.expired() || stuck.settled()) throw new AssertionError("No unbounded climbing");
    }
}
