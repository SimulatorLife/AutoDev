/**
Find, on the screen as it is now, the point a player chose on a frame it saw
earlier.

A player picks a point on a frame and the input reaches the game a moment
later. A game that has redrawn since may have moved what was under the point;
the input must land on the same thing or not at all. The patch around the
chosen point is looked for in the current frame within a bounded distance.
The point moves with its patch when the patch is found, and the input is
refused when it is not: a guess would put an input somewhere the player
never chose.
*/
import type { DecodedRgbaImage } from "../highlight-gif.ts";

/**
Half the side of the square compared around the chosen point, in pixels of
the frame.
*/
const PATCH_RADIUS = 12;
/**
How far the patch may have moved, in pixels of the frame.
*/
export const RELOCALIZE_TOLERANCE_PX = 32;
/**
Mean difference per channel, out of 255, below which two patches are the
same picture.
*/
const MATCH_THRESHOLD = 6;
/**
A patch whose channels vary less than this is one flat colour, which matches
anywhere: it can only be trusted where it was.
*/
const FLAT_PATCH_SPREAD = 4;

export type RelocalizedPoint =
    { readonly status: "found"; readonly x: number; readonly y: number; readonly dx: number; readonly dy: number } | { readonly status: "moved" };

function patchDifference(cited: DecodedRgbaImage, current: DecodedRgbaImage, cx: number, cy: number, ox: number, oy: number, limit: number): number {
    let total = 0;
    let count = 0;
    for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy += 1) {
        const sy = cy + dy;
        const ty = sy + oy;
        if (sy < 0 || sy >= cited.height || ty < 0 || ty >= current.height) continue;
        for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx += 1) {
            const sx = cx + dx;
            const tx = sx + ox;
            if (sx < 0 || sx >= cited.width || tx < 0 || tx >= current.width) continue;
            const source = (sy * cited.width + sx) * 4;
            const target = (ty * current.width + tx) * 4;
            total +=
                Math.abs((cited.rgba[source] ?? 0) - (current.rgba[target] ?? 0)) +
                Math.abs((cited.rgba[source + 1] ?? 0) - (current.rgba[target + 1] ?? 0)) +
                Math.abs((cited.rgba[source + 2] ?? 0) - (current.rgba[target + 2] ?? 0));
            count += 3;
        }
        // A candidate already worse than the best one is abandoned early.
        if (count > 0 && total / count > limit) return Infinity;
    }
    return count === 0 ? Infinity : total / count;
}

function patchSpread(image: DecodedRgbaImage, cx: number, cy: number): number {
    let minimum = 255;
    let maximum = 0;
    for (let dy = -PATCH_RADIUS; dy <= PATCH_RADIUS; dy += 1) {
        const y = cy + dy;
        if (y < 0 || y >= image.height) continue;
        for (let dx = -PATCH_RADIUS; dx <= PATCH_RADIUS; dx += 1) {
            const x = cx + dx;
            if (x < 0 || x >= image.width) continue;
            const index = (y * image.width + x) * 4;
            for (let channel = 0; channel < 3; channel += 1) {
                const value = image.rgba[index + channel] ?? 0;
                if (value < minimum) minimum = value;
                if (value > maximum) maximum = value;
            }
        }
    }
    return maximum - minimum;
}

/**
Where the point `(x, y)` of `cited` is in `current`, both in pixels of the
frames, which must have the same size.
*/
export function relocalizePoint(cited: DecodedRgbaImage, current: DecodedRgbaImage, x: number, y: number): RelocalizedPoint {
    if (cited.width !== current.width || cited.height !== current.height) return { status: "moved" };
    const cx = Math.round(x);
    const cy = Math.round(y);
    const unmoved = patchDifference(cited, current, cx, cy, 0, 0, Infinity);
    if (unmoved <= MATCH_THRESHOLD) return { status: "found", x, y, dx: 0, dy: 0 };
    if (patchSpread(cited, cx, cy) < FLAT_PATCH_SPREAD) return { status: "moved" };
    let best = { difference: Infinity, ox: 0, oy: 0, distance: Infinity };
    for (let oy = -RELOCALIZE_TOLERANCE_PX; oy <= RELOCALIZE_TOLERANCE_PX; oy += 1) {
        for (let ox = -RELOCALIZE_TOLERANCE_PX; ox <= RELOCALIZE_TOLERANCE_PX; ox += 1) {
            const distance = ox * ox + oy * oy;
            if (distance > RELOCALIZE_TOLERANCE_PX * RELOCALIZE_TOLERANCE_PX) continue;
            const difference = patchDifference(cited, current, cx, cy, ox, oy, Math.min(best.difference, MATCH_THRESHOLD));
            if (difference < best.difference || (difference === best.difference && distance < best.distance)) {
                best = { difference, ox, oy, distance };
            }
        }
    }
    if (best.difference > MATCH_THRESHOLD) return { status: "moved" };
    return { status: "found", x: x + best.ox, y: y + best.oy, dx: best.ox, dy: best.oy };
}
