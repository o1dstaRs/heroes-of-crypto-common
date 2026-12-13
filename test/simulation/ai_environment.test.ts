import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
    AI_SETTING_NAME,
    HOST_ONLY_SETTING_NAMES,
    aiSettingsSetIn,
} from "../../src/simulation/bot_seat/ai_environment";

/** Names common reads that are about where files live, never about a decision. */
const NOT_AI_SETTINGS = new Set([
    "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
    "HOC_CLIENT_ROOT",
    "HOC_IMAGES_LOC",
    "HOC_SERVER_LOC",
]);

const READS = [
    /process\.env\.([A-Z][A-Z0-9_]+)/g,
    /process\.env\["([A-Z][A-Z0-9_]+)"\]/g,
    /_ENV(?:_NAME)?\s*(?::\s*string\s*)?=\s*"([A-Z][A-Z0-9_]+)"/g,
];

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory).flatMap((name) => {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
        return /\.(?:ts|mjs)$/.test(name) ? [path] : [];
    });

describe("the AI settings a host checks before handing its bot seat away", () => {
    test("cover every environment name common reads", () => {
        const names = new Set<string>();
        for (const file of sourceFiles(new URL("../../src", import.meta.url).pathname)) {
            const text = readFileSync(file, "utf8");
            for (const pattern of READS) {
                for (const match of text.matchAll(pattern)) names.add(match[1]!);
            }
        }
        expect(names.size).toBeGreaterThan(200);
        const uncovered = [...names].filter((name) => !NOT_AI_SETTINGS.has(name) && !AI_SETTING_NAME.test(name));
        expect(uncovered).toEqual([]);
        for (const name of HOST_ONLY_SETTING_NAMES) expect(AI_SETTING_NAME.test(name)).toBe(true);
    });

    test("name the switches an environment sets, leaving out host-only and empty ones", () => {
        expect(
            aiSettingsSetIn({
                PATH: "/usr/bin",
                NODE_ENV: "production",
                HOC_BOT_SEARCH: "1",
                HOC_BOT_SEAT_THINK_MS: "10000",
                HOC_NATIVE_ROLLOUTS: "on",
                HOC_SIM_COMMON_SHA: "abc",
                V08_THROUGH_SHOT_LINE: "off",
                A19_SPLIT_SCREEN: " ",
                SEARCH_GATE: "1",
                HOC_A19_ZIG_DEEPENING: "0",
                V07_WAIT_WEIGHTS_LEFT: "{}",
            }),
        ).toEqual(["HOC_A19_ZIG_DEEPENING", "SEARCH_GATE", "V07_WAIT_WEIGHTS_LEFT", "V08_THROUGH_SHOT_LINE"]);
        expect(aiSettingsSetIn({ PATH: "/usr/bin", HOC_POSTGRES_HOST: "127.0.0.1" })).toEqual([]);
    });
});
