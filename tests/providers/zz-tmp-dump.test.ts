import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

test("dump", () => {
    const file = createRequire(new URL("../../runtime/package.json", import.meta.url)).resolve("@jackwener/opencli/chatgpt");
    const lines = readFileSync(file, "utf8").split("\n");
    const ranges: [number, number][] = [
        [1575, 1720],
        [2110, 2160],
        [2640, 2880]
    ];
    for (const [a, b] of ranges) process.stdout.write(`\n=== ${a}\n${lines.slice(a - 1, b).join("\n")}\n`);
    lines.forEach((line, index) => {
        if (/local-chatgpt|conversationIdFromUrl\(|parseChatGPTConversationId\b|waitForChatGPTResponse|confirmSubmission\(|sendChatGPTMessage\(/u.test(line)) {
            process.stdout.write(`${index + 1}: ${line}\n`);
        }
    });
});
