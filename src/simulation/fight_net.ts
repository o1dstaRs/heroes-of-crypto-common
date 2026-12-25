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

/**
 * The fight value net: from one position in a fight, the chance that the side to move wins. The search of a ranked bot
 * seat asks it after a few turns of its rollouts instead of playing the script to the end. The server's
 * docs/ai_fight_value_research.md has its training and use.
 *
 * The native library plays the rollouts and evaluates the net inside them (zig/src/fight_net.zig), and holds the weights
 * of the live net. This module is the reference evaluation of a record, the bytes in which the library lays out a
 * position; the server's fight_value.test.ts keeps the two in step.
 */

import {
    gelu,
    linear,
    NetTensors,
    netWeightCount,
    norm,
    softmax,
    type ILinear,
    type INorm,
    type NetShape,
} from "./net_math";

/** A net in place of the search's own leaf: its rollouts stop after `turns` script turns and ask it. */
export interface ISearchLeafNet {
    /** A net the library loaded (zig/ffi/fight_net.ts); absent: the library's own. */
    readonly id?: number;
    readonly turns: number;
    /** Ask it on the way too, before every `every`-th script turn from the first, and average its answers; absent: never. */
    readonly every?: number;
}

export interface IFightNetModel {
    /** Width of a stack's vector: 32, 64, 96 or 128. */
    width: number;
    layers: number;
    /** Hidden numbers of a layer's feed-forward step, as a multiple of the width. */
    expand: number;
    /** Every tensor of `fightNetOrder`, row by row. */
    weights: Float32Array;
}

// A record: the position, then a block for each living stack.
const HEADER_BYTES = 208;
const STACK_BYTES = 256;
/** Where a block's 28 numbers, its statuses and its spells begin. */
const AT_NUMBERS = 16;
const AT_STATUSES = 128;
const STATUS_ROWS = 24;
const AT_SPELLS = 224;
const SPELL_ROWS = 10;
const NO_PLACE = 255;
const GRID = 16;

/**
 * Log odds that the side to move wins, then of what a search says: here, on average later in this lap and the next, and in
 * the two laps after. Last the casualty lead: its own share of the enemy killed less the share it lost.
 */
export const FIGHT_NET_OUTPUTS = 5;
const HEADS = 4;
const NUMBERS = 46;
const GLOBALS = 9;
const CREATURES = 60;
const STATUSES = 100;
const SPELLS = 60;
const ARTIFACTS = 24;
/** Rows of the bias tables for each pair of sides: free cells between two stacks, and those less a stack's steps. */
const GAPS = 16;
const REACHES = 15;

/** The model's tensors in the order of its weights, with the training code's names. */
export const fightNetOrder = (d: number, layers: number, expand: number): NetShape[] => {
    const layer = (name: string, outputs: number, inputs: number): NetShape[] => [
        [`${name}.weight`, outputs, inputs],
        [`${name}.bias`, 1, outputs],
    ];
    const normal = (name: string): NetShape[] => layer(name, d, 1);
    const block = (name: string): NetShape[] => [
        ...normal(`${name}.n1`),
        ...normal(`${name}.n2`),
        ...layer(`${name}.qkv`, 3 * d, d),
        ...layer(`${name}.o`, d, d),
        [`${name}.gap.weight`, 4 * GAPS, HEADS],
        [`${name}.r1.weight`, 4 * REACHES, HEADS],
        [`${name}.r2.weight`, 4 * REACHES, HEADS],
        ...layer(`${name}.f1`, expand * d, d),
        ...layer(`${name}.f2`, d, expand * d),
    ];
    return [
        ["cid.weight", 2 * CREATURES, d],
        ...layer("num", d, NUMBERS),
        ...layer("num2", d, d),
        ["items.weight", 3 * STATUSES + SPELLS, d],
        ["cells.weight", 6 * GRID * GRID, d],
        ["art.weight", 4 * ARTIFACTS, d],
        ...layer("glob", d, GLOBALS),
        ...Array.from({ length: layers }, (_, i) => block(`blocks.${i}`)).flat(),
        ...normal("norm"),
        ...layer("w", 1, d),
        ...layer("h1", 2 * d, 4 * d),
        ...layer("h2", FIGHT_NET_OUTPUTS, 2 * d),
    ];
};
export const fightNetWeightCount = (d: number, layers: number, expand: number): number =>
    netWeightCount(fightNetOrder(d, layers, expand));

const flag = (on: boolean | number): number => (on ? 1 : 0);
const log2 = (v: number): number => Math.log2(Math.max(v, 1e-3));
/** Rounded half to even, as the training code rounds. */
const rounded = (v: number): number => {
    const down = Math.floor(v);
    const rest = v - down;
    return rest > 0.5 || (rest === 0.5 && down % 2 !== 0) ? down + 1 : down;
};
const row = (v: number, shift: number, rows: number): number => Math.min(Math.max(rounded(v) + shift, 0), rows - 1);

interface IBlock {
    n1: INorm;
    n2: INorm;
    qkv: ILinear;
    o: ILinear;
    f1: ILinear;
    f2: ILinear;
    gap: Float32Array;
    mine: Float32Array;
    theirs: Float32Array;
}
interface IPlace {
    own: boolean;
    x: number;
    y: number;
    halfWidth: number;
    halfHeight: number;
    steps: number;
}

/** The reference: the same numbers as the native library's, in plain TypeScript. */
export class FightNet {
    private readonly tensors: NetTensors;
    private readonly blocks: IBlock[];
    private readonly width: number;
    public constructor({ width, layers, expand, weights }: IFightNetModel) {
        const tensors = new NetTensors(fightNetOrder(width, layers, expand), weights);
        this.tensors = tensors;
        this.width = width;
        this.blocks = Array.from({ length: layers }, (_, i) => {
            const name = `blocks.${i}`;
            return {
                n1: tensors.norm(`${name}.n1`),
                n2: tensors.norm(`${name}.n2`),
                qkv: tensors.linear(`${name}.qkv`),
                o: tensors.linear(`${name}.o`),
                f1: tensors.linear(`${name}.f1`),
                f2: tensors.linear(`${name}.f2`),
                gap: tensors.table(`${name}.gap.weight`),
                mine: tensors.table(`${name}.r1.weight`),
                theirs: tensors.table(`${name}.r2.weight`),
            };
        });
    }
    /** The outputs for the side of the record's acting stack. */
    public value(record: Uint8Array): number[] {
        const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
        const count = record[0];
        const block = (i: number): number => HEADER_BYTES + i * STACK_BYTES;
        const side = record[block(record[13]) + 1];
        const whole = this.position(record, view, side);
        const places: IPlace[] = [];
        let stacks: Float64Array[] = Array.from({ length: count }, (_, i) => {
            const { vector, place } = this.stack(record, view, block(i), side);
            places.push(place);
            return vector.map((v, e) => v + whole[e]);
        });
        for (const layer of this.blocks) stacks = this.attend(layer, stacks, places);
        stacks = stacks.map((x) => norm(this.tensors.norm("norm"), x));
        const weight = this.tensors.linear("w");
        const pools = [true, false].map((own) => {
            const members = stacks.filter((_, i) => places[i].own === own);
            const shares = members.length ? softmax(members.map((x) => linear(weight, x)[0])) : [];
            const sum = (f: (x: Float64Array, i: number, e: number) => number): number[] =>
                Array.from({ length: this.width }, (_, e) => members.reduce((s, x, i) => s + f(x, i, e), 0));
            return { mean: sum((x, i, e) => shares[i] * x[e]), total: sum((x, _i, e) => x[e] / 8) };
        });
        const [mine, theirs] = pools;
        const all = [...mine.mean.map((v, e) => v + whole[e]), ...theirs.mean, ...mine.total, ...theirs.total];
        return [...linear(this.tensors.linear("h2"), linear(this.tensors.linear("h1"), all).map(gelu))];
    }
    /** What the whole position adds to every stack: the lap, the map, blocked cells and both sides' artifacts. */
    private position(record: Uint8Array, view: DataView, side: number): Float64Array {
        const [, lap, untilNarrowing, extraLaps, map, previous, firstMade, hitsLeft, hitsRight] = record;
        const whole = linear(this.tensors.linear("glob"), [
            Math.min(lap, 12) / 6,
            untilNarrowing / 4,
            Math.min(extraLaps, 6) / 3,
            flag(map === 3),
            flag(map === 4),
            flag(previous === side),
            firstMade,
            (hitsLeft + hitsRight) / 10,
            flag(lap === 1),
        ]);
        const add = (table: string, at: number): void => this.addRow(whole, table, at, 1);
        // Columns count from the acting side's edge, rows from the nearer edge.
        for (let kind = 0; kind < 6; kind++) {
            for (let x = 0; x < GRID; x++) {
                const bits = view.getUint16(16 + 2 * (kind * GRID + x), true);
                const column = side === 1 ? GRID - 1 - x : x;
                for (let y = 0; y < GRID; y++) {
                    if (bits & (1 << y)) add("cells.weight", (kind * GRID + column) * GRID + Math.min(y, GRID - 1 - y));
                }
            }
        }
        // Its own Tier 1 and Tier 2 artifact, then the enemy's; the record holds RIGHT's (team 1) first.
        for (let k = 0; k < 4; k++) {
            const artifact = record[9 + (side === 1 ? k : (k + 2) % 4)];
            add("art.weight", k * ARTIFACTS + Math.min(artifact, ARTIFACTS - 1));
        }
        return whole;
    }
    private addRow(to: Float64Array, table: string, at: number, by: number): void {
        const values = this.tensors.table(table);
        for (let e = 0; e < this.width; e++) to[e] += values[at * this.width + e] * by;
    }
    private stack(
        record: Uint8Array,
        view: DataView,
        at: number,
        side: number,
    ): { vector: Float64Array; place: IPlace } {
        const n = (k: number): number => view.getFloat32(at + AT_NUMBERS + 4 * k, true);
        const [creature, team, width, height, column, baseY, , selected, movement, level, on, next, waiting] =
            record.subarray(at, at + 16);
        const x = column - (width - 1) / 2;
        const own = team === side;
        const place: IPlace = {
            own,
            x: side === 1 ? GRID - 1 - x : x,
            y: baseY - (height - 1) / 2,
            halfWidth: width / 2,
            halfHeight: height / 2,
            steps: Math.fround(n(4) + n(5)),
        };
        const alive = Math.max(n(0), 1);
        const queued = next !== NO_PLACE;
        const numbers = [
            log2(alive) / 4,
            (log2(alive) + log2(n(3))) / 6,
            log2(n(3)) / 4,
            n(2) / Math.max(n(3), 1),
            n(1) / Math.max(n(1) + alive, 1),
            place.steps / 5,
            n(6) / 10, // morale
            (n(7) + n(8)) / 10, // luck
            n(10) / 5, // initiative
            log2(1 + Math.max(n(11) + n(12), 0)) / 4, // armor
            log2(1 + Math.max(n(13), 0)) / 4,
            log2(1 + Math.max((n(14) + n(15)) * n(16), 0)) / 4, // attack
            log2(1 + (alive * (n(17) + n(18))) / 2) / 6, // damage
            (n(18) - n(17)) / Math.max(n(18) + n(17), 1),
            Math.min(n(19) + n(20), 20) / 10, // shots
            flag(n(19) > 0),
            n(21) / 10, // shot distance and range
            n(22) / 3,
            (n(23) + n(24)) / 50, // magic resist
            n(25) / 5, // stack and synergy power
            n(26) / 10,
            // Answered, waited, moved, waits, replied, walked, summoned.
            ...[1, 2, 4, 8, 16, 32, 64].map((bit) => flag(on & bit)),
            flag(queued),
            queued ? next / 10 : 0,
            flag(waiting > 0),
            Math.min(waiting, 10) / 10,
            flag(record[at + 14] > 0),
            Math.min(record[at + 15], 5) / 3,
            width - 1,
            height - 1,
            ...[1, 2, 3, 4].map((kind) => flag(selected === kind)),
            flag(movement === 2),
            level / 4,
            place.x / 8 - 1,
            Math.abs(place.y - 7.5) / 8,
            flag(own),
            flag(on & 128),
        ];
        const hidden = linear(this.tensors.linear("num"), numbers);
        const add = (item: number, by: number): void => this.addRow(hidden, "items.weight", item, by);
        // Statuses and spells are weighted rows of one table: a status's presence, strength and shortness, a spell's charges.
        for (let k = 0; k < STATUS_ROWS; k++) {
            const status = Math.min(record[at + AT_STATUSES + k], STATUSES - 1);
            if (!status) continue;
            const laps = record[at + AT_STATUSES + STATUS_ROWS + k];
            const power = view.getFloat16(at + AT_STATUSES + 2 * STATUS_ROWS + 2 * k, true);
            add(status, 1);
            add(status + STATUSES, (Math.sign(power) * Math.log1p(Math.abs(power))) / 4);
            if (laps < 12) add(status + 2 * STATUSES, 1 / Math.max(laps, 1));
        }
        for (let k = 0; k < SPELL_ROWS; k++) {
            const spell = Math.min(record[at + AT_SPELLS + k], SPELLS - 1);
            const charges = record[at + AT_SPELLS + SPELL_ROWS + k];
            if (spell && charges) add(spell + 3 * STATUSES, Math.log1p(charges));
        }
        const vector = linear(this.tensors.linear("num2"), hidden.map(gelu));
        this.addRow(vector, "cid.weight", Math.min(creature, CREATURES - 1) + (own ? CREATURES : 0), 1);
        return { vector, place };
    }
    /** Every stack attends to all, with a bias from how far they stand apart, then the feed-forward step. */
    private attend(block: IBlock, stacks: Float64Array[], places: IPlace[]): Float64Array[] {
        const d = this.width;
        const part = d / HEADS;
        const qkv = stacks.map((x) => linear(block.qkv, norm(block.n1, x)));
        return stacks.map((x, i) => {
            const me = places[i];
            const rows = places.map((other) => {
                const free = Math.max(
                    0,
                    Math.abs(me.x - other.x) - me.halfWidth - other.halfWidth + 1,
                    Math.abs(me.y - other.y) - me.halfHeight - other.halfHeight + 1,
                );
                const sides = 2 * flag(me.own) + flag(other.own);
                return {
                    gap: sides * GAPS + row(free, 0, GAPS),
                    mine: sides * REACHES + row(free - me.steps, 7, REACHES),
                    theirs: sides * REACHES + row(free - other.steps, 7, REACHES),
                };
            });
            const mix = new Float64Array(d);
            for (let head = 0; head < HEADS; head++) {
                const from = head * part;
                const shares = softmax(
                    rows.map(({ gap, mine, theirs }, j) => {
                        let dot = 0;
                        for (let e = 0; e < part; e++) dot += qkv[i][from + e] * qkv[j][d + from + e];
                        return (
                            dot / Math.sqrt(part) +
                            block.gap[gap * HEADS + head] +
                            block.mine[mine * HEADS + head] +
                            block.theirs[theirs * HEADS + head]
                        );
                    }),
                );
                for (let e = 0; e < part; e++) {
                    mix[from + e] = shares.reduce((sum, share, j) => sum + share * qkv[j][2 * d + from + e], 0);
                }
            }
            const moved = linear(block.o, mix).map((v, e) => v + x[e]);
            const fed = linear(block.f2, linear(block.f1, norm(block.n2, moved)).map(gelu));
            return fed.map((v, e) => v + moved[e]);
        });
    }
}
