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
    FIGHT_NET_OUTPUTS,
    fightMovesOrder,
    FightNet,
    fightNetWeightCount,
    type IFightMovesModel,
    type IFightNetModel,
    type IFightOption,
} from "../../src/simulation/fight_net";
import { netWeightCount } from "../../src/simulation/net_math";

const random = makeRng(20261225);
const pick = (from: number, to: number): number => from + Math.floor(random() * (to - from + 1));

/** Random weights of about the size training gives them. */
const madeUpWeights = (count: number): Float32Array =>
    Float32Array.from({ length: count }, () => (random() - 0.5) * 0.35);
const madeUpModel = (width: number, layers: number, expand: number): IFightNetModel => ({
    width,
    layers,
    expand,
    weights: madeUpWeights(fightNetWeightCount(width, layers, expand)),
});
/** A move part for a net of `net` numbers a stack. */
const madeUpMoves = (net: number, width: number, heads: number, expand: number): IFightMovesModel => ({
    width,
    heads,
    expand,
    weights: madeUpWeights(netWeightCount(fightMovesOrder(net, width, heads, expand))),
});

interface IStack {
    team: number;
    x: number;
    y: number;
    width: number;
    height: number;
    bytes: Uint8Array;
}
const HEADER = 208;
const BLOCK = 256;
/** A made-up position: the record's bytes from its stacks, each block's team, place and footprint filled in last. */
function recordOf(header: Uint8Array, stacks: readonly IStack[], acting: number): Uint8Array {
    const record = new Uint8Array(HEADER + BLOCK * stacks.length);
    record.set(header);
    record[0] = stacks.length;
    record[13] = acting;
    stacks.forEach(({ team, x, y, width, height, bytes }, i) => {
        const at = HEADER + BLOCK * i;
        record.set(bytes, at);
        record.set([team, width, height, x, y], at + 1);
        record[at + 10] = (bytes[10] & 127) | (i === acting ? 128 : 0);
    });
    return record;
}
function madeUpPosition(count: number): { header: Uint8Array; stacks: IStack[] } {
    const header = new Uint8Array(HEADER);
    header.set([0, pick(1, 9), pick(0, 4), pick(0, 3), 4, pick(1, 2), 1, 5, 5, pick(1, 12), 3, 7, pick(1, 12)]);
    const cells = new DataView(header.buffer);
    // Stones in the middle, a smoke cloud beside them.
    for (const x of [6, 9]) cells.setUint16(16 + 2 * x, 1 << pick(1, 14), true);
    cells.setUint16(16 + 2 * (4 * 16 + 7), 0b111 << 5, true);
    const stacks = Array.from({ length: count }, (_, i): IStack => {
        const bytes = new Uint8Array(BLOCK);
        const view = new DataView(bytes.buffer);
        const [amount, health, damage, attack] = [pick(1, 150), pick(5, 250), pick(1, 40), pick(5, 40)];
        bytes.set([pick(1, 57), 0, 0, 0, 0, 0, 1, pick(1, 4), pick(1, 2), pick(1, 4), pick(0, 127)]);
        bytes.set([i % 3 ? i : 255, i % 4 ? 255 : 2, 1, i === 1 ? 1 : 0, 0], 11);
        [amount, 3, health, health, pick(20, 80) / 10, 0.5, 4, 3, 1, 0, 3.5, 12, 0, 9].forEach((v, k) =>
            view.setFloat32(16 + 4 * k, v, true),
        );
        [attack, 1.5, 1, damage, damage + 4, i % 2 ? 0 : 12, 0, 6, 1, 10, 0, 3, 2].forEach((v, k) =>
            view.setFloat32(16 + 4 * (14 + k), v, true),
        );
        // Two statuses (one that lasts the fight, one that weakens) and a book of two spells.
        bytes.set([pick(1, 99), pick(1, 99)], 128);
        bytes.set([99, 2], 152);
        view.setFloat16(176, 12, true);
        view.setFloat16(178, -7.5, true);
        bytes.set([pick(1, 40), pick(1, 40)], 224);
        bytes.set([2, 1], 234);
        const [width, height] = [pick(1, 2), pick(1, 2)];
        return { team: 1 + (i % 2), x: pick(width - 1, 15), y: pick(height - 1, 15), width, height, bytes };
    });
    return { header, stacks };
}
/** Left and right changed places: teams, columns, artifacts and who moved last. */
function mirrored(header: Uint8Array, stacks: readonly IStack[]): { header: Uint8Array; stacks: IStack[] } {
    const flipped = header.slice();
    const after = new DataView(flipped.buffer);
    const before = new DataView(header.buffer);
    flipped[5] = 3 - header[5];
    flipped.set([header[11], header[12], header[9], header[10]], 9);
    for (let kind = 0; kind < 6; kind++) {
        for (let x = 0; x < 16; x++) {
            const bits = before.getUint16(16 + 2 * (kind * 16 + x), true);
            after.setUint16(16 + 2 * (kind * 16 + 15 - x), bits, true);
        }
    }
    return { header: flipped, stacks: stacks.map((s) => ({ ...s, team: 3 - s.team, x: 15 - s.x + s.width - 1 })) };
}
/** Upside down: rows count from the nearer edge. */
function turned(header: Uint8Array, stacks: readonly IStack[]): { header: Uint8Array; stacks: IStack[] } {
    const upturned = header.slice();
    const after = new DataView(upturned.buffer);
    const before = new DataView(header.buffer);
    for (let at = 16; at < HEADER; at += 2) {
        let bits = 0;
        for (let y = 0; y < 16; y++) if (before.getUint16(at, true) & (1 << y)) bits |= 1 << (15 - y);
        after.setUint16(at, bits, true);
    }
    return { header: upturned, stacks: stacks.map((s) => ({ ...s, y: 15 - s.y + s.height - 1 })) };
}
const near = (got: readonly number[], want: readonly number[], count = FIGHT_NET_OUTPUTS): void => {
    expect(got).toHaveLength(count);
    got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 9));
};

describe("the fight value net", () => {
    test("gives a position and its mirror images the same chances, whatever order the stacks come in", () => {
        // The server's fight_value.test.ts compares the native net with this one.
        for (const [width, layers, expand] of [
            [32, 1, 2],
            [64, 2, 2],
            [32, 3, 4],
        ] as const) {
            const net = new FightNet(madeUpModel(width, layers, expand));
            for (let round = 0; round < 4; round++) {
                const { header, stacks } = madeUpPosition(pick(2, 13));
                const acting = pick(0, stacks.length - 1);
                const want = net.value(recordOf(header, stacks, acting));
                near(net.value(recordOf(header, [...stacks].reverse(), stacks.length - 1 - acting)), want);
                const mirror = mirrored(header, stacks);
                near(net.value(recordOf(mirror.header, mirror.stacks, acting)), want);
                const turn = turned(header, stacks);
                near(net.value(recordOf(turn.header, turn.stacks, acting)), want);
            }
        }
    });

    test("reads what a stack is worth from its own numbers, and refuses a model of another size", () => {
        const model = madeUpModel(32, 1, 2);
        const net = new FightNet(model);
        const { header, stacks } = madeUpPosition(6);
        const before = net.value(recordOf(header, stacks, 0));
        const change = (edit: (bytes: Uint8Array, view: DataView) => void): readonly number[] => {
            const bytes = stacks[3].bytes.slice();
            edit(bytes, new DataView(bytes.buffer));
            return net.value(recordOf(header, stacks.with(3, { ...stacks[3], bytes }), 0));
        };
        // The number alive, a status's strength, a spell's charges; not the bytes the record leaves unused.
        expect(change((_, view) => view.setFloat32(16, 77, true))).not.toEqual(before);
        expect(change((_, view) => view.setFloat16(176, 40, true))).not.toEqual(before);
        expect(change((bytes) => bytes.fill(0, 224, 244))).not.toEqual(before);
        expect(change((bytes) => bytes.fill(9, 244))).toEqual(before);
        expect(() => new FightNet({ ...model, layers: 2 })).toThrow("weights");
    });

    test("scores the options of the unit to move by what they do, and alike for the mirror images", () => {
        const model = madeUpModel(32, 2, 2);
        const net = new FightNet(model, madeUpMoves(32, 32, 4, 2));
        for (let round = 0; round < 4; round++) {
            const { header, stacks } = madeUpPosition(pick(3, 13));
            const acting = pick(0, stacks.length - 1);
            const { width, height } = stacks[acting];
            const cell = (): [number, number] => [pick(width - 1, 15), pick(height - 1, 15)];
            const target = (acting + 1) % stacks.length;
            const options: IFightOption[] = [
                { kind: 1, to: [stacks[acting].x, stacks[acting].y], script: true },
                { kind: 3, to: cell(), target, damage: 120, kills: true },
                { kind: 3, to: cell(), target, damage: 120 },
                { kind: 5, to: cell() },
                { kind: 8, to: cell(), aim: [pick(0, 15), pick(0, 15)], spell: 7, damage: 40 },
            ];
            const scores = net.prefer(recordOf(header, stacks, acting), options);
            expect(new Set(scores).size).toBe(options.length);
            // The scores do not depend on the order of the stacks or of the options, or on which way the board is held.
            const last = stacks.length - 1;
            const reversed = options.map((o) => (o.target === undefined ? o : { ...o, target: last - o.target }));
            const back = recordOf(header, [...stacks].reverse(), last - acting);
            near(net.prefer(back, reversed.reverse()).reverse(), scores, options.length);
            const mirror = mirrored(header, stacks);
            const across = options.map(({ to, aim, ...rest }) => ({
                ...rest,
                to: [15 - to[0] + width - 1, to[1]] as const,
                ...(aim ? { aim: [15 - aim[0], aim[1]] as const } : {}),
            }));
            near(net.prefer(recordOf(mirror.header, mirror.stacks, acting), across), scores, options.length);
            const turn = turned(header, stacks);
            const upside = options.map(({ to, aim, ...rest }) => ({
                ...rest,
                to: [to[0], 15 - to[1] + height - 1] as const,
                ...(aim ? { aim: [aim[0], 15 - aim[1]] as const } : {}),
            }));
            near(net.prefer(recordOf(turn.header, turn.stacks, acting), upside), scores, options.length);
        }
        const { header, stacks } = madeUpPosition(4);
        expect(() => new FightNet(model).prefer(recordOf(header, stacks, 0), [])).toThrow("move part");
    });
});
