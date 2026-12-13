/**
Deterministic Playtesting highlight GIF recorder.

Selects up to `PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE` bounded highlight
sequences from captured episode PNG frames, encodes them as animated GIF89a
clips using pure TypeScript and Node's built-in `zlib`, and stores them in the
workspace's content-addressed `PlaytestArtifactStore`.
*/

import { inflateSync } from "node:zlib";

import {
    assertPlaytestHighlightClips,
    PLAYTEST_HIGHLIGHT_MAX_BYTES,
    PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE,
    PLAYTEST_HIGHLIGHT_MAX_FRAMES_PER_CLIP,
    PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
    type PlaytestEvidenceLocator,
    type PlaytestHighlightClip,
    type PlaytestHighlightReason
} from "@simulatorlife/autodev-core";

import type { PlaytestArtifactStore } from "./artifact-store.ts";

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_GIF_WIDTH = 480;
const MAX_GIF_HEIGHT = 360;
const DEFAULT_FRAME_DELAY_MS = 650;
const MIN_FRAMES_PER_CLIP = 2;
/**
Bytes per pixel for each PNG colour type; an unknown colour type has none.
*/
const PNG_BYTES_PER_PIXEL_BY_COLOR_TYPE: Readonly<Record<number, number>> = {
    0: 1,
    2: 3,
    3: 1,
    4: 2,
    6: 4
};

export interface DecodedRgbaImage {
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
}

export interface HighlightStepSignal {
    readonly step: number;
    readonly isAnomaly?: boolean;
    readonly isEventTransition?: boolean;
    readonly isProgressMilestone?: boolean;
    readonly label?: string | null;
}

export interface HighlightClipWindow {
    readonly reason: PlaytestHighlightReason;
    readonly title: string;
    readonly startStep: number;
    readonly endStep: number;
    readonly frameIds: readonly string[];
}

function paethPredictor(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
    return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

/**
Decode an 8-bit non-interlaced PNG buffer (grayscale, RGB, palette, grayscale+alpha, or RGBA)
into RGBA pixel bytes. Returns `null` if the PNG is unsupported or malformed.
*/
interface PngHeader {
    readonly width: number;
    readonly height: number;
    readonly bitDepth: number;
    readonly colorType: number;
    readonly compression: number;
    readonly filterMethod: number;
    readonly interlace: number;
}

interface PngImageData {
    readonly header: PngHeader;
    readonly palette: Uint8Array | null;
    readonly idatChunks: readonly Uint8Array[];
}

function readPngHeader(bytes: Uint8Array, dataStart: number, length: number): PngHeader | null {
    if (length < 13) return null;
    return {
        width: readUint32BE(bytes, dataStart),
        height: readUint32BE(bytes, dataStart + 4),
        bitDepth: bytes[dataStart + 8]!,
        colorType: bytes[dataStart + 9]!,
        compression: bytes[dataStart + 10]!,
        filterMethod: bytes[dataStart + 11]!,
        interlace: bytes[dataStart + 12]!
    };
}

/**
The PNG chunks this decoder reads: the header, the optional palette and the
compressed image data. Returns null when a chunk runs past the buffer or the
header chunk is malformed.
*/
function readPngImageData(bytes: Uint8Array): PngImageData | null {
    let header: PngHeader | null = null;
    let palette: Uint8Array | null = null;
    const idatChunks: Uint8Array[] = [];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
        const length = readUint32BE(bytes, offset);
        const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > bytes.length) return null;
        if (type === "IHDR") {
            const parsed = readPngHeader(bytes, dataStart, length);
            if (parsed === null) return null;
            header = parsed;
        } else if (type === "PLTE") {
            palette = bytes.subarray(dataStart, dataEnd);
        } else if (type === "IDAT") {
            idatChunks.push(bytes.subarray(dataStart, dataEnd));
        } else if (type === "IEND") {
            break;
        }
        offset = dataEnd + 4;
    }
    if (header === null) return null;
    return { header, palette, idatChunks };
}

/**
Only 8-bit, non-interlaced images with a supported colour type are decoded.
*/
function isSupportedPngImage(image: PngImageData): boolean {
    const { header } = image;
    return (
        header.bitDepth === 8 &&
        header.compression === 0 &&
        header.filterMethod === 0 &&
        header.interlace === 0 &&
        image.idatChunks.length > 0 &&
        header.width > 0 &&
        header.height > 0 &&
        header.width <= 4096 &&
        header.height <= 4096
    );
}

function concatPngDataChunks(idatChunks: readonly Uint8Array[]): Uint8Array {
    const total = idatChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const compressed = new Uint8Array(total);
    let writeOffset = 0;
    for (const chunk of idatChunks) {
        compressed.set(chunk, writeOffset);
        writeOffset += chunk.length;
    }
    return compressed;
}

/**
Applies one PNG scanline filter to a byte. Returns null for a filter type
this decoder does not implement.
*/
function applyPngFilter(filterType: number, value: number, left: number, up: number, upLeft: number): number | null {
    if (filterType === 0) return value;
    if (filterType === 1) return (value + left) & 0xff;
    if (filterType === 2) return (value + up) & 0xff;
    if (filterType === 3) return (value + ((left + up) >> 1)) & 0xff;
    if (filterType === 4) return (value + paethPredictor(left, up, upLeft)) & 0xff;
    return null;
}

/**
Reverses the per-scanline PNG filters. Returns null for a filter type this
decoder does not implement.
*/
function unfilterPngScanlines(raw: Uint8Array, width: number, height: number, bytesPerPixel: number): Uint8Array | null {
    const stride = width * bytesPerPixel;
    if (raw.length < height * (stride + 1)) return null;
    const reconstructed = new Uint8Array(height * stride);
    for (let y = 0; y < height; y += 1) {
        const filterType = raw[y * (stride + 1)]!;
        const sourceRow = y * (stride + 1) + 1;
        const destinationRow = y * stride;
        const previousRow = (y - 1) * stride;
        for (let x = 0; x < stride; x += 1) {
            const value = raw[sourceRow + x]!;
            const left = x >= bytesPerPixel ? reconstructed[destinationRow + x - bytesPerPixel]! : 0;
            const up = y > 0 ? reconstructed[previousRow + x]! : 0;
            const upLeft = y > 0 && x >= bytesPerPixel ? reconstructed[previousRow + x - bytesPerPixel]! : 0;
            const out = applyPngFilter(filterType, value, left, up, upLeft);
            if (out === null) return null;
            reconstructed[destinationRow + x] = out;
        }
    }
    return reconstructed;
}

/**
Expands the decoded scanlines into RGBA bytes for the image's colour type.
*/
function pngPixelsToRgba(reconstructed: Uint8Array, width: number, height: number, colorType: number, palette: Uint8Array | null): Uint8Array {
    const rgba = new Uint8Array(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
        const destination = index * 4;
        if (colorType === 6) {
            const source = index * 4;
            rgba[destination] = reconstructed[source]!;
            rgba[destination + 1] = reconstructed[source + 1]!;
            rgba[destination + 2] = reconstructed[source + 2]!;
            rgba[destination + 3] = reconstructed[source + 3]!;
        } else if (colorType === 2) {
            const source = index * 3;
            rgba[destination] = reconstructed[source]!;
            rgba[destination + 1] = reconstructed[source + 1]!;
            rgba[destination + 2] = reconstructed[source + 2]!;
            rgba[destination + 3] = 255;
        } else if (colorType === 0) {
            const g = reconstructed[index]!;
            rgba[destination] = g;
            rgba[destination + 1] = g;
            rgba[destination + 2] = g;
            rgba[destination + 3] = 255;
        } else if (colorType === 4) {
            const source = index * 2;
            const g = reconstructed[source]!;
            rgba[destination] = g;
            rgba[destination + 1] = g;
            rgba[destination + 2] = g;
            rgba[destination + 3] = reconstructed[source + 1]!;
        } else if (colorType === 3 && palette) {
            const paletteIndex = reconstructed[index]! * 3;
            rgba[destination] = palette[paletteIndex] ?? 0;
            rgba[destination + 1] = palette[paletteIndex + 1] ?? 0;
            rgba[destination + 2] = palette[paletteIndex + 2] ?? 0;
            rgba[destination + 3] = 255;
        }
    }
    return rgba;
}

export function decodePngRgba(bytes: Uint8Array): DecodedRgbaImage | null {
    if (bytes.length < 33) return null;
    for (const [index, element] of PNG_SIGNATURE.entries()) {
        if (bytes[index] !== element) return null;
    }

    const image = readPngImageData(bytes);
    if (image === null || !isSupportedPngImage(image)) return null;

    const { width, height, colorType } = image.header;
    const bytesPerPixel = PNG_BYTES_PER_PIXEL_BY_COLOR_TYPE[colorType] ?? 0;
    if (bytesPerPixel === 0) return null;
    if (colorType === 3 && (!image.palette || image.palette.length < 3)) return null;

    let raw: Uint8Array;
    try {
        raw = inflateSync(concatPngDataChunks(image.idatChunks));
    } catch {
        return null;
    }

    const reconstructed = unfilterPngScanlines(raw, width, height, bytesPerPixel);
    if (reconstructed === null) return null;

    return { width, height, rgba: pngPixelsToRgba(reconstructed, width, height, colorType, image.palette) };
}

function resizeRgbaNearest(image: DecodedRgbaImage, targetWidth: number, targetHeight: number): DecodedRgbaImage {
    if (image.width === targetWidth && image.height === targetHeight) {
        return image;
    }
    const rgba = new Uint8Array(targetWidth * targetHeight * 4);
    for (let y = 0; y < targetHeight; y += 1) {
        const sourceY = Math.min(image.height - 1, Math.floor((y * image.height) / targetHeight));
        for (let x = 0; x < targetWidth; x += 1) {
            const sourceX = Math.min(image.width - 1, Math.floor((x * image.width) / targetWidth));
            const source = (sourceY * image.width + sourceX) * 4;
            const destination = (y * targetWidth + x) * 4;
            rgba[destination] = image.rgba[source]!;
            rgba[destination + 1] = image.rgba[source + 1]!;
            rgba[destination + 2] = image.rgba[source + 2]!;
            rgba[destination + 3] = image.rgba[source + 3]!;
        }
    }
    return { width: targetWidth, height: targetHeight, rgba };
}

/**
256-entry global palette: 6x6x6 uniform RGB cube (0..215) + 40 neutral grayscale steps (216..255).
*/
function buildGlobalPalette(): Uint8Array {
    const palette = new Uint8Array(256 * 3);
    let index = 0;
    for (let r = 0; r < 6; r += 1) {
        for (let g = 0; g < 6; g += 1) {
            for (let b = 0; b < 6; b += 1) {
                palette[index * 3] = Math.round((r * 255) / 5);
                palette[index * 3 + 1] = Math.round((g * 255) / 5);
                palette[index * 3 + 2] = Math.round((b * 255) / 5);
                index += 1;
            }
        }
    }
    for (let index_ = 0; index_ < 40; index_ += 1) {
        const v = Math.round((index_ * 255) / 39);
        palette[(216 + index_) * 3] = v;
        palette[(216 + index_) * 3 + 1] = v;
        palette[(216 + index_) * 3 + 2] = v;
    }
    return palette;
}

function quantizeToPalette(rgba: Uint8Array, pixelCount: number): Uint8Array {
    const indices = new Uint8Array(pixelCount);
    for (let index = 0; index < pixelCount; index += 1) {
        const r = rgba[index * 4]!;
        const g = rgba[index * 4 + 1]!;
        const b = rgba[index * 4 + 2]!;
        const ri = Math.round((r * 5) / 255);
        const gi = Math.round((g * 5) / 255);
        const bi = Math.round((b * 5) / 255);
        indices[index] = ri * 36 + gi * 6 + bi;
    }
    return indices;
}

function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;

    const out: number[] = [];
    let bitBuffer = 0;
    let bitCount = 0;

    const emit = (code: number): void => {
        bitBuffer |= code << bitCount;
        bitCount += codeSize;
        while (bitCount >= 8) {
            out.push(bitBuffer & 0xff);
            bitBuffer >>>= 8;
            bitCount -= 8;
        }
    };

    let table = new Map<number, number>();
    emit(clearCode);

    if (indices.length > 0) {
        let prefix = indices[0]!;
        for (let index = 1; index < indices.length; index += 1) {
            const k = indices[index]!;
            const key = (prefix << 8) | k;
            const found = table.get(key);
            if (found === undefined) {
                emit(prefix);
                if (nextCode < 4096) {
                    table.set(key, nextCode);
                    nextCode += 1;
                    if (nextCode > 1 << codeSize && codeSize < 12) {
                        codeSize += 1;
                    }
                } else {
                    emit(clearCode);
                    table = new Map<number, number>();
                    codeSize = minCodeSize + 1;
                    nextCode = eoiCode + 1;
                }
                prefix = k;
            } else {
                prefix = found;
            }
        }
        emit(prefix);
    }

    emit(eoiCode);
    if (bitCount > 0) {
        out.push(bitBuffer & 0xff);
    }
    return Uint8Array.from(out);
}

/**
Encode an ordered list of RGBA frames into a valid looping animated GIF89a buffer.
*/
export function encodeAnimatedGif(frames: readonly DecodedRgbaImage[], frameDelayMs: number = DEFAULT_FRAME_DELAY_MS): Uint8Array {
    if (frames.length === 0) {
        throw new RangeError("encodeAnimatedGif requires at least one frame.");
    }
    const first = frames[0]!;
    const scale = Math.min(1, MAX_GIF_WIDTH / first.width, MAX_GIF_HEIGHT / first.height);
    const width = Math.max(1, Math.round(first.width * scale));
    const height = Math.max(1, Math.round(first.height * scale));
    const delayCentiseconds = Math.max(2, Math.min(65_535, Math.round(frameDelayMs / 10)));
    const palette = buildGlobalPalette();
    const chunks: Uint8Array[] = [
        // Header: GIF89a
        Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        // Logical Screen Descriptor (Global Color Table flag = 1, 256 colors => 0xF7)
        Uint8Array.from([width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff, 0xf7, 0x00, 0x00]),
        // Global Color Table (768 bytes)
        palette,
        // Netscape 2.0 Application Extension (infinite loop)
        Uint8Array.from([0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01, 0x00, 0x00, 0x00])
    ];

    const minCodeSize = 8;
    for (const frame of frames) {
        const fitted = resizeRgbaNearest(frame, width, height);
        const indexed = quantizeToPalette(fitted.rgba, width * height);
        const lzw = lzwEncode(indexed, minCodeSize);

        chunks.push(
            // Graphic Control Extension
            Uint8Array.from([0x21, 0xf9, 0x04, 0x00, delayCentiseconds & 0xff, (delayCentiseconds >> 8) & 0xff, 0x00, 0x00]),
            // Image Descriptor
            Uint8Array.from([0x2c, 0x00, 0x00, 0x00, 0x00, width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff, 0x00]),
            // LZW Minimum Code Size
            Uint8Array.from([minCodeSize])
        );
        for (let pos = 0; pos < lzw.length; pos += 255) {
            const slice = lzw.subarray(pos, Math.min(pos + 255, lzw.length));
            chunks.push(Uint8Array.from([slice.length]), slice);
        }
        chunks.push(Uint8Array.from([0x00]));
    }

    // Trailer
    chunks.push(Uint8Array.from([0x3b]));

    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);
    let cursor = 0;
    for (const chunk of chunks) {
        result.set(chunk, cursor);
        cursor += chunk.length;
    }
    return result;
}

interface OrderedFrame {
    readonly id: string;
    readonly step: number;
}

function orderedFramesFromLocators(frames: readonly PlaytestEvidenceLocator[]): OrderedFrame[] {
    return frames
        .map((frame, index) => ({
            id: frame.id,
            step: frame.step ?? frame.frameIndex ?? index
        }))
        .sort((a, b) => a.step - b.step);
}

function sampleWindow(frames: readonly OrderedFrame[], maxFrames: number): OrderedFrame[] {
    if (frames.length <= maxFrames) return [...frames];
    const sampled: OrderedFrame[] = [];
    for (let index = 0; index < maxFrames; index += 1) {
        const index_ = Math.round((index * (frames.length - 1)) / (maxFrames - 1));
        sampled.push(frames[index_]!);
    }
    return sampled;
}

function windowAroundStep(frames: readonly OrderedFrame[], targetStep: number, maxFrames: number): OrderedFrame[] {
    let nearestIndex = 0;
    let nearestDistance = Infinity;
    for (const [index, frame] of frames.entries()) {
        const distance = Math.abs(frame!.step - targetStep);
        const isCloser = distance < nearestDistance;
        if (!isCloser) {
            continue;
        }
        nearestDistance = distance;
        nearestIndex = index;
    }
    const halfBefore = Math.floor((maxFrames - 1) / 2);
    const start = Math.max(0, Math.min(frames.length - maxFrames, nearestIndex - halfBefore));
    const end = Math.min(frames.length, start + maxFrames);
    return frames.slice(start, end);
}

/**
Deterministically select up to `PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE`
highlight windows from captured episode frames and step signals.
*/
export function selectHighlightClipWindows(
    frameLocators: readonly PlaytestEvidenceLocator[],
    signals: readonly HighlightStepSignal[] = []
): readonly HighlightClipWindow[] {
    const ordered = orderedFramesFromLocators(frameLocators);
    if (ordered.length < MIN_FRAMES_PER_CLIP) return [];

    const maxFrames = Math.min(PLAYTEST_HIGHLIGHT_MAX_FRAMES_PER_CLIP, ordered.length);
    const windows: HighlightClipWindow[] = [];
    const seenSignatures = new Set<string>();

    const tryAdd = (reason: PlaytestHighlightReason, title: string, slice: readonly OrderedFrame[]): void => {
        if (windows.length >= PLAYTEST_HIGHLIGHT_MAX_CLIPS_PER_EPISODE || slice.length < MIN_FRAMES_PER_CLIP) {
            return;
        }
        const frameIds = slice.map((frame) => frame.id);
        const signature = frameIds.join(",");
        if (seenSignatures.has(signature)) return;
        seenSignatures.add(signature);
        windows.push({
            reason,
            title,
            startStep: slice[0]!.step,
            endStep: slice.at(-1)!.step,
            frameIds
        });
    };

    const anomaly = signals.find((s) => s.isAnomaly === true);
    if (anomaly) {
        const slice = windowAroundStep(ordered, anomaly.step, Math.min(6, maxFrames));
        tryAdd("anomaly-or-termination", anomaly.label?.trim() || `Anomaly / termination around step ${anomaly.step}`, slice);
    }

    const transition = signals.find((s) => s.isEventTransition === true);
    if (transition) {
        const slice = windowAroundStep(ordered, transition.step, Math.min(6, maxFrames));
        tryAdd("event-sequence", transition.label?.trim() || `Key event sequence around step ${transition.step}`, slice);
    }

    const milestone = signals.find((s) => s.isProgressMilestone === true);
    if (milestone) {
        const slice = windowAroundStep(ordered, milestone.step, Math.min(6, maxFrames));
        tryAdd("progress-milestone", milestone.label?.trim() || `Progress milestone around step ${milestone.step}`, slice);
    }

    // Always offer a session summary highlight clip when >= 2 frames exist and
    // the sampled sequence isn't already identical to a selected clip.
    const summarySlice = sampleWindow(ordered, Math.min(8, maxFrames));
    tryAdd("session-summary", `Session summary (steps ${summarySlice[0]!.step}–${summarySlice.at(-1)!.step})`, summarySlice);

    return windows;
}

/**
Build and persist animated GIF89a highlight clips for an episode's captured PNG frames.
Fails gracefully if frames cannot be decoded as PNG, returning only valid persisted clips.
*/
export function buildEpisodeHighlightClips(options: {
    readonly artifacts: PlaytestArtifactStore;
    readonly frames: readonly PlaytestEvidenceLocator[];
    readonly signals?: readonly HighlightStepSignal[];
    readonly frameDelayMs?: number;
}): readonly PlaytestHighlightClip[] {
    const windows = selectHighlightClipWindows(options.frames, options.signals ?? []);
    if (windows.length === 0) return [];

    const frameDelayMs = options.frameDelayMs ?? DEFAULT_FRAME_DELAY_MS;
    const decodedCache = new Map<string, DecodedRgbaImage | null>();
    const decodeFrame = (frameId: string): DecodedRgbaImage | null => {
        if (decodedCache.has(frameId)) return decodedCache.get(frameId) ?? null;
        try {
            const reference = options.artifacts.referenceForId(frameId);
            if (reference === null || reference.mediaType !== "image/png") {
                decodedCache.set(frameId, null);
                return null;
            }
            const artifact = options.artifacts.readArtifact(reference);
            const decoded = decodePngRgba(artifact.bytes);
            decodedCache.set(frameId, decoded);
            return decoded;
        } catch {
            decodedCache.set(frameId, null);
            return null;
        }
    };

    const clips: PlaytestHighlightClip[] = [];
    for (const window of windows) {
        const decodedFrames: DecodedRgbaImage[] = [];
        const includedIds: string[] = [];
        for (const frameId of window.frameIds) {
            const decoded = decodeFrame(frameId);
            if (decoded === null) {
                continue;
            }

            decodedFrames.push(decoded);
            includedIds.push(frameId);
        }
        if (decodedFrames.length < MIN_FRAMES_PER_CLIP) continue;
        try {
            const gifBytes = encodeAnimatedGif(decodedFrames, frameDelayMs);
            if (gifBytes.byteLength < 6 || gifBytes.byteLength > PLAYTEST_HIGHLIGHT_MAX_BYTES) {
                continue;
            }
            const stored = options.artifacts.writeArtifact({
                mediaType: PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
                bytes: gifBytes
            });
            clips.push({
                id: stored.reference.artifactId,
                mediaType: PLAYTEST_HIGHLIGHT_MEDIA_TYPE,
                sha256: stored.reference.sha256,
                bytes: stored.reference.bytes,
                title: window.title,
                reason: window.reason,
                startStep: window.startStep,
                endStep: window.endStep,
                frameCount: decodedFrames.length,
                durationMs: decodedFrames.length * frameDelayMs,
                frameIds: includedIds
            });
        } catch {
            // Skip any clip that cannot be encoded or persisted without failing the episode.
        }
    }

    if (clips.length === 0) return [];
    assertPlaytestHighlightClips(clips);
    return clips;
}
