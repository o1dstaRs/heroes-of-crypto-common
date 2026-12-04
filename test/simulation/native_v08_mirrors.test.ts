/*
 * -----------------------------------------------------------------------------
 * This file is part of the common code of the Heroes of Crypto.
 *
 * Heroes of Crypto and Heroes of Crypto AI are registered trademarks.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 * -----------------------------------------------------------------------------
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { V08_A19_SOURCE_LEDGER } from "../../src/ai/versions/v0_8_a19_profile";

// The native v0.8 port (zig/src/v08) mirrors these TypeScript sources inside every native rollout. A change to one of
// them that the port does not follow makes native rollouts play differently from TypeScript without any error.
const MIRRORED_ROLES = [
    "native-v08-combat",
    "last-fuse-catalog",
    "ranged-target-selection",
    "ranged-action-validation",
    "last-fuse-estimates",
    "player-ranged-aim",
];

function mirroredPins(): Map<string, string> {
    const source = readFileSync(join(import.meta.dir, "..", "..", "zig", "src", "v08", "policy.zig"), "utf8");
    const table = /pub const MIRRORED_LEDGER = \[_\]MirroredPin\{([\s\S]*?)\n\};/.exec(source);
    if (!table) throw new Error("zig/src/v08/policy.zig has no MIRRORED_LEDGER table");
    const pins = new Map<string, string>();
    for (const match of table[1].matchAll(/\.role = "([^"]+)", \.sha256 = "([0-9a-f]{64})"/g)) {
        pins.set(match[1], match[2]);
    }
    return pins;
}

describe("native v0.8 port mirrors", () => {
    test("records the A19 source ledger pin of every TypeScript source it mirrors", () => {
        const pins = mirroredPins();
        expect([...pins.keys()].sort()).toEqual([...MIRRORED_ROLES].sort());
        for (const role of MIRRORED_ROLES) {
            const entry = V08_A19_SOURCE_LEDGER.find((candidate) => candidate.role === role);
            expect(entry).toBeDefined();
            // A failure here means the source changed after the port last followed it: port the change into
            // zig/src/v08 (or confirm it does not change what a rollout plays), then copy the new sha256 into
            // zig/src/v08/policy.zig's MIRRORED_LEDGER.
            expect({ role, source: entry?.source, sha256: pins.get(role) }).toEqual({
                role,
                source: entry?.source,
                sha256: entry?.sha256,
            });
        }
    });
});
