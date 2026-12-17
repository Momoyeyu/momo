package dev.momo.task;

/**
 * Draw the last owned turn between game ticks. Never change the player's
 * rotation here. Physics, hit tests and server packets remain authoritative.
 * Both tick and render callbacks run on the client thread.
 */
public final class TurnFrames {
    public static final TurnFrames CURRENT = new TurnFrames();
    public record Pose(float yaw, float pitch) {}

    private Object owner;
    private int player, tick;
    private float fromYaw, fromPitch, toYaw, toPitch, fraction;
    private float expectedYaw, expectedPitch;
    private long started;
    private Pose displayed;
    private int displayedAt;
    private long displayedTime;

    void publish(Object token, int playerId, int age, float beforeYaw, float beforePitch,
                 float afterYaw, float afterPitch, long now) {
        route(token, playerId, age, beforeYaw, beforePitch, afterYaw, afterPitch, afterYaw, afterPitch, now);
    }

    void route(Object token, int playerId, int age, float beforeYaw, float beforePitch,
               float afterYaw, float afterPitch, float actualYaw, float actualPitch, long now) {
        if (beforeYaw == afterYaw && beforePitch == afterPitch &&
            actualYaw == afterYaw && actualPitch == afterPitch) {
            clear(token);
            return;
        }
        if (owner != token || player != playerId || age < tick || age > tick+1) displayed=null;
        expectedYaw = actualYaw;
        expectedPitch = actualPitch;
        owner = token;
        player = playerId;
        tick = age;
        fromYaw = beforeYaw;
        fromPitch = beforePitch;
        toYaw = afterYaw;
        toPitch = afterPitch;
        fraction = 0;
        started = now;
    }

    void clear(Object token) {
        if (owner == token) reset();
    }

    public void reset() { owner = null; displayed = null; }

    Pose lastShown(Object token, int playerId, int age, long now) {
        if (owner != token || player != playerId || displayed == null ||
            age < displayedAt || age > displayedAt+1 ||
            now < displayedTime || now-displayedTime > 100_000_000L) return null;
        return displayed;
    }
    public boolean active() { return owner != null; }

    public Pose sample(int playerId, int age, float yaw, float pitch, float progress, long now) {
        if (owner == null) return null;
        if (player != playerId || tick != age || yaw != expectedYaw || pitch != expectedPitch ||
            !Float.isFinite(progress) || now < started || now - started > 100_000_000L) {
            reset();
            return null;
        }
        // Repeated camera passes or a pause must not rewind the rendered view.
        fraction = Math.clamp(progress, fraction, 1f);
        float dx = (float) ViewMotion.wrap(toYaw - fromYaw);
        displayedAt = age;
        displayedTime = now;
        displayed = new Pose(toYaw - dx * (1 - fraction), fromPitch + fraction * (toPitch - fromPitch));
        return displayed;
    }
}
