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

import { makeRng } from "../../src/simulation/army";
import {
    encodeSetupSide,
    SetupNet,
    setupNetWeightCount,
    type ISetupNetModel,
    type ISetupSide,
    type SetupTerrain,
} from "../../src/simulation/setup_net";

const random = makeRng(20261225);
const pick = (from: number, to: number): number => from + Math.floor(random() * (to - from + 1));

/** A net with random weights of about the size training gives them. */
function madeUpModel(width: number, selfs: number, ownPair: number, outputs: number): ISetupNetModel {
    const weights = new Float32Array(setupNetWeightCount(width, selfs, ownPair, outputs));
    for (let i = 0; i < weights.length; i++) weights[i] = (random() - 0.5) * 0.35;
    return { width, selfs, ownPair, outputs, weights };
}
function madeUpSide(left: boolean, map: number, stacks: number): ISetupSide {
    return {
        left,
        map,
        doctrine: pick(1, 3),
        artifacts: [pick(1, 12), pick(1, 12)],
        upgrades: [pick(0, 2), pick(0, 3), pick(0, 3), pick(0, 3), pick(0, 3), pick(0, 2)],
        synergies: random() < 0.5 ? [] : ["Life:2:1", "Might:1:3"],
        barrels: random() < 0.5 ? [] : [6, 9].map((y) => [left ? 5 : 10, y] as const),
        stacks: Array.from({ length: stacks }, () => {
            const x = pick(1, 4);
            return {
                creature: pick(1, 57),
                amount: pick(1, 180),
                x: left ? x : 15 - x,
                y: pick(1, 15),
                width: pick(1, 2),
                height: pick(1, 2),
                maxHp: pick(6, 280),
                attackType: pick(1, 4),
                initiative: pick(20, 80) / 10,
                steps: pick(20, 90) / 10,
                armor: pick(50, 400) / 10,
                attack: pick(50, 500) / 10,
                shots: random() < 0.4 ? pick(1, 20) : 0,
                luck: pick(-5, 10),
                morale: pick(-5, 20),
            };
        }),
    };
}
const STONES: SetupTerrain = [
    [7, 4, -1],
    [8, 4, -1],
    [6, 9, -1],
    [9, 12, -1],
];
const LAVA: SetupTerrain = Array.from({ length: 16 }, (_, i) => [6 + (i % 4), 6 + (i >> 2), -3] as const);

describe("the setup value net", () => {
    test("encodes a side with its larger stacks first and in its own frame", () => {
        const side = madeUpSide(false, 3, 2);
        const [a, b] = side.stacks;
        const barrels = [
            [10, 4],
            [10, 11],
        ] as const;
        const stacks = [
            { ...a, creature: 5, amount: 10, maxHp: 10, x: 12, y: 3, width: 1, height: 1 },
            { ...b, creature: 9, amount: 4, maxHp: 150, x: 14, y: 8, width: 2, height: 2 },
        ];
        const synergies = ["Nature:2:3"];
        const encoded = encodeSetupSide({ ...side, stacks, barrels, synergies, upgrades: [2, 1, 0, 0, 3, 1] });
        expect([...encoded.creatures.subarray(0, 2)]).toEqual([9, 5]);
        // A 2x2 stack's centre lies half a cell down and left of its anchor.
        expect([...encoded.places.subarray(0, 2)]).toEqual([13.5, 7.5]);
        expect(encoded.numbers[13]).toBeCloseTo((15 - 13.5) / 8 - 1, 6);
        expect([...encoded.side]).toEqual([...side.artifacts, side.doctrine, 2, 1, 0, 0, 3, 1, 0, 7, 0, 0, 1]);
        expect([encoded.barrelCount, ...encoded.barrels.subarray(0, 4)]).toEqual([2, 10, 4, 10, 11]);
        expect(encodeSetupSide({ ...side, barrels: [] }, encoded).barrelCount).toBe(0);
        expect(() => encodeSetupSide({ ...side, stacks: [] })).toThrow("0 stacks");
        expect(() => encodeSetupSide({ ...side, map: 2 })).toThrow("grid type 2");
    });

    test("does not depend on the order of the stacks, and seen in a mirror gives the other side the same chance", () => {
        // The server's setup_value.test.ts compares the native net with this one.
        const mirrored = (side: ISetupSide): ISetupSide => ({
            ...side,
            left: !side.left,
            barrels: side.barrels.map(([x, y]) => [15 - x, y] as const),
            stacks: side.stacks.map((stack) => ({ ...stack, x: 15 - stack.x + stack.width - 1 })),
        });
        for (const [width, selfs, ownPair, outputs] of [
            [32, 0, 9, 1],
            [64, 1, 9, 3],
            [32, 2, 10, 6],
        ] as const) {
            const model = madeUpModel(width, selfs, ownPair, outputs);
            const net = new SetupNet(model);
            const odds = (left: ISetupSide, right: ISetupSide, map: number, terrain: SetupTerrain) =>
                net.matchup(net.read(left), net.read(right), map, terrain);
            for (const [map, terrain] of [
                [1, []],
                [3, LAVA],
                [4, STONES],
            ] as [number, SetupTerrain][]) {
                const left = madeUpSide(true, map, pick(1, 14));
                const right = madeUpSide(false, map, pick(1, 14));
                const got = odds(left, right, map, terrain);
                expect(got).toHaveLength(outputs);
                const shuffled = { ...left, stacks: [...left.stacks].reverse() };
                odds(shuffled, right, map, terrain).forEach((z, i) => expect(z).toBeCloseTo(got[i], 4));
                // Each map's bias is all that tells the two seats apart.
                const flipped = terrain.map(([x, y, kind]) => [15 - x, y, kind] as const);
                const other = odds(mirrored(right), mirrored(left), map, flipped);
                const even = odds(left, mirrored(left), map, []);
                got.forEach((z, i) => expect(z + other[i]).toBeCloseTo(2 * even[i], 3));
            }
        }
        const model = madeUpModel(32, 1, 9, 2);
        expect(() => new SetupNet({ ...model, weights: model.weights.subarray(1) })).toThrow("weights");
    });
});
