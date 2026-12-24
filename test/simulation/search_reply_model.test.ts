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

import {
    REPLY_ENUMERATION,
    REPLY_GATE,
    REPLY_ROLLOUTS,
    REPLY_SHORTLIST,
    replySeed,
} from "../../src/simulation/search_reply_model";

const zig = readFileSync(new URL("../../zig/src/rollout.zig", import.meta.url), "utf8");
const constant = (name: string): string => {
    const found = new RegExp(`^const ${name} = (.+);$`, "m").exec(zig);
    if (!found) throw new Error(`zig/src/rollout.zig has no ${name}`);
    return found[1]!;
};

describe("the reply model", () => {
    test("has the same constants as its native twin", () => {
        const { maxMoveDestinations, maxMeleePairs, maxShotAims, maxAreaThrowCells, enrichIncumbentMetadata } =
            REPLY_ENUMERATION;
        expect(constant("REPLY_OPTIONS")).toBe(
            `v08cand.Options{ .max_moves = ${maxMoveDestinations}, .max_melee = ${maxMeleePairs}, ` +
                `.max_shots = ${maxShotAims}, .max_throws = ${maxAreaThrowCells}, .enrich = ${enrichIncumbentMetadata} }`,
        );
        expect(constant("REPLY_SHORTLIST")).toBe(String(REPLY_SHORTLIST));
        expect(constant("REPLY_ROLLOUTS")).toBe(String(REPLY_ROLLOUTS));
        expect(constant("REPLY_GATE")).toBe(String(REPLY_GATE));
    });

    test("seeds its nested games as rollout.zig's replySeed", () => {
        expect(replySeed(0, 0, 1)).toBe(2246822507);
        expect(replySeed(123456789, 3, 2)).toBe(54595304);
        expect(replySeed(4294967295, 31, 7)).toBe(3724773869);
        expect(replySeed(2654435761, 0, 0)).toBe(4293315681);
    });
});
