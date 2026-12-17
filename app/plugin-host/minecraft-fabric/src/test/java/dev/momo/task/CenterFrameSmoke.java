package dev.momo.task;

public final class CenterFrameSmoke {
 private static void rejects(Runnable operation) {
  try { operation.run(); }
  catch (IllegalArgumentException expected) { return; }
  throw new AssertionError("Invalid capture limits accepted");
 }

 public static void main(String[] args) {
  ObservationRequestSmoke.main(args);
  for (double edge : new double[]{0, -1, 769, 0.5, Double.NaN, Double.POSITIVE_INFINITY})
   rejects(() -> CenterFrame.requireEdge(edge));
  rejects(() -> CenterFrame.of(0, 128, 512));
  rejects(() -> CenterFrame.of(128, 16385, 512));
  rejects(() -> CenterFrame.of(640, 480, Integer.MAX_VALUE));
  for (var expected : new CenterFrame[]{
   new CenterFrame(3840, 2160, 960, 540, 1920, 1080, 768, 432),
   new CenterFrame(2160, 3840, 540, 960, 1080, 1920, 432, 768),
   new CenterFrame(101, 53, 25, 13, 50, 26, 50, 26),
   new CenterFrame(1, 1, 0, 0, 1, 1, 1, 1),
   new CenterFrame(1, 16384, 0, 4096, 1, 8192, 1, 768)
  }) {
   var result = CenterFrame.of(expected.sourceWidth(), expected.sourceHeight(), 768);
   if (!result.equals(expected)) throw new AssertionError("Unexpected crop " + result);
  }
  var bounded = CenterFrame.of(1920, 1080, 512);
  if (bounded.encodedWidth() != 512 || bounded.encodedHeight() != 288)
   throw new AssertionError("A smaller request must shrink only the encoded image");
 }
}
