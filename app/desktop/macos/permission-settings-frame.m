#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdio.h>

int main(void) {
  @autoreleasepool {
    NSRunningApplication *settings = [NSRunningApplication
      runningApplicationsWithBundleIdentifier:@"com.apple.systempreferences"].firstObject;
    if (!settings) return 1;
    if (!settings.active) {
      [settings activateWithOptions:0];
      return 1;
    }
    NSArray<NSDictionary *> *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *window in windows) {
      if ([window[(__bridge NSString *)kCGWindowOwnerPID] intValue] != settings.processIdentifier ||
          [window[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
      NSDictionary *bounds = window[(__bridge NSString *)kCGWindowBounds];
      CGRect frame;
      if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &frame) ||
          frame.size.width < 380 || frame.size.height < 250) continue;
      printf("[%.0f,%.0f,%.0f,%.0f]\n",frame.origin.x,frame.origin.y,frame.size.width,frame.size.height);
      return 0;
    }
    return 1;
  }
}
