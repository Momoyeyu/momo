package dev.momo.task;

/** Source coordinates remain in framebuffer pixels. Never enlarge a small crop. */
public record CenterFrame(int sourceWidth, int sourceHeight, int x, int y,
                          int width, int height, int encodedWidth, int encodedHeight) {
 public static final int MAX_EDGE = 768;
 private static final int MAX_SOURCE_EDGE = 16384;

 public static int requireEdge(double value) {
  if (!Double.isFinite(value) || value != Math.rint(value) || value < 1 || value > MAX_EDGE)
   throw new IllegalArgumentException("Invalid center frame limit");
  return (int)value;
 }

 public static CenterFrame of(int sourceWidth, int sourceHeight, int maxEdge) {
  requireEdge(maxEdge);
  if (sourceWidth < 1 || sourceHeight < 1 || sourceWidth > MAX_SOURCE_EDGE || sourceHeight > MAX_SOURCE_EDGE)
   throw new IllegalArgumentException("Invalid framebuffer dimensions");
  int width = Math.max(1, sourceWidth / 2), height = Math.max(1, sourceHeight / 2);
  int longest = Math.max(width, height), edge = Math.min(longest, maxEdge);
  return new CenterFrame(sourceWidth, sourceHeight, (sourceWidth - width) / 2, (sourceHeight - height) / 2,
                         width, height, Math.max(1, width * edge / longest), Math.max(1, height * edge / longest));
 }
}
