package dev.momo.task;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

/**
 * A single prediction supplies a short turn profile along each axis. A profile
 * is a fraction of the current target angle, never an input event or a goal.
 * Matrix layout is row-major: 5 inputs, 12 tanh units, 2 x 20 logits.
 */
final class TurnPolicy {
    static final int HORIZON = 20;
    private static final int HIDDEN = 12;
    private static final int OUTPUTS = 2 * HORIZON;
    private static final int OUTPUT_OFFSET = 6 * HIDDEN;
    private static final int BIAS_OFFSET = OUTPUT_OFFSET + HIDDEN * OUTPUTS;
    private static final int COUNT = BIAS_OFFSET + OUTPUTS;
    private static final String SHA256 =
        "d5d29132aeea55e8446464e73eb95f595791d8502c91a9cd5d5142a25cc0ee5b";
    private static final float[] WEIGHTS = load();

    private final double[] input = new double[5];
    private final double[] hidden = new double[HIDDEN];
    private final double[] progress = new double[OUTPUTS];

    static boolean available() { return WEIGHTS != null; }

    private static float[] load() {
        try (var in = TurnPolicy.class.getResourceAsStream("/momo/turn-pose-v1.txt")) {
            return decode(in);
        } catch (IOException | IllegalArgumentException error) {
            System.getLogger("momo-minecraft").log(System.Logger.Level.WARNING,
                "Local turn profile unavailable, using smooth turns");
            return null;
        }
    }

    static float[] decode(InputStream stream) throws IOException {
        if (stream == null) throw new IOException("Missing turn profile");
        byte[] raw = stream.readNBytes(8193);
        if (raw.length > 8192) throw new IOException("Oversized turn profile");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(raw);
            if (!SHA256.equals(HexFormat.of().formatHex(digest)))
                throw new IOException("Turn profile failed verification");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
        String[] values = new String(raw, StandardCharsets.US_ASCII).trim().split("\\s+");
        if (values.length != COUNT) throw new IOException("Wrong turn profile shape");
        float[] result = new float[COUNT];
        for (int i=0; i<COUNT; i++) {
            result[i] = Float.parseFloat(values[i]);
            if (!Float.isFinite(result[i])) throw new IOException("Invalid turn weight");
        }
        return result;
    }

    void predict(double yaw, double pitch, boolean walking) {
        double distance = Math.hypot(yaw, pitch);
        input[0] = Math.sqrt(distance) / 9;
        input[1] = Math.abs(yaw) / 60;
        input[2] = Math.abs(pitch) / 45;
        input[3] = walking ? 1 : 0;
        input[4] = Math.abs(pitch) / Math.max(1, distance);
        int offset = 0;
        for (int i=0; i<HIDDEN; i++) {
            double sum = WEIGHTS[HIDDEN * input.length + i];
            for (double value : input) sum += value * WEIGHTS[offset++];
            hidden[i] = Math.tanh(sum);
        }
        offset = OUTPUT_OFFSET;
        for (int i=0; i<OUTPUTS; i++) {
            double sum = WEIGHTS[BIAS_OFFSET+i];
            for (double value : hidden) sum += value * WEIGHTS[offset++];
            progress[i] = sum;
        }
        accumulate(0);
        accumulate(HORIZON);
    }

    private void accumulate(int first) {
        // Separate softmaxes guarantee monotone approach and a shared endpoint.
        double max = Double.NEGATIVE_INFINITY;
        for (int i=first; i<first+HORIZON; i++) max = Math.max(max,progress[i]);
        double total = 0;
        for (int i=first; i<first+HORIZON; i++) {
            total += Math.exp(progress[i] - max);
            progress[i] = total;
        }
        for (int i=first; i<first+HORIZON; i++) progress[i] /= total;
    }

    double yaw(int tick) { return progress[Math.min(tick,HORIZON)-1]; }
    double pitch(int tick) { return progress[HORIZON + Math.min(tick,HORIZON)-1]; }
}
