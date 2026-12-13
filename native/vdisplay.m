// vdisplay.m — Lightweight macOS offscreen virtual display helper using CGVirtualDisplay.
// Compiles to a tiny (~50KB) native binary with zero external dependencies:
//   clang -fobjc-arc -O2 -Wall -framework Foundation -framework CoreGraphics native/vdisplay.m -o runtime/bin/vdisplay
//
// Prints a single JSON line with display geometry to stdout once ready:
//   {"ok":true,"displayId":2,"x":1470,"y":0,"width":1440,"height":900,"scale":2}
// Keeps the virtual display alive until SIGTERM/SIGINT or stdin EOF, then destroys it cleanly.

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <objc/runtime.h>
#import <signal.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

@interface CGVirtualDisplayMode : NSObject
@property(readonly, nonatomic) CGFloat refreshRate;
@property(readonly, nonatomic) NSUInteger width;
@property(readonly, nonatomic) NSUInteger height;
- (instancetype)initWithWidth:(NSUInteger)width
                       height:(NSUInteger)height
                  refreshRate:(CGFloat)refreshRate;
@end

@interface CGVirtualDisplaySettings : NSObject
@property(nonatomic) unsigned int hiDPI;
@property(retain, nonatomic) NSArray<CGVirtualDisplayMode *> *modes;
@end

@interface CGVirtualDisplayDescriptor : NSObject
@property(retain, nonatomic) dispatch_queue_t queue;
@property(retain, nonatomic) NSString *name;
@property(nonatomic) unsigned int maxPixelsWide;
@property(nonatomic) unsigned int maxPixelsHigh;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) unsigned int productID;
@property(nonatomic) unsigned int vendorID;
@property(nonatomic) unsigned int serialNum;
@property(copy, nonatomic) void (^terminationHandler)(id, id);
@end

@interface CGVirtualDisplay : NSObject
@property(readonly, nonatomic) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

static id gDisplay = nil;
static volatile sig_atomic_t gRunning = 1;

static void requestExit(int code) {
    gRunning = 0;
    gDisplay = nil;
    CFRunLoopStop(CFRunLoopGetMain());
    _exit(code);
}

static unsigned int parseUintArg(const char *s, unsigned int fallback) {
    if (!s || !*s) return fallback;
    char *end = NULL;
    unsigned long v = strtoul(s, &end, 10);
    if (!end || *end != '\0' || v == 0 || v > 16384) return fallback;
    return (unsigned int)v;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        unsigned int logicalWidth = 1440;
        unsigned int logicalHeight = 900;
        unsigned int scale = 2;
        unsigned int refreshRate = 60;
        NSString *name = @"Stealth Virtual Display";
        BOOL holdStdin = YES;

        for (int i = 1; i < argc; i++) {
            if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
                logicalWidth = parseUintArg(argv[++i], logicalWidth);
            } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
                logicalHeight = parseUintArg(argv[++i], logicalHeight);
            } else if (strcmp(argv[i], "--scale") == 0 && i + 1 < argc) {
                scale = parseUintArg(argv[++i], scale);
                if (scale > 2) scale = 2;
            } else if (strcmp(argv[i], "--refresh") == 0 && i + 1 < argc) {
                refreshRate = parseUintArg(argv[++i], refreshRate);
            } else if (strcmp(argv[i], "--name") == 0 && i + 1 < argc) {
                name = [NSString stringWithUTF8String:argv[++i]];
            } else if (strcmp(argv[i], "--no-stdin-eof") == 0) {
                holdStdin = NO;
            } else if (strcmp(argv[i], "--probe") == 0) {
                BOOL avail = (NSClassFromString(@"CGVirtualDisplay") != nil);
                printf("{\"ok\":%s,\"available\":%s}\n", avail ? "true" : "false", avail ? "true" : "false");
                fflush(stdout);
                return avail ? 0 : 1;
            }
        }

        Class descCls = NSClassFromString(@"CGVirtualDisplayDescriptor");
        Class displayCls = NSClassFromString(@"CGVirtualDisplay");
        Class settingsCls = NSClassFromString(@"CGVirtualDisplaySettings");
        Class modeCls = NSClassFromString(@"CGVirtualDisplayMode");
        if (!descCls || !displayCls || !settingsCls || !modeCls) {
            fprintf(stderr, "{\"ok\":false,\"error\":\"CGVirtualDisplay API unavailable\"}\n");
            return 2;
        }

        CGVirtualDisplayDescriptor *desc = [[descCls alloc] init];
        desc.queue = dispatch_get_main_queue();
        desc.name = name;
        desc.maxPixelsWide = logicalWidth * scale;
        desc.maxPixelsHigh = logicalHeight * scale;
        // ~24" 16:10 display physical dimensions in mm (matches typical desktop DPI)
        desc.sizeInMillimeters = CGSizeMake(518.0, 324.0);
        desc.productID = 0x1234;
        desc.vendorID = 0x3456;
        desc.serialNum = 0x0001;
        desc.terminationHandler = ^(id disp, id err) {
            (void)disp;
            (void)err;
            requestExit(0);
        };

        CGVirtualDisplay *display = [[displayCls alloc] initWithDescriptor:desc];
        if (!display || display.displayID == 0) {
            fprintf(stderr, "{\"ok\":false,\"error\":\"Failed to create CGVirtualDisplay\"}\n");
            return 3;
        }

        CGVirtualDisplayMode *mode = [[modeCls alloc] initWithWidth:logicalWidth
                                                             height:logicalHeight
                                                        refreshRate:(CGFloat)refreshRate];
        CGVirtualDisplaySettings *settings = [[settingsCls alloc] init];
        settings.hiDPI = (scale > 1) ? 1 : 0;
        settings.modes = @[ mode ];

        if (![display applySettings:settings]) {
            fprintf(stderr, "{\"ok\":false,\"error\":\"Failed to apply CGVirtualDisplaySettings\"}\n");
            return 4;
        }

        // Explicitly select the exact logical resolution (with HiDPI pixel doubling when scale > 1).
        NSDictionary *modeOpts = @{ (__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes: @YES };
        CFArrayRef allModes = CGDisplayCopyAllDisplayModes(display.displayID, (__bridge CFDictionaryRef)modeOpts);
        if (allModes) {
            CFIndex count = CFArrayGetCount(allModes);
            CGDisplayModeRef bestMode = NULL;
            for (CFIndex idx = 0; idx < count; idx++) {
                CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(allModes, idx);
                size_t lw = CGDisplayModeGetWidth(m);
                size_t lh = CGDisplayModeGetHeight(m);
                size_t pw = CGDisplayModeGetPixelWidth(m);
                size_t ph = CGDisplayModeGetPixelHeight(m);
                if (lw == logicalWidth && lh == logicalHeight) {
                    if (pw == logicalWidth * scale && ph == logicalHeight * scale) {
                        bestMode = m;
                        break;
                    }
                    if (!bestMode) bestMode = m;
                }
            }
            if (bestMode) {
                CGDisplaySetDisplayMode(display.displayID, bestMode, NULL);
            }
            CFRelease(allModes);
        }

        gDisplay = display;

        // Give WindowServer a short moment to register display bounds.
        CGRect bounds = CGRectZero;
        for (int attempt = 0; attempt < 20; attempt++) {
            bounds = CGDisplayBounds(display.displayID);
            if (bounds.size.width > 0 && bounds.size.height > 0) break;
            usleep(25000);
        }

        printf(
            "{\"ok\":true,\"displayId\":%u,\"x\":%.0f,\"y\":%.0f,\"width\":%.0f,\"height\":%.0f,\"scale\":%u}\n",
            (unsigned int)display.displayID,
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.width > 0 ? bounds.size.width : (double)logicalWidth,
            bounds.size.height > 0 ? bounds.size.height : (double)logicalHeight,
            scale
        );
        fflush(stdout);

        // Handle SIGTERM / SIGINT cleanly via GCD signal sources.
        signal(SIGTERM, SIG_IGN);
        signal(SIGINT, SIG_IGN);
        dispatch_source_t sigTerm = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(sigTerm, ^{ requestExit(0); });
        dispatch_resume(sigTerm);

        dispatch_source_t sigInt = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(sigInt, ^{ requestExit(0); });
        dispatch_resume(sigInt);

        // If stdin is a pipe (spawned by daemon), exit automatically when parent dies / closes stdin.
        dispatch_source_t stdinSource = nil;
        if (holdStdin && !isatty(STDIN_FILENO)) {
            stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
            dispatch_source_set_event_handler(stdinSource, ^{
                char buf[64];
                ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
                if (n <= 0) {
                    requestExit(0);
                }
            });
            dispatch_resume(stdinSource);
        }

        while (gRunning) {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0, false);
        }

        (void)stdinSource;
        (void)sigTerm;
        (void)sigInt;
        gDisplay = nil;
    }
    return 0;
}
