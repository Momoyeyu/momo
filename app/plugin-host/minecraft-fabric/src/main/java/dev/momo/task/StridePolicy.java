package dev.momo.task;

import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/** Offline discounted policy for a clear, level approach. The model has no client access. */
final class StridePolicy {
    enum Action { COAST, WALK, SPRINT, DIAGONAL, SIDE }
    private static final double[] FAR = {1.8, 2, 2.25, 2.5, 3, 4, 6, 10, 14};
    private static final int SIZE = (33 + FAR.length)*19*11;
    private static final String DIGEST = "956bd0e3d81cf4a75ac122b24e188d2ef0a994c09133aa0cfa81f29d67e2a268";
    private static final byte[] POLICY = load();

    static boolean available() { return POLICY != null; }

    private static byte[] load() {
        try (var in = StridePolicy.class.getResourceAsStream("/momo/stride-q1.txt")) {
            return decode(in);
        } catch (IOException error) {
            System.getLogger("momo-minecraft").log(System.Logger.Level.WARNING,
                "Local stride policy unavailable. Keeping the path planner.");
            return null;
        }
    }

    static byte[] decode(InputStream in) throws IOException {
        if (in == null) throw new IOException("Missing stride policy");
        byte[] bytes = in.readNBytes(SIZE + 1);
        try {
            var hash=HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
            if (bytes.length != SIZE || !DIGEST.equals(hash)) throw new IOException("Unverified stride policy");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
        return bytes;
    }

    static int index(double distance, double speed, double angle) {
        int row = Math.clamp(Math.round(distance * 20), 0, 32);
        if (row == 32) {
            double lower = 1.6;
            for (double upper : FAR) {
                if (distance <= (lower+upper)*.5) break;
                row++;
                lower = upper;
            }
        }
        int velocity = Math.clamp(Math.round(speed * 40) + 4L, 0, 18);
        int residual = Math.clamp(Math.round(Math.abs(angle)/10), 0, 10);
        return (row*19+velocity)*11+residual;
    }

    static Action decide(double distance, double speed, double angle) {
        if (POLICY == null || !Double.isFinite(distance) || !Double.isFinite(speed) ||
            !Double.isFinite(angle) || distance < 0 || distance > 14 || Math.abs(angle) > 89.5)
            return Action.COAST;
        return switch (POLICY[index(distance,speed,angle)]) {
            case '1' -> Action.WALK;
            case '2' -> Action.SPRINT;
            case '3' -> Action.DIAGONAL;
            case '4' -> Action.SIDE;
            default -> Action.COAST;
        };
    }
}
