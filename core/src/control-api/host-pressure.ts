import { z } from "zod";

/**
One host measurement: a value, or why there is none. `unknown` was not
established by this reading, `unsupported` is never published by this
platform, and `stale` was observed too long ago to describe the host now.
*/
export const hostObservationSchema = z
    .discriminatedUnion("status", [
        z.strictObject({ status: z.literal("observed"), value: z.number().nonnegative() }),
        z.strictObject({ status: z.enum(["unknown", "unsupported", "stale"]) })
    ])
    .readonly();

export type HostObservation = z.infer<typeof hostObservationSchema>;

export const hostPressureSnapshotSchema = z
    .strictObject({
        platform: z.enum(["darwin", "linux", "unsupported"]),
        cpuBusyFraction: hostObservationSchema,
        memoryAvailableBytes: hostObservationSchema,
        memoryFreeBytes: hostObservationSchema,
        memoryCompressedBytes: hostObservationSchema,
        swapInPagesPerSecond: hostObservationSchema,
        swapOutPagesPerSecond: hostObservationSchema,
        swapInBytesPerSecond: hostObservationSchema,
        swapOutBytesPerSecond: hostObservationSchema,
        cpuStallFraction: hostObservationSchema,
        memoryStallFraction: hostObservationSchema,
        memoryFullStallFraction: hostObservationSchema
    })
    .readonly();

export type HostPressureSnapshot = z.infer<typeof hostPressureSnapshotSchema>;

/**
How busy the whole computer is, as the Router's ingress last sampled it.

It covers every program on the host, so it says nothing about how much of the
load is AutoDev's. It is advisory: nothing is admitted, delayed or stopped
because of it.
*/
export const hostPressureReadingSchema = z
    .strictObject({
        scope: z.literal("host"),
        publisherInstanceId: z.string().min(1),
        sequence: z.number().int().positive(),
        observedAt: z.iso.datetime(),
        sampleDurationMs: z.number().int().nonnegative(),
        snapshot: hostPressureSnapshotSchema
    })
    .readonly();

export type HostPressureReading = z.infer<typeof hostPressureReadingSchema>;
