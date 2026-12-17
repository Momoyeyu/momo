package dev.momo.task;

import java.lang.ref.WeakReference;
import java.util.HashMap;
import java.util.Map;

/**
 * The entity ID in a sighting is a lookup key, not an identity. A server can
 * reuse it while a plan is waiting. All methods run on the game thread.
 * Weak references avoid keeping an unloaded world alive for queued work.
 */
public final class EntitySight<T> {
    public static final int LIMIT = 24;
    private final Map<Integer, Pin<T>> seen = new HashMap<>();
    private long serial;
    private long revision;

    public long begin(long controlRevision) {
        seen.clear();
        revision = controlRevision;
        return ++serial;
    }

    public void remember(int id, T entity) {
        if (seen.size() >= LIMIT || seen.putIfAbsent(id, new Pin<>(entity)) != null)
            throw new IllegalArgumentException("Invalid entity sighting");
    }

    public Pin<T> bind(int id, long view, long controlRevision) {
        var target = seen.get(id);
        if (serial != view || revision != controlRevision || target == null)
            throw new TaskRuntime.Rejected("target_not_observed");
        return target;
    }

    public static final class Pin<T> {
        private final WeakReference<T> observed;

        public Pin(T entity) {
            observed = new WeakReference<>(entity);
        }

        public T require(T current) {
            if (current == null || current != observed.get())
                throw new TaskRuntime.Rejected("target_lost");
            return current;
        }
    }
}
