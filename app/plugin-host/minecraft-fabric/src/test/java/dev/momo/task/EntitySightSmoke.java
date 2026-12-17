package dev.momo.task;

import java.util.List;

/** No world, network or timed sleeps. Model a server reusing an integer ID. */
public final class EntitySightSmoke {
    private static void check(boolean ok) {
        if (!ok) throw new AssertionError("Entity binding must survive queuing but not replacement");
    }

    private static void rejects(String reason, Runnable action) {
        try {
            action.run();
            throw new AssertionError("Expected " + reason);
        } catch (TaskRuntime.Rejected e) {
            check(e.reason.equals(reason));
        }
    }

    public static void main(String[] args) {
        var sight = new EntitySight<String>();
        var first = new String("villager");
        var replacement = new String("villager");
        long view = sight.begin(3);
        sight.remember(7, first);
        var gaze = sight.bind(7, view, 3);
        check(gaze.require(first) == first);
        rejects("target_not_observed", () -> sight.bind(8, view, 3));
        rejects("target_not_observed", () -> sight.bind(7, view, 4));
        rejects("target_lost", () -> gaze.require(null));
        rejects("target_lost", () -> gaze.require("cow"));
        rejects("target_lost", () -> gaze.require(replacement));

        // Pin when materializing the plan. A later sighting must neither
        // invalidate an already accepted plan nor redirect it to the new mob.
        String[] current = {first};
        var next = new TaskPlanSmoke.Work() {
            public void start() { gaze.require(current[0]); super.start(); }
        };
        var wait = new TaskPlanSmoke.Work();
        var plan = new TaskPlan(List.of(new TaskPlan.Node(wait, () -> true, 0, false),
            new TaskPlan.Node(next, () -> true, 0, false)));
        var runtime = new TaskRuntime();
        runtime.submit("deferred", "plan", plan, 0, 1000);
        current[0] = replacement;
        long fresh = sight.begin(3);
        sight.remember(7, replacement);
        rejects("target_not_observed", () -> sight.bind(7, view, 3));
        check(sight.bind(7, fresh, 3).require(replacement) == replacement);
        check(gaze.require(first) == first);
        runtime.tick(1);
        runtime.tick(2);
        runtime.tick(3);
        check(next.starts == 0 && wait.starts == 1);
        check(runtime.snapshot("deferred").state().equals("failed"));
        check(runtime.snapshot("deferred").reason().equals("step_1:target_lost"));
        sight.begin(-1);
        rejects("target_not_observed", () -> sight.bind(7, fresh, 3));
    }
}
