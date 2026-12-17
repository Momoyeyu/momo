package dev.momo.task;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.util.Base64;
import net.minecraft.client.texture.NativeImage;

/** The game thread owns capture. Only image memory and validated limits reach the encoder. */
public record ObservationFrame(NativeImage source, ObservationRequest request) implements AutoCloseable {
    public void appendTo(JsonObject result, Gson gson) throws IOException {
        var size = request.size(source.getWidth(), source.getHeight());
        try (var scaled = new NativeImage(size.width(), size.height(), false)) {
            var region = size.center();
            if (region == null) {
                source.resizeSubRectTo(0, 0, source.getWidth(), source.getHeight(), scaled);
            } else {
                source.resizeSubRectTo(region.x(), region.y(), region.width(), region.height(), scaled);
                result.add("frameRegion", gson.toJsonTree(region));
            }
            byte[] png = scaled.getBytes();
            if (png.length > 4_000_000) throw new IllegalStateException("Frame too large");
            result.addProperty("frame", "data:image/png;base64," + Base64.getEncoder().encodeToString(png));
        }
    }

    @Override public void close() { source.close(); }
}
