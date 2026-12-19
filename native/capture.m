// Records the audio output of one app to a file of raw 32-bit floats, using a Core Audio process tap (macOS 14.2+).
// Usage: capture (--bundle <id prefix> | --pid <pid>) --seconds <n> --out <file> [--mute]
// Prints a line of JSON when done. Nothing but that app is recorded.
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#import <mach/mach_time.h>

static void fail(NSString *message) {
    fprintf(stderr, "%s\n", message.UTF8String);
    exit(1);
}

static void check(OSStatus status, NSString *step) {
    if (status != noErr) fail([NSString stringWithFormat:@"%@ failed (Core Audio error %d)", step, (int)status]);
}

static AudioObjectPropertyAddress address(AudioObjectPropertySelector selector) {
    return (AudioObjectPropertyAddress){selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
}

static NSArray<NSNumber *> *findProcesses(NSString *bundlePrefix, pid_t wantedPid) {
    AudioObjectPropertyAddress list = address(kAudioHardwarePropertyProcessObjectList);
    UInt32 size = 0;
    check(AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &list, 0, NULL, &size), @"Listing audio apps");
    NSMutableData *data = [NSMutableData dataWithLength:size];
    check(AudioObjectGetPropertyData(kAudioObjectSystemObject, &list, 0, NULL, &size, data.mutableBytes), @"Listing audio apps");
    NSMutableArray *found = [NSMutableArray array];
    const AudioObjectID *ids = data.bytes;
    for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) {
        pid_t pid = 0;
        UInt32 pidSize = sizeof(pid);
        AudioObjectPropertyAddress pidAddress = address(kAudioProcessPropertyPID);
        AudioObjectGetPropertyData(ids[i], &pidAddress, 0, NULL, &pidSize, &pid);
        CFStringRef bundle = NULL;
        UInt32 bundleSize = sizeof(bundle);
        AudioObjectPropertyAddress bundleAddress = address(kAudioProcessPropertyBundleID);
        AudioObjectGetPropertyData(ids[i], &bundleAddress, 0, NULL, &bundleSize, &bundle);
        NSString *name = CFBridgingRelease(bundle) ?: @"";
        if (wantedPid ? pid == wantedPid : [name.lowercaseString hasPrefix:bundlePrefix.lowercaseString]) [found addObject:@(ids[i])];
    }
    return found;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        NSMutableDictionary<NSString *, NSString *> *options = [NSMutableDictionary dictionary];
        for (int i = 1; i < argc; i++) {
            NSString *name = @(argv[i]);
            if ([name isEqualToString:@"--mute"]) options[name] = @"yes";
            else if (i + 1 < argc) options[name] = @(argv[++i]);
        }
        double seconds = options[@"--seconds"].doubleValue;
        NSString *out = options[@"--out"];
        if (seconds <= 0 || seconds > 120 || !out || (!options[@"--bundle"] && !options[@"--pid"])) fail(@"Bad arguments");
        if (@available(macOS 14.2, *)) {} else fail(@"Listening needs macOS 14.2 or later");

        NSArray<NSNumber *> *processes = findProcesses(options[@"--bundle"], options[@"--pid"].intValue);
        if (processes.count == 0) fail(@"App not found, or it has no audio output open");

        CATapDescription *description = [[CATapDescription alloc] initStereoMixdownOfProcesses:processes];
        description.name = @"MCP Sequencer capture";
        description.privateTap = YES;
        description.muteBehavior = options[@"--mute"] ? CATapMuted : CATapUnmuted;
        AudioObjectID tap = kAudioObjectUnknown;
        check(AudioHardwareCreateProcessTap(description, &tap), @"Tapping the app's audio");

        AudioStreamBasicDescription format = {0};
        UInt32 size = sizeof(format);
        AudioObjectPropertyAddress formatAddress = address(kAudioTapPropertyFormat);
        check(AudioObjectGetPropertyData(tap, &formatAddress, 0, NULL, &size, &format), @"Reading the audio format");

        NSDictionary *aggregate = @{
            @(kAudioAggregateDeviceNameKey): @"MCP Sequencer capture",
            @(kAudioAggregateDeviceUIDKey): NSUUID.UUID.UUIDString,
            @(kAudioAggregateDeviceIsPrivateKey): @YES,
            @(kAudioAggregateDeviceTapAutoStartKey): @YES,
            @(kAudioAggregateDeviceTapListKey): @[@{@(kAudioSubTapUIDKey): description.UUID.UUIDString, @(kAudioSubTapDriftCompensationKey): @YES}]
        };
        AudioObjectID device = kAudioObjectUnknown;
        check(AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggregate, &device), @"Creating the capture device");

        UInt32 channels = format.mChannelsPerFrame;
        NSUInteger wanted = (NSUInteger)(seconds * format.mSampleRate) * channels;
        float *samples = calloc(wanted, sizeof(float));
        __block NSUInteger filled = 0;
        __block double startedAt = 0; // milliseconds since 1970
        mach_timebase_info_data_t timebase;
        mach_timebase_info(&timebase);
        dispatch_semaphore_t started = dispatch_semaphore_create(0);
        dispatch_semaphore_t finished = dispatch_semaphore_create(0);
        AudioDeviceIOProcID proc = NULL;
        check(AudioDeviceCreateIOProcIDWithBlock(&proc, device, NULL,
            ^(const AudioTimeStamp *now, const AudioBufferList *input, const AudioTimeStamp *inputTime, AudioBufferList *output, const AudioTimeStamp *outputTime) {
                if (filled >= wanted || input->mNumberBuffers == 0) return;
                if (filled == 0) {
                    double age = ((double)mach_absolute_time() - (double)inputTime->mHostTime) * timebase.numer / timebase.denom / 1e6;
                    startedAt = NSDate.date.timeIntervalSince1970 * 1000 - age;
                    dispatch_semaphore_signal(started);
                }
                const AudioBuffer buffer = input->mBuffers[0];
                NSUInteger count = MIN(buffer.mDataByteSize / sizeof(float), wanted - filled);
                if (buffer.mData) memcpy(samples + filled, buffer.mData, count * sizeof(float));
                filled += count;
                if (filled >= wanted) dispatch_semaphore_signal(finished);
            }), @"Reading audio");
        check(AudioDeviceStart(device, proc), @"Starting the capture");

        BOOL ok = dispatch_semaphore_wait(started, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC)) == 0;
        if (ok) {
            ok = dispatch_semaphore_wait(finished, dispatch_time(DISPATCH_TIME_NOW, (int64_t)((seconds + 5) * NSEC_PER_SEC))) == 0;
        }
        AudioDeviceStop(device, proc);
        AudioDeviceDestroyIOProcID(device, proc);
        AudioHardwareDestroyAggregateDevice(device);
        AudioHardwareDestroyProcessTap(tap);
        if (!ok) fail(@"No audio arrived from the app");

        float peak = 0;
        for (NSUInteger i = 0; i < wanted; i++) peak = MAX(peak, fabsf(samples[i]));

        UInt32 frames = (UInt32)(wanted / channels);
        if (![[NSData dataWithBytesNoCopy:samples length:wanted * sizeof(float) freeWhenDone:NO] writeToFile:out atomically:YES]) {
            fail(@"Writing the recording failed");
        }
        printf("{\"sampleRate\":%.0f,\"channels\":%u,\"frames\":%u,\"peak\":%.6f,\"startedAt\":%.1f}\n", format.mSampleRate, channels, frames, peak, startedAt);
    }
    return 0;
}
