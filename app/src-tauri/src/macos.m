#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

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
