// vdisplay.m — Lightweight macOS offscreen virtual display helper using CGVirtualDisplay
// and one-shot process activation helper via AppKit NSRunningApplication.
// Compiles to a tiny (~55KB) native binary with zero external dependencies:
//   clang -fobjc-arc -O2 -Wall -framework Foundation -framework CoreGraphics -framework AppKit native/vdisplay.m -o runtime/bin/vdisplay
//
// Prints a single JSON line with display geometry to stdout once ready:
//   {"ok":true,"displayId":2,"x":1470,"y":0,"width":1440,"height":900,"scale":2,"serial":1,
//    "hiDPI":true,"wideGamut":true,"colorSpace":"Display P3"}
// `hiDPI` / `wideGamut` are verified against the live WindowServer mode and color space, so the
// owner (src/coordinator.mjs) can detect a degraded display (e.g. display-controller exhaustion).
// Keeps the virtual display alive until SIGTERM/SIGINT or stdin EOF, then destroys it cleanly.
//
// One-shot utility flags:
//   --probe                Check CGVirtualDisplay availability and exit.
//   --activate-pid <pid>   Bring a running macOS app process to the foreground and exit.

#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <AppKit/NSRunningApplication.h>
#import <objc/runtime.h>
#import <errno.h>
#import <limits.h>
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
@property(nonatomic) CGPoint redPrimary;
@property(nonatomic) CGPoint greenPrimary;
@property(nonatomic) CGPoint bluePrimary;
@property(nonatomic) CGPoint whitePoint;
@property(copy, nonatomic) void (^terminationHandler)(id, id);
@end

@interface CGVirtualDisplay : NSObject
@property(readonly, nonatomic) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

static id gDisplay = nil;
static volatile sig_atomic_t gRunning = 1;
static CGDirectDisplayID gDisplayId = 0;
static CGRect gLastBounds;
// Process-lifetime strong references: as locals, ARC may release these sources right after
// dispatch_resume(), silently disabling SIGTERM handling and stdin-EOF teardown a few seconds in.
static dispatch_source_t gSigTermSource = nil;
static dispatch_source_t gSigIntSource = nil;
static dispatch_source_t gStdinSource = nil;

// macOS re-arranges displays whenever one is added, removed, or resized. Report the new origin so
// lease holders never park windows at stale coordinates.
static void emitGeometryIfChanged(void) {
    if (gDisplayId == 0) return;
    CGRect b = CGDisplayBounds(gDisplayId);
    if (b.size.width <= 0 || b.size.height <= 0 || CGRectEqualToRect(b, gLastBounds)) return;
    gLastBounds = b;
    printf("{\"event\":\"geometry\",\"displayId\":%u,\"x\":%.0f,\"y\":%.0f,\"width\":%.0f,\"height\":%.0f}\n",
           (unsigned int)gDisplayId, b.origin.x, b.origin.y, b.size.width, b.size.height);
    fflush(stdout);
}

static void displayReconfigured(CGDirectDisplayID display, CGDisplayChangeSummaryFlags flags, void *userInfo) {
    (void)display;
    (void)userInfo;
    if (flags & kCGDisplayBeginConfigurationFlag) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        emitGeometryIfChanged();
    });
}

static void requestExit(int code) {
    gRunning = 0;
    gDisplay = nil;
    CFRunLoopStop(CFRunLoopGetMain());
    _exit(code);
}

static unsigned int parseUintRange(const char *s, unsigned int minVal, unsigned int maxVal, unsigned int fallback) {
    if (!s || !*s || s[0] == '-' || s[0] == '+' || s[0] == ' ' || s[0] == '\t') return fallback;
    errno = 0;
    char *end = NULL;
    unsigned long v = strtoul(s, &end, 10);
    if (errno != 0 || !end || *end != '\0' || v < minVal || v > maxVal) return fallback;
    return (unsigned int)v;
}

static BOOL parsePositivePid(const char *s, pid_t *outPid) {
    if (!s || !*s || s[0] == '-' || s[0] == '+' || s[0] == ' ' || s[0] == '\t') return NO;
    errno = 0;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (errno != 0 || !end || *end != '\0' || v <= 0 || v > INT_MAX) return NO;
    if (outPid) *outPid = (pid_t)v;
    return YES;
}

static BOOL displayMatchesTargetMode(CGDirectDisplayID displayId, unsigned int logicalWidth, unsigned int logicalHeight, unsigned int scale) {
    CGDisplayModeRef activeMode = CGDisplayCopyDisplayMode(displayId);
    if (!activeMode) return NO;
    size_t lw = CGDisplayModeGetWidth(activeMode);
    size_t lh = CGDisplayModeGetHeight(activeMode);
    size_t pw = CGDisplayModeGetPixelWidth(activeMode);
    size_t ph = CGDisplayModeGetPixelHeight(activeMode);
    CGDisplayModeRelease(activeMode);
    return lw == (size_t)logicalWidth
        && lh == (size_t)logicalHeight
        && pw == (size_t)logicalWidth * scale
        && ph == (size_t)logicalHeight * scale;
}

static void ensureTargetDisplayMode(CGDirectDisplayID displayId, unsigned int logicalWidth, unsigned int logicalHeight, unsigned int scale) {
    if (displayMatchesTargetMode(displayId, logicalWidth, logicalHeight, scale)) return;

    NSDictionary *modeOpts = @{ (__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes: @YES };
    CFArrayRef allModes = CGDisplayCopyAllDisplayModes(displayId, (__bridge CFDictionaryRef)modeOpts);
    if (!allModes) return;

    CFIndex count = CFArrayGetCount(allModes);
    CGDisplayModeRef bestMode = NULL;
    for (CFIndex idx = 0; idx < count; idx++) {
        CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(allModes, idx);
        size_t lw = CGDisplayModeGetWidth(m);
        size_t lh = CGDisplayModeGetHeight(m);
        size_t pw = CGDisplayModeGetPixelWidth(m);
        size_t ph = CGDisplayModeGetPixelHeight(m);
        if (lw == logicalWidth && lh == logicalHeight) {
            if (pw == (size_t)logicalWidth * scale && ph == (size_t)logicalHeight * scale) {
                bestMode = m;
                break;
            }
            if (!bestMode) bestMode = m;
        }
    }
    if (bestMode) {
        CGDisplaySetDisplayMode(displayId, bestMode, NULL);
    }
    CFRelease(allModes);
}

static BOOL isDisplayWideGamut(CGDirectDisplayID displayId) {
    CGColorSpaceRef displaySpace = CGDisplayCopyColorSpace(displayId);
    BOOL wideGamut = (displaySpace && CGColorSpaceIsWideGamutRGB(displaySpace)) ? YES : NO;
    if (displaySpace) CGColorSpaceRelease(displaySpace);
    return wideGamut;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        unsigned int logicalWidth = 1440;
        unsigned int logicalHeight = 900;
        unsigned int scale = 2;
        unsigned int refreshRate = 60;
        unsigned int serialNum = 0x0001;
        NSString *name = @"Stealth Virtual Display";
        BOOL holdStdin = YES;

        for (int i = 1; i < argc; i++) {
            if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) {
                logicalWidth = parseUintRange(argv[++i], 1, 16384, logicalWidth);
            } else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) {
                logicalHeight = parseUintRange(argv[++i], 1, 16384, logicalHeight);
            } else if (strcmp(argv[i], "--scale") == 0 && i + 1 < argc) {
                scale = parseUintRange(argv[++i], 1, 2, scale);
            } else if (strcmp(argv[i], "--refresh") == 0 && i + 1 < argc) {
                refreshRate = parseUintRange(argv[++i], 1, 1000, refreshRate);
            } else if (strcmp(argv[i], "--serial") == 0 && i + 1 < argc) {
                serialNum = parseUintRange(argv[++i], 1, UINT_MAX, serialNum);
            } else if (strcmp(argv[i], "--name") == 0 && i + 1 < argc) {
                NSString *parsedName = [NSString stringWithUTF8String:argv[++i]];
                if (parsedName && parsedName.length > 0) name = parsedName;
            } else if (strcmp(argv[i], "--no-stdin-eof") == 0) {
                holdStdin = NO;
            } else if (strcmp(argv[i], "--probe") == 0) {
                BOOL avail = (NSClassFromString(@"CGVirtualDisplay") != nil);
                printf("{\"ok\":%s,\"available\":%s}\n", avail ? "true" : "false", avail ? "true" : "false");
                fflush(stdout);
                return avail ? 0 : 1;
            } else if (strcmp(argv[i], "--activate-pid") == 0) {
                pid_t targetPid = 0;
                if (i + 1 >= argc || !parsePositivePid(argv[++i], &targetPid)) {
                    printf("{\"ok\":true,\"pid\":0,\"activated\":false}\n");
                    fflush(stdout);
                    return 1;
                }
                NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:targetPid];
                BOOL activated = NO;
                if (app && !app.terminated) {
                    if (app.hidden) {
                        [app unhide];
                    }
                    NSApplicationActivationOptions opts = NSApplicationActivateAllWindows;
                    if (@available(macOS 14.0, *)) {
                        // NSApplicationActivateIgnoringOtherApps is deprecated in macOS 14+.
                    } else {
                        opts |= (NSApplicationActivationOptions)(1u << 1);
                    }
                    activated = [app activateWithOptions:opts];
                }
                printf("{\"ok\":true,\"pid\":%d,\"activated\":%s}\n", (int)targetPid, activated ? "true" : "false");
                fflush(stdout);
                return activated ? 0 : 1;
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
        desc.serialNum = serialNum;
        // Display P3 (D65) chromaticity coordinates so WindowServer exposes wide-gamut P3.
        BOOL requestedWideGamut = NO;
        if ([desc respondsToSelector:@selector(setRedPrimary:)]) {
            desc.redPrimary = CGPointMake(0.680, 0.320);
            desc.greenPrimary = CGPointMake(0.265, 0.690);
            desc.bluePrimary = CGPointMake(0.150, 0.060);
            desc.whitePoint = CGPointMake(0.3127, 0.3290);
            requestedWideGamut = YES;
        }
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

        ensureTargetDisplayMode(display.displayID, logicalWidth, logicalHeight, scale);

        // WindowServer's CGXVirtualDisplayApply waits ~50ms for colorsync.displayservices to return
        // the display's P3 ICC profile; a late reply leaves the display stuck on kCGColorSpaceSRGB.
        // Applying a distinct settings toggle forces a fresh CGXVirtualDisplayApply + ColorSync XPC
        // round-trip in-place on the same displayID without destroying the virtual display.
        if (requestedWideGamut && !isDisplayWideGamut(display.displayID)) {
            CGVirtualDisplaySettings *altSettings = [[settingsCls alloc] init];
            altSettings.hiDPI = settings.hiDPI ? 0 : 1;
            altSettings.modes = @[ mode ];
            for (int retry = 0; retry < 5; retry++) {
                if (retry > 0) usleep(50000);
                (void)[display applySettings:altSettings];
                if (![display applySettings:settings]) {
                    fprintf(stderr, "{\"ok\":false,\"error\":\"Failed to apply CGVirtualDisplaySettings\"}\n");
                    return 4;
                }
                ensureTargetDisplayMode(display.displayID, logicalWidth, logicalHeight, scale);
                if (isDisplayWideGamut(display.displayID)) break;
            }
        }

        gDisplay = display;

        // Give WindowServer a short moment to register display bounds.
        CGRect bounds = CGRectZero;
        for (int attempt = 0; attempt < 20; attempt++) {
            bounds = CGDisplayBounds(display.displayID);
            if (bounds.size.width > 0 && bounds.size.height > 0) break;
            usleep(25000);
        }

        double actualWidth = (double)logicalWidth;
        double actualHeight = (double)logicalHeight;
        unsigned int actualPixelWidth = logicalWidth * scale;
        unsigned int actualPixelHeight = logicalHeight * scale;
        unsigned int actualScale = scale;
        double actualRefresh = (double)refreshRate;

        CGDisplayModeRef activeMode = CGDisplayCopyDisplayMode(display.displayID);
        if (activeMode) {
            size_t lw = CGDisplayModeGetWidth(activeMode);
            size_t lh = CGDisplayModeGetHeight(activeMode);
            size_t pw = CGDisplayModeGetPixelWidth(activeMode);
            size_t ph = CGDisplayModeGetPixelHeight(activeMode);
            double rr = CGDisplayModeGetRefreshRate(activeMode);
            if (lw > 0 && lh > 0) {
                actualWidth = (double)lw;
                actualHeight = (double)lh;
            }
            if (pw > 0 && ph > 0) {
                actualPixelWidth = (unsigned int)pw;
                actualPixelHeight = (unsigned int)ph;
                if (lw > 0 && pw >= lw) {
                    actualScale = (unsigned int)(pw / lw);
                }
            }
            if (rr > 0.0) {
                actualRefresh = rr;
            }
            CGDisplayModeRelease(activeMode);
        }

        // Verify the live mode really is HiDPI and the WindowServer color space is wide-gamut (P3).
        BOOL hiDPIVerified = (scale > 1)
            ? (actualScale >= 2 && actualPixelWidth >= (unsigned int)actualWidth * 2)
            : YES;
        BOOL wideGamut = NO;
        NSString *colorSpaceName = @"unknown";
        CGColorSpaceRef displaySpace = CGDisplayCopyColorSpace(display.displayID);
        if (displaySpace) {
            wideGamut = CGColorSpaceIsWideGamutRGB(displaySpace) ? YES : NO;
            CFStringRef csName = CGColorSpaceCopyName(displaySpace);
            if (csName) {
                colorSpaceName = [(__bridge NSString *)csName copy];
                CFRelease(csName);
            } else {
                colorSpaceName = wideGamut ? @"Display P3" : @"sRGB";
            }
            CGColorSpaceRelease(displaySpace);
        }
        NSData *csJson = [NSJSONSerialization dataWithJSONObject:@[ colorSpaceName ] options:0 error:nil];
        NSString *csArray = csJson ? [[NSString alloc] initWithData:csJson encoding:NSUTF8StringEncoding] : @"[\"unknown\"]";
        NSString *csQuoted = [csArray substringWithRange:NSMakeRange(1, csArray.length - 2)];

        printf(
            "{\"ok\":true,\"displayId\":%u,\"x\":%.0f,\"y\":%.0f,\"width\":%.0f,\"height\":%.0f,\"pixelWidth\":%u,\"pixelHeight\":%u,\"scale\":%u,\"refreshRate\":%.2f,\"serial\":%u,\"hiDPI\":%s,\"wideGamut\":%s,\"colorSpace\":%s}\n",
            (unsigned int)display.displayID,
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.width > 0 ? bounds.size.width : actualWidth,
            bounds.size.height > 0 ? bounds.size.height : actualHeight,
            actualPixelWidth,
            actualPixelHeight,
            actualScale,
            actualRefresh,
            serialNum,
            hiDPIVerified ? "true" : "false",
            wideGamut ? "true" : "false",
            csQuoted.UTF8String
        );
        fflush(stdout);

        gDisplayId = display.displayID;
        gLastBounds = bounds;
        signal(SIGPIPE, SIG_IGN);
        CGDisplayRegisterReconfigurationCallback(displayReconfigured, NULL);

        // Handle SIGTERM / SIGINT cleanly via GCD signal sources.
        signal(SIGTERM, SIG_IGN);
        signal(SIGINT, SIG_IGN);
        gSigTermSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(gSigTermSource, ^{ requestExit(0); });
        dispatch_resume(gSigTermSource);

        gSigIntSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(gSigIntSource, ^{ requestExit(0); });
        dispatch_resume(gSigIntSource);

        // If stdin is a pipe (spawned by the coordinator), exit automatically when the owner dies
        // or closes stdin. This is the only teardown path for a shared display.
        if (holdStdin && !isatty(STDIN_FILENO)) {
            gStdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
            dispatch_source_set_event_handler(gStdinSource, ^{
                char buf[64];
                ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
                if (n <= 0) {
                    requestExit(0);
                }
            });
            dispatch_resume(gStdinSource);
        }

        while (gRunning) {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0, false);
        }

        gDisplay = nil;
    }
    return 0;
}
