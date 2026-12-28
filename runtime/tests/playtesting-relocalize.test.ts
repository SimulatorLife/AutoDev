import assert from "node:assert/strict";
import test from "node:test";

import { relocalizePoint } from "../src/playtesting/episode-tools/relocalize.ts";

/**
The furthest a patch may move and still be followed, in pixels of the frame.
The Runtime looks for the patch within that distance and refuses the input
when it does not find it, so this is the distance the public behaviour shows.
*/
const TOLERANCE_PX = 32;

/**
A white frame with a two-colour square, so the patch around it is not flat.
*/
function frameWithSquare(x: number, y: number, width = 200): { width: number; height: number; rgba: Uint8Array } {
    const height = 150;
    const rgba = new Uint8Array(width * height * 4).fill(255);
    for (let row = y; row < y + 20; row += 1) {
        for (let column = x; column < x + 20; column += 1) {
            const index = (row * width + column) * 4;
            const isInner = row >= y + 6 && row < y + 14 && column >= x + 6 && column < x + 14;
            rgba[index] = isInner ? 0 : 220;
            rgba[index + 1] = 0;
            rgba[index + 2] = isInner ? 220 : 0;
        }
    }
    return { width, height, rgba };
}

test("an unchanged point stays where it was", () => {
    const frame = frameWithSquare(50, 50);
    assert.deepEqual(relocalizePoint(frame, frame, 60, 60), { status: "found", x: 60, y: 60, dx: 0, dy: 0 });
});

test("a point follows its patch within the tolerance", () => {
    assert.deepEqual(relocalizePoint(frameWithSquare(50, 50), frameWithSquare(62, 45), 60, 60), { status: "found", x: 72, y: 55, dx: 12, dy: -5 });
});

test("a patch moved beyond the tolerance, or gone, is refused rather than guessed", () => {
    assert.deepEqual(relocalizePoint(frameWithSquare(50, 50), frameWithSquare(50 + TOLERANCE_PX, 50), 60, 60), {
        status: "found",
        x: 60 + TOLERANCE_PX,
        y: 60,
        dx: TOLERANCE_PX,
        dy: 0
    });
    assert.deepEqual(relocalizePoint(frameWithSquare(50, 50), frameWithSquare(50 + TOLERANCE_PX + 1, 50), 60, 60), { status: "moved" });
    const blank = { width: 200, height: 150, rgba: new Uint8Array(200 * 150 * 4).fill(255) };
    assert.deepEqual(relocalizePoint(frameWithSquare(50, 50), blank, 60, 60), { status: "moved" });
});

test("a flat patch is trusted only where it was", () => {
    const blank = { width: 200, height: 150, rgba: new Uint8Array(200 * 150 * 4).fill(255) };
    assert.deepEqual(relocalizePoint(blank, blank, 10, 10), { status: "found", x: 10, y: 10, dx: 0, dy: 0 });
    const tinted = { width: 200, height: 150, rgba: new Uint8Array(200 * 150 * 4).fill(40) };
    assert.deepEqual(relocalizePoint(blank, tinted, 10, 10), { status: "moved" });
});

test("frames of different sizes never match", () => {
    assert.deepEqual(relocalizePoint(frameWithSquare(50, 50), frameWithSquare(50, 50, 210), 60, 60), { status: "moved" });
});
