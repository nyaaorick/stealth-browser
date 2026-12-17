// engine-guard.m — Native macOS lifecycle, policy, lock, and backup helper for StealthBrowser.
// Compiles to a lightweight arm64 binary with zero external dependencies:
//   xcrun clang -arch arm64 -mmacosx-version-min=13.0 -fobjc-arc -O2 -Wall \
//     -framework Foundation -framework CoreFoundation native/engine-guard.m -o runtime/bin/engine-guard
//
// Subcommands:
//   --check-policy
//   --proc-info <pid>
//   --tree-mem <pid> [<pid> ...]   (physical footprint + RSS of each process tree, one snapshot)
//   --flock <lockPath> [--timeout-ms <ms>]
//   --watchdog --daemon-pid <pid> --browser-pid <pid> --browser-exe <path> --browser-start-sec <sec>
//              [--browser-pgid <pgid>] [--journal <path>]
//   (The watchdog never touches virtual displays: shared displays belong to src/coordinator.mjs.)
//   --exclude-backup <path>

#import <CoreFoundation/CoreFoundation.h>
#import <Foundation/Foundation.h>
#import <errno.h>
#import <fcntl.h>
#import <libproc.h>
#import <limits.h>
#import <signal.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <sys/event.h>
#import <sys/file.h>
#import <sys/proc.h>
#import <sys/proc_info.h>
#import <sys/resource.h>
#import <sys/stat.h>
#import <sys/time.h>
#import <time.h>
#import <unistd.h>

static void emitJSON(NSDictionary *dict, FILE *stream) {
    if (!dict) return;
    NSError *err = nil;
    NSJSONWritingOptions opts = 0;
    if (@available(macOS 10.15, *)) {
        opts |= NSJSONWritingWithoutEscapingSlashes;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:dict options:opts error:&err];
    if (data && data.length > 0) {
        fwrite(data.bytes, 1, data.length, stream);
        fputc('\n', stream);
        fflush(stream);
    } else {
        fprintf(stream, "{\"ok\":false,\"error\":\"JSON serialization failed\"}\n");
        fflush(stream);
    }
}

static void emitErrorJSON(NSString *message, FILE *stream) {
    emitJSON(@{
        @"ok": @NO,
        @"error": message ?: @"Unknown error",
    }, stream);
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

static BOOL parseUint64(const char *s, uint64_t *outVal) {
    if (!s || !*s || s[0] == '-' || s[0] == '+' || s[0] == ' ' || s[0] == '\t') return NO;
    errno = 0;
    char *end = NULL;
    unsigned long long v = strtoull(s, &end, 10);
    if (errno != 0 || !end || *end != '\0') return NO;
    if (outVal) *outVal = (uint64_t)v;
    return YES;
}

static uint64_t monotonicNowMs(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static void sleepMs(uint64_t ms) {
    if (ms == 0) return;
    struct timespec req;
    req.tv_sec = (time_t)(ms / 1000ULL);
    req.tv_nsec = (long)((ms % 1000ULL) * 1000000ULL);
    nanosleep(&req, NULL);
}

static NSString *canonicalPath(NSString *rawPath) {
    if (!rawPath || rawPath.length == 0) return nil;
    NSString *trimmed = [rawPath stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) return nil;
    char resolved[PATH_MAX];
    if (realpath(trimmed.fileSystemRepresentation, resolved) != NULL) {
        return [NSString stringWithUTF8String:resolved];
    }
    return [trimmed stringByStandardizingPath];
}

static NSString *bundleRootPrefixForExe(NSString *exePath) {
    if (!exePath || exePath.length == 0) return nil;
    NSRange r = [exePath rangeOfString:@".app/Contents/MacOS/"];
    if (r.location == NSNotFound) {
        r = [exePath rangeOfString:@".app/Contents/"];
    }
    if (r.location == NSNotFound) return nil;
    return [exePath substringToIndex:(r.location + 5)];
}

static BOOL pathBelongsToBundleOrExe(NSString *candidatePath, NSString *targetExe, NSString *bundlePrefix) {
    if (!candidatePath || candidatePath.length == 0) return NO;
    NSString *normCandidate = canonicalPath(candidatePath);
    if (!normCandidate) return NO;
    if (targetExe && [normCandidate isEqualToString:targetExe]) return YES;
    if (bundlePrefix && bundlePrefix.length > 0 && [normCandidate hasPrefix:bundlePrefix]) return YES;
    return NO;
}

static BOOL getProcessBsdInfo(pid_t pid, struct proc_bsdinfo *outInfo, NSString **outExePath) {
    if (pid <= 0) return NO;
    struct proc_bsdinfo info;
    memset(&info, 0, sizeof(info));
    int ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info));
    if (ret != (int)sizeof(info)) {
        return NO;
    }
    if (outInfo) *outInfo = info;
    if (outExePath) {
        char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
        memset(pathBuf, 0, sizeof(pathBuf));
        int pathLen = proc_pidpath(pid, pathBuf, (uint32_t)sizeof(pathBuf));
        if (pathLen > 0) {
            *outExePath = [NSString stringWithUTF8String:pathBuf];
        } else {
            *outExePath = nil;
        }
    }
    return YES;
}

static BOOL isPidAliveNonZombie(pid_t pid) {
    if (pid <= 0) return NO;
    struct proc_bsdinfo info;
    if (getProcessBsdInfo(pid, &info, NULL)) {
        return info.pbi_status != SZOMB;
    }
    if (kill(pid, 0) == 0) return YES;
    return errno == EPERM;
}

#pragma mark - --check-policy

static void collectManagedPlistKeys(NSString *plistPath,
                                    NSMutableArray<NSString *> *files,
                                    NSMutableSet<NSString *> *forcedKeys,
                                    BOOL isCompletePlist) {
    NSFileManager *fm = [NSFileManager defaultManager];
    if (![fm fileExistsAtPath:plistPath]) return;

    NSDictionary *dict = [NSDictionary dictionaryWithContentsOfFile:plistPath];
    if (![dict isKindOfClass:[NSDictionary class]]) {
        if (!isCompletePlist) {
            [files addObject:plistPath];
        }
        return;
    }

    if (isCompletePlist) {
        id chromeDict = dict[@"com.google.Chrome"];
        if (![chromeDict isKindOfClass:[NSDictionary class]] || [(NSDictionary *)chromeDict count] == 0) {
            return;
        }
        [files addObject:plistPath];
        for (id key in (NSDictionary *)chromeDict) {
            if ([key isKindOfClass:[NSString class]]) {
                [forcedKeys addObject:(NSString *)key];
            }
        }
        return;
    }

    [files addObject:plistPath];
    for (id key in dict) {
        if (![key isKindOfClass:[NSString class]]) continue;
        NSString *k = (NSString *)key;
        if ([k isEqualToString:@"mcx_preference_settings"]) {
            id nested = dict[k];
            if ([nested isKindOfClass:[NSDictionary class]]) {
                for (id nk in (NSDictionary *)nested) {
                    if ([nk isKindOfClass:[NSString class]]) {
                        [forcedKeys addObject:(NSString *)nk];
                    }
                }
            }
            continue;
        }
        [forcedKeys addObject:k];
    }
}

static int runCheckPolicy(void) {
    CFStringRef chromeAppId = CFSTR("com.google.Chrome");
    NSMutableSet<NSString *> *forcedKeys = [NSMutableSet set];
    NSMutableArray<NSString *> *files = [NSMutableArray array];

    NSArray<NSString *> *knownPolicyKeys = @[
        @"UserDataDir",
        @"DiskCacheDir",
        @"BrowserSignin",
        @"SyncDisabled",
        @"IncognitoModeAvailability",
        @"PasswordManagerEnabled",
        @"PasswordManagerPasskeysEnabled",
        @"WebAuthenticationRemoteDesktopAllowedOrigins",
        @"SecurityKeyPermitAttestation",
        @"ExtensionInstallBlocklist",
        @"ExtensionInstallAllowlist",
        @"ExtensionInstallForcelist",
        @"ExtensionSettings",
        @"DeveloperToolsAvailability",
        @"DefaultBrowserSettingEnabled",
        @"RemoteDebuggingAllowed",
        @"ProfilePickerOnStartupAvailability",
        @"BrowserAddPersonEnabled",
        @"BrowserGuestModeEnabled",
        @"CloudManagementEnrollmentToken",
        @"EnableMediaRouter",
        @"AutofillAddressEnabled",
        @"AutofillCreditCardEnabled",
        @"SavingBrowserHistoryDisabled",
        @"URLBlocklist",
        @"URLAllowlist",
        @"ProxyMode",
        @"ProxySettings",
        @"AuthSchemes",
        @"AuthServerAllowlist",
        @"BackgroundModeEnabled",
        @"HardwareAccelerationModeEnabled",
        @"MetricsReportingEnabled",
        @"SafeBrowsingProtectionLevel",
        @"ScreenCaptureAllowed",
        @"ForceEphemeralProfiles",
        @"ChromeVariations",
    ];

    NSMutableSet<NSString *> *candidateKeys = [NSMutableSet setWithArray:knownPolicyKeys];
    CFPreferencesSynchronize(chromeAppId, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    CFPreferencesSynchronize(chromeAppId, kCFPreferencesAnyUser, kCFPreferencesCurrentHost);

    CFArrayRef userKeys = CFPreferencesCopyKeyList(chromeAppId, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (userKeys) {
        CFIndex count = CFArrayGetCount(userKeys);
        for (CFIndex i = 0; i < count; i++) {
            CFTypeRef item = CFArrayGetValueAtIndex(userKeys, i);
            if (item && CFGetTypeID(item) == CFStringGetTypeID()) {
                [candidateKeys addObject:(__bridge NSString *)item];
            }
        }
        CFRelease(userKeys);
    }

    CFArrayRef hostKeys = CFPreferencesCopyKeyList(chromeAppId, kCFPreferencesAnyUser, kCFPreferencesCurrentHost);
    if (hostKeys) {
        CFIndex count = CFArrayGetCount(hostKeys);
        for (CFIndex i = 0; i < count; i++) {
            CFTypeRef item = CFArrayGetValueAtIndex(hostKeys, i);
            if (item && CFGetTypeID(item) == CFStringGetTypeID()) {
                [candidateKeys addObject:(__bridge NSString *)item];
            }
        }
        CFRelease(hostKeys);
    }

    for (NSString *key in candidateKeys) {
        if (CFPreferencesAppValueIsForced((__bridge CFStringRef)key, chromeAppId)) {
            [forcedKeys addObject:key];
        }
    }

    NSString *userName = NSUserName();
    collectManagedPlistKeys(@"/Library/Managed Preferences/com.google.Chrome.plist", files, forcedKeys, NO);
    collectManagedPlistKeys(@"/Library/Managed Preferences/complete.plist", files, forcedKeys, YES);
    if (userName.length > 0) {
        NSString *userChromePlist = [NSString stringWithFormat:@"/Library/Managed Preferences/%@/com.google.Chrome.plist", userName];
        NSString *userCompletePlist = [NSString stringWithFormat:@"/Library/Managed Preferences/%@/complete.plist", userName];
        collectManagedPlistKeys(userChromePlist, files, forcedKeys, NO);
        collectManagedPlistKeys(userCompletePlist, files, forcedKeys, YES);
    }

    NSArray<NSString *> *sortedKeys = [[forcedKeys allObjects] sortedArrayUsingSelector:@selector(compare:)];
    BOOL hasForced = (sortedKeys.count > 0 || files.count > 0);
    emitJSON(@{
        @"ok": @YES,
        @"hasForcedPolicy": @(hasForced),
        @"forcedKeys": sortedKeys,
        @"files": files,
    }, stdout);
    return 0;
}

#pragma mark - --proc-info

static int runProcInfo(const char *pidStr) {
    pid_t pid = 0;
    if (!parsePositivePid(pidStr, &pid)) {
        emitJSON(@{
            @"alive": @NO,
            @"pid": @(0),
            @"ppid": [NSNull null],
            @"pgid": [NSNull null],
            @"startSec": [NSNull null],
            @"startUsec": [NSNull null],
            @"executablePath": [NSNull null],
        }, stdout);
        return 0;
    }

    struct proc_bsdinfo bsd;
    NSString *exePath = nil;
    if (getProcessBsdInfo(pid, &bsd, &exePath)) {
        BOOL alive = (bsd.pbi_status != SZOMB);
        emitJSON(@{
            @"alive": @(alive),
            @"pid": @(pid),
            @"ppid": alive ? @(bsd.pbi_ppid) : [NSNull null],
            @"pgid": alive ? @(bsd.pbi_pgid) : [NSNull null],
            @"startSec": alive ? @((uint64_t)bsd.pbi_start_tvsec) : [NSNull null],
            @"startUsec": alive ? @((uint64_t)bsd.pbi_start_tvusec) : [NSNull null],
            @"executablePath": (alive && exePath) ? exePath : [NSNull null],
        }, stdout);
        return 0;
    }

    BOOL alive = (kill(pid, 0) == 0 || errno == EPERM);
    emitJSON(@{
        @"alive": @(alive),
        @"pid": @(pid),
        @"ppid": [NSNull null],
        @"pgid": [NSNull null],
        @"startSec": [NSNull null],
        @"startUsec": [NSNull null],
        @"executablePath": [NSNull null],
    }, stdout);
    return 0;
}

#pragma mark - --tree-mem

// Sum memory over each root pid and all of its descendants from a single process snapshot.
// `footprintBytes` is the kernel's physical footprint (what Activity Monitor shows as "Memory");
// summed RSS over-counts pages shared between Chrome helper processes several times.
static int runTreeMem(int rootCount, const char **rootArgs) {
    int needed = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
    if (needed <= 0) {
        emitErrorJSON(@"proc_listpids failed", stderr);
        return 1;
    }
    int bufSize = needed + 256 * (int)sizeof(pid_t);
    pid_t *pids = (pid_t *)malloc((size_t)bufSize);
    if (!pids) {
        emitErrorJSON(@"out of memory", stderr);
        return 1;
    }
    int count = proc_listpids(PROC_ALL_PIDS, 0, pids, bufSize) / (int)sizeof(pid_t);
    NSMutableDictionary<NSNumber *, NSMutableArray<NSNumber *> *> *children = [NSMutableDictionary dictionary];
    for (int i = 0; i < count; i++) {
        if (pids[i] <= 0) continue;
        struct proc_bsdinfo info;
        if (proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != (int)sizeof(info)) continue;
        NSNumber *parent = @((int)info.pbi_ppid);
        if (!children[parent]) children[parent] = [NSMutableArray array];
        [children[parent] addObject:@(pids[i])];
    }
    free(pids);

    NSMutableArray *trees = [NSMutableArray array];
    for (int r = 0; r < rootCount; r++) {
        pid_t root = 0;
        if (!parsePositivePid(rootArgs[r], &root)) {
            emitErrorJSON([NSString stringWithFormat:@"Invalid pid: %s", rootArgs[r]], stderr);
            return 1;
        }
        uint64_t rss = 0;
        uint64_t footprint = 0;
        int processes = 0;
        NSMutableSet<NSNumber *> *seen = [NSMutableSet set];
        NSMutableArray<NSNumber *> *stack = [NSMutableArray arrayWithObject:@((int)root)];
        while (stack.count > 0) {
            NSNumber *cur = stack.lastObject;
            [stack removeLastObject];
            if ([seen containsObject:cur]) continue;
            [seen addObject:cur];
            struct rusage_info_v2 ri;
            if (proc_pid_rusage((pid_t)cur.intValue, RUSAGE_INFO_V2, (rusage_info_t *)&ri) == 0) {
                rss += ri.ri_resident_size;
                footprint += ri.ri_phys_footprint;
                processes += 1;
            }
            for (NSNumber *child in children[cur]) [stack addObject:child];
        }
        [trees addObject:@{
            @"pid": @((int)root),
            @"processes": @(processes),
            @"rssBytes": @(rss),
            @"footprintBytes": @(footprint),
        }];
    }
    emitJSON(@{ @"ok": @YES, @"trees": trees }, stdout);
    return 0;
}

#pragma mark - --flock

static BOOL ensureParentDir0700(NSString *filePath, NSError **outError) {
    NSString *parent = [filePath stringByDeletingLastPathComponent];
    if (!parent || parent.length == 0 || [parent isEqualToString:@"."]) return YES;
    NSFileManager *fm = [NSFileManager defaultManager];
    NSDictionary *attrs = @{ NSFilePosixPermissions: @(0700) };
    return [fm createDirectoryAtPath:parent withIntermediateDirectories:YES attributes:attrs error:outError];
}

static int runFlock(const char *rawLockPath, uint64_t timeoutMs) {
    if (!rawLockPath || !*rawLockPath) {
        emitErrorJSON(@"--flock requires a non-empty lockPath", stderr);
        return 1;
    }
    NSString *lockPath = [[NSString stringWithUTF8String:rawLockPath] stringByStandardizingPath];
    if (!lockPath || lockPath.length == 0) {
        emitErrorJSON(@"Invalid lockPath", stderr);
        return 1;
    }

    NSError *dirErr = nil;
    if (!ensureParentDir0700(lockPath, &dirErr)) {
        emitErrorJSON([NSString stringWithFormat:@"Failed to create lock parent directory: %@", dirErr.localizedDescription ?: @"unknown error"], stderr);
        return 1;
    }

    int fd = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        emitErrorJSON([NSString stringWithFormat:@"Failed to open lock file \"%@\": %s", lockPath, strerror(errno)], stderr);
        return 1;
    }

    uint64_t deadline = monotonicNowMs() + timeoutMs;
    BOOL locked = NO;
    while (true) {
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            locked = YES;
            break;
        }
        if (errno == EINTR) continue;
        if (errno != EWOULDBLOCK && errno != EAGAIN) {
            int saved = errno;
            close(fd);
            emitErrorJSON([NSString stringWithFormat:@"flock failed on \"%@\": %s", lockPath, strerror(saved)], stderr);
            return 1;
        }
        uint64_t now = monotonicNowMs();
        if (now >= deadline) {
            break;
        }
        uint64_t remaining = deadline - now;
        sleepMs(remaining < 15 ? remaining : 15);
    }

    if (!locked) {
        close(fd);
        emitJSON(@{
            @"ok": @NO,
            @"locked": @NO,
            @"error": [NSString stringWithFormat:@"Timed out waiting %llu ms for profile lock \"%@\"", (unsigned long long)timeoutMs, lockPath],
        }, stderr);
        return 2;
    }

    // Record holder PID inside the locked file for diagnostics (after acquiring LOCK_EX).
    if (ftruncate(fd, 0) == 0) {
        char pidBuf[32];
        int len = snprintf(pidBuf, sizeof(pidBuf), "%d\n", (int)getpid());
        if (len > 0) {
            (void)lseek(fd, 0, SEEK_SET);
            (void)write(fd, pidBuf, (size_t)len);
        }
    }

    emitJSON(@{
        @"locked": @YES,
        @"pid": @((int)getpid()),
    }, stdout);

    int kq = kqueue();
    if (kq < 0) {
        flock(fd, LOCK_UN);
        close(fd);
        return 1;
    }

    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);

    struct kevent changes[3];
    int nchanges = 0;
    EV_SET(&changes[nchanges++], SIGTERM, EVFILT_SIGNAL, EV_ADD | EV_ENABLE, 0, 0, NULL);
    EV_SET(&changes[nchanges++], SIGINT, EVFILT_SIGNAL, EV_ADD | EV_ENABLE, 0, 0, NULL);

    struct stat stdinStat;
    BOOL watchStdin = (fstat(STDIN_FILENO, &stdinStat) == 0 && (S_ISFIFO(stdinStat.st_mode) || S_ISSOCK(stdinStat.st_mode)));
    if (watchStdin) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl != -1) fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
        EV_SET(&changes[nchanges++], STDIN_FILENO, EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
    }

    if (kevent(kq, changes, nchanges, NULL, 0, NULL) < 0) {
        close(kq);
        flock(fd, LOCK_UN);
        close(fd);
        return 1;
    }

    BOOL done = NO;
    while (!done) {
        struct kevent events[8];
        int nev = kevent(kq, NULL, 0, events, 8, NULL);
        if (nev < 0) {
            if (errno == EINTR) continue;
            break;
        }
        for (int i = 0; i < nev; i++) {
            if (events[i].filter == EVFILT_SIGNAL) {
                done = YES;
                break;
            }
            if (events[i].filter == EVFILT_READ && events[i].ident == STDIN_FILENO) {
                char buf[256];
                ssize_t n = 0;
                while ((n = read(STDIN_FILENO, buf, sizeof(buf))) > 0) {
                    // Drain any bytes sent on stdin.
                }
                if (n == 0 || ((events[i].flags & EV_EOF) && (n < 0 && errno != EAGAIN))) {
                    done = YES;
                    break;
                }
            }
        }
    }

    close(kq);
    flock(fd, LOCK_UN);
    close(fd);
    return 0;
}

#pragma mark - --watchdog

static void terminateAndWaitVerifiedPids(NSArray<NSNumber *> *pids,
                                         NSString *expectedExe,
                                         NSString *expectedBundlePrefix,
                                         uint64_t graceMs) {
    if (pids.count == 0) return;

    NSMutableArray<NSNumber *> *signaled = [NSMutableArray array];
    uid_t myUid = getuid();

    for (NSNumber *num in pids) {
        pid_t p = (pid_t)num.intValue;
        struct proc_bsdinfo info;
        NSString *exe = nil;
        if (!getProcessBsdInfo(p, &info, &exe) || info.pbi_status == SZOMB || info.pbi_uid != myUid) {
            continue;
        }
        if (!pathBelongsToBundleOrExe(exe, expectedExe, expectedBundlePrefix)) {
            continue;
        }
        if (kill(p, SIGTERM) == 0) {
            [signaled addObject:num];
        }
    }

    if (signaled.count == 0) return;

    uint64_t deadline = monotonicNowMs() + graceMs;
    while (monotonicNowMs() < deadline) {
        BOOL anyAlive = NO;
        for (NSNumber *num in signaled) {
            if (isPidAliveNonZombie((pid_t)num.intValue)) {
                anyAlive = YES;
                break;
            }
        }
        if (!anyAlive) return;
        sleepMs(25);
    }

    for (NSNumber *num in signaled) {
        pid_t p = (pid_t)num.intValue;
        struct proc_bsdinfo info;
        NSString *exe = nil;
        if (!getProcessBsdInfo(p, &info, &exe) || info.pbi_status == SZOMB || info.pbi_uid != myUid) {
            continue;
        }
        if (!pathBelongsToBundleOrExe(exe, expectedExe, expectedBundlePrefix)) {
            continue;
        }
        (void)kill(p, SIGKILL);
    }
}

static BOOL isPathInsideTargetBundle(NSString *candidate, NSString *kernelBundle, NSString *fallbackBundlePrefix) {
    if (!candidate || candidate.length == 0) return NO;
    NSString *stdCandidate = [candidate stringByStandardizingPath];
    NSString *realCandidate = canonicalPath(candidate);

    if (kernelBundle && kernelBundle.length > 0) {
        NSString *stdKernel = [kernelBundle stringByStandardizingPath];
        NSString *realKernel = canonicalPath(kernelBundle);
        if ([stdCandidate isEqualToString:stdKernel] ||
            [stdCandidate hasPrefix:[stdKernel stringByAppendingString:@"/"]]) {
            return YES;
        }
        if (realCandidate && realKernel &&
            ([realCandidate isEqualToString:realKernel] ||
             [realCandidate hasPrefix:[realKernel stringByAppendingString:@"/"]])) {
            return YES;
        }
    }

    if (fallbackBundlePrefix && fallbackBundlePrefix.length > 0) {
        NSString *prefixNoSlash = [fallbackBundlePrefix hasSuffix:@"/"]
            ? [fallbackBundlePrefix substringToIndex:(fallbackBundlePrefix.length - 1)]
            : fallbackBundlePrefix;
        if ([stdCandidate isEqualToString:prefixNoSlash] || [stdCandidate hasPrefix:fallbackBundlePrefix]) {
            return YES;
        }
        if (realCandidate && ([realCandidate isEqualToString:prefixNoSlash] || [realCandidate hasPrefix:fallbackBundlePrefix])) {
            return YES;
        }
    }

    return NO;
}

static pid_t extractSessionPid(id keyOrNull, id entry) {
    if ([entry isKindOfClass:[NSDictionary class]]) {
        NSDictionary *d = (NSDictionary *)entry;
        id dp = d[@"daemonPid"];
        if ([dp isKindOfClass:[NSNumber class]]) return (pid_t)[(NSNumber *)dp intValue];
        id p = d[@"pid"];
        if ([p isKindOfClass:[NSNumber class]]) return (pid_t)[(NSNumber *)p intValue];
    } else if ([entry isKindOfClass:[NSNumber class]]) {
        return (pid_t)[(NSNumber *)entry intValue];
    }
    if ([keyOrNull isKindOfClass:[NSString class]]) {
        pid_t parsed = 0;
        if (parsePositivePid([(NSString *)keyOrNull UTF8String], &parsed)) {
            return parsed;
        }
    }
    return 0;
}

// Same lock protocol as withJournalLock() in src/chrome-prefs.mjs: an O_EXCL "<journal>.lock" file
// holding "<pid>\n<epochMs>\n", evicted when its owner is dead or it is older than 10 s.
static BOOL acquireJournalLock(NSString *lockPath) {
    uint64_t deadline = monotonicNowMs() + 2000;
    for (;;) {
        int fd = open(lockPath.fileSystemRepresentation, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        if (fd >= 0) {
            struct timeval tv;
            gettimeofday(&tv, NULL);
            char buf[64];
            int len = snprintf(buf, sizeof(buf), "%d\n%llu\n", (int)getpid(),
                               (unsigned long long)tv.tv_sec * 1000ULL + (unsigned long long)(tv.tv_usec / 1000));
            if (len > 0) (void)write(fd, buf, (size_t)len);
            close(fd);
            return YES;
        }
        if (errno != EEXIST) return NO;

        BOOL stale = YES;
        struct stat st;
        if (stat(lockPath.fileSystemRepresentation, &st) == 0) {
            NSString *raw = [NSString stringWithContentsOfFile:lockPath encoding:NSUTF8StringEncoding error:nil];
            pid_t holder = (pid_t)[[[raw componentsSeparatedByString:@"\n"] firstObject] intValue];
            double ageSec = difftime(time(NULL), st.st_mtime);
            stale = (holder > 0 && !isPidAliveNonZombie(holder)) || ageSec > 10.0;
        }
        if (stale) {
            unlink(lockPath.fileSystemRepresentation);
            continue;
        }
        if (monotonicNowMs() >= deadline) return NO;
        sleepMs(15);
    }
}

static void reconcileJournalAndHostChromeLocked(NSString *journalPath,
                                                NSString *canonicalBrowserExe,
                                                NSString *bundlePrefix,
                                                pid_t deadDaemonPid);

static void reconcileJournalAndHostChrome(NSString *journalPath,
                                          NSString *canonicalBrowserExe,
                                          NSString *bundlePrefix,
                                          pid_t deadDaemonPid) {
    if (!journalPath || journalPath.length == 0) return;
    NSString *lockPath = [journalPath stringByAppendingString:@".lock"];
    // If a live JS session holds the lock past the deadline, skip: its own reconcile covers this.
    if (!acquireJournalLock(lockPath)) return;
    reconcileJournalAndHostChromeLocked(journalPath, canonicalBrowserExe, bundlePrefix, deadDaemonPid);
    unlink(lockPath.fileSystemRepresentation);
}

static void reconcileJournalAndHostChromeLocked(NSString *journalPath,
                                                NSString *canonicalBrowserExe,
                                                NSString *bundlePrefix,
                                                pid_t deadDaemonPid) {
    NSFileManager *fm = [NSFileManager defaultManager];
    if (![fm fileExistsAtPath:journalPath]) return;

    NSData *raw = [NSData dataWithContentsOfFile:journalPath];
    if (!raw || raw.length == 0) {
        unlink(journalPath.fileSystemRepresentation);
        return;
    }

    NSError *jsonErr = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:raw options:0 error:&jsonErr];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        unlink(journalPath.fileSystemRepresentation);
        return;
    }

    NSMutableDictionary *journal = [parsed mutableCopy];
    id sessionsObj = journal[@"sessions"];
    BOOL otherSessionAlive = NO;

    if ([sessionsObj isKindOfClass:[NSArray class]]) {
        NSMutableArray *kept = [NSMutableArray array];
        for (id item in (NSArray *)sessionsObj) {
            pid_t sPid = extractSessionPid(nil, item);
            if (sPid > 0 && sPid != deadDaemonPid && isPidAliveNonZombie(sPid)) {
                otherSessionAlive = YES;
                [kept addObject:item];
            }
        }
        if (otherSessionAlive) {
            journal[@"sessions"] = kept;
            NSData *updated = [NSJSONSerialization dataWithJSONObject:journal options:0 error:nil];
            if (updated) {
                [updated writeToFile:journalPath options:NSDataWritingAtomic error:nil];
            }
            return;
        }
    } else if ([sessionsObj isKindOfClass:[NSDictionary class]]) {
        NSMutableDictionary *kept = [NSMutableDictionary dictionary];
        [(NSDictionary *)sessionsObj enumerateKeysAndObjectsUsingBlock:^(id key, id obj, BOOL *stop) {
            (void)stop;
            pid_t sPid = extractSessionPid(key, obj);
            if (sPid > 0 && sPid != deadDaemonPid && isPidAliveNonZombie(sPid)) {
                kept[key] = obj;
            }
        }];
        if (kept.count > 0) {
            journal[@"sessions"] = kept;
            NSData *updated = [NSJSONSerialization dataWithJSONObject:journal options:0 error:nil];
            if (updated) {
                [updated writeToFile:journalPath options:NSDataWritingAtomic error:nil];
            }
            return;
        }
    }

    NSString *kernelBundle = nil;
    id kbObj = journal[@"kernelBundle"];
    if ([kbObj isKindOfClass:[NSString class]] && [(NSString *)kbObj length] > 0) {
        kernelBundle = [(NSString *)kbObj stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    }

    NSString *restoreTarget = nil;
    id rtObj = journal[@"restoreTarget"];
    if ([rtObj isKindOfClass:[NSString class]]) {
        NSString *trimmed = [(NSString *)rtObj stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (trimmed.length > 0) {
            restoreTarget = trimmed;
        }
    }

    CFStringRef domain = CFSTR("com.google.Chrome");
    CFStringRef key = CFSTR("LastRunAppBundlePath");
    CFPreferencesSynchronize(domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    CFPropertyListRef curVal = CFPreferencesCopyValue(key, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (curVal) {
        if (CFGetTypeID(curVal) == CFStringGetTypeID()) {
            NSString *curStr = (__bridge NSString *)curVal;
            if (isPathInsideTargetBundle(curStr, kernelBundle, bundlePrefix ?: canonicalBrowserExe)) {
                if (restoreTarget && restoreTarget.length > 0) {
                    CFPreferencesSetValue(key, (__bridge CFStringRef)restoreTarget, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
                } else {
                    CFPreferencesSetValue(key, NULL, domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
                }
                CFPreferencesSynchronize(domain, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
            }
        }
        CFRelease(curVal);
    }

    unlink(journalPath.fileSystemRepresentation);
}

static void performCrashRecovery(pid_t daemonPid,
                                 pid_t browserPid,
                                 NSString *canonicalBrowserExe,
                                 NSString *bundlePrefix,
                                 uint64_t browserStartSec,
                                 pid_t browserPgid,
                                 NSString *journalPath) {
    uid_t myUid = getuid();
    pid_t selfPid = getpid();
    pid_t selfPgid = getpgrp();

    BOOL browserIdentityValid = YES;
    BOOL browserAlive = NO;
    uint32_t verifiedBrowserPgid = 0;

    struct proc_bsdinfo browserInfo;
    NSString *actualBrowserExe = nil;
    if (getProcessBsdInfo(browserPid, &browserInfo, &actualBrowserExe)) {
        if (browserInfo.pbi_status != SZOMB) {
            BOOL uidMatches = (browserInfo.pbi_uid == myUid);
            BOOL startMatches = ((uint64_t)browserInfo.pbi_start_tvsec == browserStartSec);
            BOOL exeMatches = pathBelongsToBundleOrExe(actualBrowserExe, canonicalBrowserExe, nil);
            if (uidMatches && startMatches && exeMatches) {
                browserAlive = YES;
                verifiedBrowserPgid = browserInfo.pbi_pgid;
            } else {
                browserIdentityValid = NO;
            }
        }
    }

    if (browserIdentityValid && browserAlive) {
        terminateAndWaitVerifiedPids(@[@(browserPid)], canonicalBrowserExe, nil, 1500);
    }

    BOOL shouldCleanPgid = NO;
    if (browserIdentityValid && browserPgid > 1 && browserPgid != selfPgid) {
        if (browserAlive) {
            shouldCleanPgid = (verifiedBrowserPgid == (uint32_t)browserPgid);
        } else {
            shouldCleanPgid = YES;
        }
    }

    if (shouldCleanPgid) {
        int needed = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
        if (needed > 0) {
            int bufSize = needed + 64 * (int)sizeof(pid_t);
            pid_t *pids = (pid_t *)malloc((size_t)bufSize);
            if (pids) {
                int got = proc_listpids(PROC_ALL_PIDS, 0, pids, bufSize);
                int count = got / (int)sizeof(pid_t);
                NSMutableArray<NSNumber *> *helperPids = [NSMutableArray array];
                for (int i = 0; i < count; i++) {
                    pid_t p = pids[i];
                    if (p <= 0 || p == selfPid || p == daemonPid || p == browserPid) continue;
                    struct proc_bsdinfo info;
                    NSString *exe = nil;
                    if (!getProcessBsdInfo(p, &info, &exe)) continue;
                    if (info.pbi_status == SZOMB || info.pbi_uid != myUid) continue;
                    if (info.pbi_pgid != (uint32_t)browserPgid) continue;
                    if ((uint64_t)info.pbi_start_tvsec + 2ULL < browserStartSec) continue;
                    if (!pathBelongsToBundleOrExe(exe, canonicalBrowserExe, bundlePrefix)) continue;
                    [helperPids addObject:@(p)];
                }
                free(pids);
                terminateAndWaitVerifiedPids(helperPids, canonicalBrowserExe, bundlePrefix, 800);
            }
        }
    }

    reconcileJournalAndHostChrome(journalPath, canonicalBrowserExe, bundlePrefix, daemonPid);
}

static BOOL checkStdinStopLine(NSMutableData *buffer, BOOL isEOF) {
    if (!buffer || buffer.length == 0) return NO;
    NSString *str = [[NSString alloc] initWithData:buffer encoding:NSUTF8StringEncoding];
    if (!str) {
        [buffer setLength:0];
        return NO;
    }
    NSArray<NSString *> *lines = [str componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]];
    NSUInteger checkCount = isEOF ? lines.count : (lines.count > 1 ? lines.count - 1 : 0);
    for (NSUInteger i = 0; i < checkCount; i++) {
        NSString *trimmed = [lines[i] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if ([trimmed isEqualToString:@"STOP"]) {
            return YES;
        }
    }
    if (!isEOF && lines.count > 1) {
        NSString *tail = lines.lastObject ?: @"";
        NSData *tailData = [tail dataUsingEncoding:NSUTF8StringEncoding];
        [buffer setLength:0];
        if (tailData) [buffer appendData:tailData];
    } else if (buffer.length > 4096) {
        [buffer setLength:0];
    }
    return NO;
}

static BOOL drainStdinForStopOrEof(NSMutableData *buffer, BOOL *outGotStop, BOOL *outGotEof) {
    char tmp[512];
    ssize_t n = 0;
    while ((n = read(STDIN_FILENO, tmp, sizeof(tmp))) > 0) {
        [buffer appendBytes:tmp length:(NSUInteger)n];
        if (checkStdinStopLine(buffer, NO)) {
            if (outGotStop) *outGotStop = YES;
            return YES;
        }
    }
    if (n == 0) {
        if (checkStdinStopLine(buffer, YES)) {
            if (outGotStop) *outGotStop = YES;
        } else if (outGotEof) {
            *outGotEof = YES;
        }
        return YES;
    }
    return NO;
}

static int runWatchdog(pid_t daemonPid,
                       pid_t browserPid,
                       NSString *rawBrowserExe,
                       uint64_t browserStartSec,
                       pid_t browserPgid,
                       NSString *journalPath) {
    NSString *canonicalExe = canonicalPath(rawBrowserExe);
    NSString *bundlePrefix = bundleRootPrefixForExe(canonicalExe);

    int kq = kqueue();
    if (kq < 0) {
        emitErrorJSON([NSString stringWithFormat:@"kqueue failed: %s", strerror(errno)], stderr);
        return 1;
    }

    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);

    struct timespec zeroTimeout = {0, 0};
    struct kevent ev;
    struct kevent res;

    BOOL daemonDead = NO;
    BOOL browserDead = NO;

    EV_SET(&ev, daemonPid, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    int kr = kevent(kq, &ev, 1, &res, 1, &zeroTimeout);
    if (kr < 0 || (kr > 0 && (res.flags & EV_ERROR) && res.data != 0)) {
        daemonDead = YES;
    }

    EV_SET(&ev, browserPid, EVFILT_PROC, EV_ADD | EV_ENABLE | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    kr = kevent(kq, &ev, 1, &res, 1, &zeroTimeout);
    if (kr < 0 || (kr > 0 && (res.flags & EV_ERROR) && res.data != 0)) {
        browserDead = YES;
    }

    EV_SET(&ev, SIGTERM, EVFILT_SIGNAL, EV_ADD | EV_ENABLE, 0, 0, NULL);
    (void)kevent(kq, &ev, 1, NULL, 0, NULL);
    EV_SET(&ev, SIGINT, EVFILT_SIGNAL, EV_ADD | EV_ENABLE, 0, 0, NULL);
    (void)kevent(kq, &ev, 1, NULL, 0, NULL);

    struct stat stdinStat;
    BOOL watchStdin = (fstat(STDIN_FILENO, &stdinStat) == 0 && (S_ISFIFO(stdinStat.st_mode) || S_ISSOCK(stdinStat.st_mode)));
    if (watchStdin) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl != -1) fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
        EV_SET(&ev, STDIN_FILENO, EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
        (void)kevent(kq, &ev, 1, NULL, 0, NULL);
    }

    emitJSON(@{
        @"ready": @YES,
        @"pid": @((int)getpid()),
    }, stdout);

    NSMutableData *stdinBuf = [NSMutableData data];
    BOOL gotStop = NO;
    BOOL stdinEof = NO;

    if (watchStdin) {
        (void)drainStdinForStopOrEof(stdinBuf, &gotStop, &stdinEof);
    }

    if (gotStop) {
        close(kq);
        return 0;
    }
    if (daemonDead || stdinEof) {
        close(kq);
        performCrashRecovery(daemonPid, browserPid, canonicalExe, bundlePrefix, browserStartSec, browserPgid, journalPath);
        return 0;
    }
    if (browserDead) {
        close(kq);
        return 0;
    }

    while (true) {
        struct kevent events[16];
        int nev = kevent(kq, NULL, 0, events, 16, NULL);
        if (nev < 0) {
            if (errno == EINTR) continue;
            break;
        }

        BOOL gotSignal = NO;

        // First process stdin reads so "STOP\n" is always honored before EOF/EXIT/SIGNAL in the same batch.
        for (int i = 0; i < nev; i++) {
            if (events[i].filter == EVFILT_READ && events[i].ident == STDIN_FILENO) {
                (void)drainStdinForStopOrEof(stdinBuf, &gotStop, &stdinEof);
                if (!gotStop && !stdinEof && (events[i].flags & EV_EOF)) {
                    if (checkStdinStopLine(stdinBuf, YES)) {
                        gotStop = YES;
                    } else {
                        stdinEof = YES;
                    }
                }
            }
        }

        if (gotStop) {
            close(kq);
            return 0;
        }

        for (int i = 0; i < nev; i++) {
            if (events[i].filter == EVFILT_PROC) {
                if (events[i].ident == (uintptr_t)daemonPid && (events[i].fflags & NOTE_EXIT)) {
                    if (watchStdin) {
                        (void)drainStdinForStopOrEof(stdinBuf, &gotStop, &stdinEof);
                    }
                    if (!gotStop) {
                        daemonDead = YES;
                    }
                } else if (events[i].ident == (uintptr_t)browserPid && (events[i].fflags & NOTE_EXIT)) {
                    browserDead = YES;
                }
            } else if (events[i].filter == EVFILT_SIGNAL) {
                gotSignal = YES;
            }
        }

        if (gotStop) {
            close(kq);
            return 0;
        }
        if (daemonDead || stdinEof) {
            close(kq);
            performCrashRecovery(daemonPid, browserPid, canonicalExe, bundlePrefix, browserStartSec, browserPgid, journalPath);
            return 0;
        }
        if (gotSignal || browserDead) {
            close(kq);
            return 0;
        }
    }

    close(kq);
    return 0;
}

#pragma mark - --exclude-backup

static int runExcludeBackup(const char *rawPath) {
    if (!rawPath || !*rawPath) {
        emitErrorJSON(@"--exclude-backup requires a path", stderr);
        return 1;
    }
    NSString *path = [[NSString stringWithUTF8String:rawPath] stringByStandardizingPath];
    if (!path || path.length == 0) {
        emitErrorJSON(@"Invalid path for --exclude-backup", stderr);
        return 1;
    }
    if (![[NSFileManager defaultManager] fileExistsAtPath:path]) {
        emitErrorJSON([NSString stringWithFormat:@"Path does not exist: %@", path], stderr);
        return 1;
    }

    NSURL *url = [NSURL fileURLWithPath:path];
    NSError *err = nil;
    if (![url setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&err]) {
        emitErrorJSON([NSString stringWithFormat:@"Failed to set NSURLIsExcludedFromBackupKey: %@", err.localizedDescription ?: @"unknown error"], stderr);
        return 1;
    }

    emitJSON(@{ @"ok": @YES }, stdout);
    return 0;
}

#pragma mark - main

int main(int argc, const char *argv[]) {
    signal(SIGPIPE, SIG_IGN);
    @autoreleasepool {
        if (argc < 2) {
            emitErrorJSON(@"Missing subcommand", stderr);
            return 1;
        }

        const char *cmd = argv[1];
        if (strcmp(cmd, "--check-policy") == 0) {
            return runCheckPolicy();
        }
        if (strcmp(cmd, "--proc-info") == 0) {
            if (argc < 3) {
                emitErrorJSON(@"--proc-info requires <pid>", stderr);
                return 1;
            }
            return runProcInfo(argv[2]);
        }
        if (strcmp(cmd, "--exclude-backup") == 0) {
            if (argc < 3) {
                emitErrorJSON(@"--exclude-backup requires <path>", stderr);
                return 1;
            }
            return runExcludeBackup(argv[2]);
        }
        if (strcmp(cmd, "--tree-mem") == 0) {
            if (argc < 3) {
                emitErrorJSON(@"--tree-mem requires at least one <pid>", stderr);
                return 1;
            }
            return runTreeMem(argc - 2, argv + 2);
        }

        if (strcmp(cmd, "--flock") == 0) {
            if (argc < 3) {
                emitErrorJSON(@"--flock requires <lockPath>", stderr);
                return 1;
            }
            const char *lockPath = argv[2];
            uint64_t timeoutMs = 10000;
            for (int i = 3; i < argc; i++) {
                if (strcmp(argv[i], "--timeout-ms") == 0) {
                    if (i + 1 >= argc || !parseUint64(argv[i + 1], &timeoutMs)) {
                        emitErrorJSON(@"--timeout-ms requires a non-negative integer", stderr);
                        return 1;
                    }
                    i++;
                } else {
                    emitErrorJSON([NSString stringWithFormat:@"Unknown --flock option: %s", argv[i]], stderr);
                    return 1;
                }
            }
            return runFlock(lockPath, timeoutMs);
        }
        if (strcmp(cmd, "--watchdog") == 0) {
            pid_t daemonPid = 0;
            pid_t browserPid = 0;
            NSString *browserExe = nil;
            uint64_t browserStartSec = 0;
            BOOL hasStartSec = NO;
            pid_t browserPgid = 0;
            NSString *journalPath = nil;

            for (int i = 2; i < argc; i++) {
                if (strcmp(argv[i], "--daemon-pid") == 0 && i + 1 < argc) {
                    if (!parsePositivePid(argv[++i], &daemonPid)) {
                        emitErrorJSON(@"Invalid --daemon-pid", stderr);
                        return 1;
                    }
                } else if (strcmp(argv[i], "--browser-pid") == 0 && i + 1 < argc) {
                    if (!parsePositivePid(argv[++i], &browserPid)) {
                        emitErrorJSON(@"Invalid --browser-pid", stderr);
                        return 1;
                    }
                } else if (strcmp(argv[i], "--browser-exe") == 0 && i + 1 < argc) {
                    browserExe = [NSString stringWithUTF8String:argv[++i]];
                } else if (strcmp(argv[i], "--browser-start-sec") == 0 && i + 1 < argc) {
                    if (!parseUint64(argv[++i], &browserStartSec)) {
                        emitErrorJSON(@"Invalid --browser-start-sec", stderr);
                        return 1;
                    }
                    hasStartSec = YES;
                } else if (strcmp(argv[i], "--browser-pgid") == 0 && i + 1 < argc) {
                    if (!parsePositivePid(argv[++i], &browserPgid)) {
                        emitErrorJSON(@"Invalid --browser-pgid", stderr);
                        return 1;
                    }
                } else if (strcmp(argv[i], "--journal") == 0 && i + 1 < argc) {
                    journalPath = [NSString stringWithUTF8String:argv[++i]];
                } else {
                    emitErrorJSON([NSString stringWithFormat:@"Unknown or incomplete --watchdog option: %s", argv[i]], stderr);
                    return 1;
                }
            }

            if (daemonPid <= 0 || browserPid <= 0 || !browserExe || browserExe.length == 0 || !hasStartSec) {
                emitErrorJSON(@"--watchdog requires --daemon-pid, --browser-pid, --browser-exe, and --browser-start-sec", stderr);
                return 1;
            }

            return runWatchdog(daemonPid, browserPid, browserExe, browserStartSec, browserPgid, journalPath);
        }

        emitErrorJSON([NSString stringWithFormat:@"Unknown subcommand: %s", cmd], stderr);
        return 1;
    }
}
