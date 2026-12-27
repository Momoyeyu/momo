#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <WebKit/WebKit.h>

// Quartz state queries are thread-safe and never consume or post events.
// No monitoring hook, input permission request, key stream or text capture.
bool momoCanCheckEscape(void) {
    return CGPreflightListenEventAccess();
}

int momoEscapeState(void) {
    const CGEventSourceStateID source = kCGEventSourceStateHIDSystemState;
    if (!CGEventSourceKeyState(source, kVK_Escape)) return 0;
    const CGEventFlags modifiers = kCGEventFlagMaskShift | kCGEventFlagMaskControl |
        kCGEventFlagMaskAlternate | kCGEventFlagMaskCommand | kCGEventFlagMaskSecondaryFn;
    return (CGEventSourceFlagsState(source) & modifiers) ? -1 : 1;
}

// These NSWindow and accessibility operations have no cross-platform Wry API.
// Only the main thread calls this file. Paths come from the signed bundle.
void momoWindowMode(void *handle, bool pet, bool overlay) {
    NSWindow *window = (__bridge NSWindow *)handle;
    for (NSNumber *role in @[@(NSWindowCloseButton), @(NSWindowMiniaturizeButton), @(NSWindowZoomButton)]) {
        [[window standardWindowButton:role.unsignedIntegerValue] setHidden:pet];
    }
    window.level = !pet ? NSNormalWindowLevel : overlay ? NSStatusWindowLevel + 1 : NSFloatingWindowLevel;
    NSWindowCollectionBehavior style = window.collectionBehavior;
    if (pet) {
        style |= NSWindowCollectionBehaviorFullScreenAuxiliary;
        style &= ~NSWindowCollectionBehaviorFullScreenPrimary;
    } else {
        style &= ~NSWindowCollectionBehaviorFullScreenAuxiliary;
        style |= NSWindowCollectionBehaviorFullScreenPrimary;
    }
    window.collectionBehavior = style;
}

void momoRequestAccessibility(void) {
    AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{
        (__bridge id)kAXTrustedCheckOptionPrompt: @YES
    });
}

@interface MomoBundleDrag : NSObject <NSDraggingSource>
@end
@implementation MomoBundleDrag
- (NSDragOperation)draggingSession:(NSDraggingSession *)session
        sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy;
}
@end

void momoDragApplication(void *handle) {
    NSWindow *window = (__bridge NSWindow *)handle;
    NSEvent *event = window.currentEvent;
    NSView *view = window.contentView;
    if (!view || !event || event.window != window || !(NSEvent.pressedMouseButtons & 1)) return;
    NSURL *bundle = NSBundle.mainBundle.bundleURL;
    if (![bundle.pathExtension isEqualToString:@"app"]) return;
    static MomoBundleDrag *source;
    if (!source) source = [MomoBundleDrag new];
    NSImage *image = [NSWorkspace.sharedWorkspace iconForFile:bundle.path];
    NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:bundle];
    [item setDraggingFrame:NSMakeRect(point.x - 24, point.y - 24, 48, 48) contents:image];
    [view beginDraggingSessionWithItems:@[item] event:event source:source];
}

// Capture just the registered game surface. WKWebView renders its own page,
// even when covered by another app. No display access or files are involved.
typedef void (*StageReply)(void *, const unsigned char *, size_t);
void momoStageFrame(void *handle, const double *area, void *context, StageReply reply) {
    WKWebView *view = (__bridge WKWebView *)handle;
    CGSize size = view.bounds.size;
    CGRect rect = CGRectIntersection(view.bounds, CGRectMake(
        area[0] * size.width, area[1] * size.height, area[2] * size.width, area[3] * size.height));
    // Only a landscape game surface can be a home texture. This also bounds
    // the output height when WKWebView applies the requested snapshot width.
    if (CGRectIsEmpty(rect) || rect.size.height > rect.size.width || !view.window || view.hidden) {
        reply(context, NULL, 0);
        return;
    }

    WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
    config.rect = rect;
    config.snapshotWidth = @(MIN(rect.size.width, 1280) / MAX(view.window.backingScaleFactor, 1));
    [view takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
        CGImageRef frame = error ? NULL : [image CGImageForProposedRect:NULL context:nil hints:nil];
        if (!frame) {
            reply(context, NULL, 0);
            return;
        }
        CGImageRetain(frame);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            @autoreleasepool {
                NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:frame];
                CGImageRelease(frame);
                NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                reply(context, png.bytes, png.length);
            }
        });
    }];
}
