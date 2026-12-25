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
 * The setup value net: from both sides' openings (stacks with their cells, upgrades, artifacts, doctrines, synergies and
 * the map), the log odds that LEFT wins the fight. The server's docs/ai_setup_value_research.md has its training and use.
 *
 * This module holds the input encoding, the model format and the reference evaluation. The server evaluates nets with
 * the native library (zig/src/setup_net.zig through zig/ffi/setup_net.ts), more than ten times faster; the server's
 * setup_value.test.ts keeps the two in step.
 */

/** A stack on the board as the fight starts. */
export interface ISetupStack {
    creature: number;
    amount: number;
    /** The anchor cell (`baseCell`) and the footprint, which reaches down and left from it. */
    x: number;
    y: number;
    width: number;
    height: number;
    maxHp: number;
    /** AttackVals of its main attack. */
    attackType: number;
    initiative: number;
    steps: number;
    armor: number;
    attack: number;
    shots: number;
    luck: number;
    morale: number;
}

/** One seat's opening. */
export interface ISetupSide {
    stacks: readonly ISetupStack[];
    left: boolean;
    /** Placement, Armor, Might, Empower, Sniper, Movement levels. */
    upgrades: readonly number[];
    /** Tier-1 and Tier-2 artifacts, 0 for none. */
    artifacts: readonly [number, number];
    doctrine: number;
    /** "Faction:variant:level" for each active synergy. */
    synergies: readonly string[];
    /** Cells of its artifact barrels; they block the way as the map's stones do. */
    barrels: readonly (readonly [x: number, y: number])[];
    /** The grid type. */
    map: number;
}

/** The map's blocked cells between the sides: [x, y, -1] a stone, [x, y, -3] lava. */
export type SetupTerrain = readonly (readonly [number, number, number])[];

export interface ISetupNetModel {
    /** Width of a stack's vector: 32, 64, 96 or 128. */
    width: number;
    /** Own-side attention layers. */
    selfs: number;
    /** Numbers of an own-side pair: 9, or 10 with how far the other stack stands in front. */
    ownPair: number;
    outputs: number;
    /** Every tensor of `setupNetOrder`, row by row. */
    weights: Float32Array;
}

export const SETUP_MAX_STACKS = 14;
export const SETUP_NUMBERS = 17;
export const SETUP_SIDE_BYTES = 14;
export const SETUP_MAX_BARRELS = 4;
const HEADS = 4;
const PAIR_HIDDEN = 24;
const ENEMY_PAIR = 11;
/** Grid types as the nets number them: open, lava, stones. */
const MAPS: Readonly<Record<number, number>> = { 1: 0, 3: 1, 4: 2 };
const FACTIONS = ["Life", "Nature", "Chaos", "Might"];
/** Rows of the creature, artifact 1, artifact 2, doctrine, upgrade, synergy and map tables. */
const ROWS = [60, 20, 20, 4, 30, 48, 3];

type Shape = readonly [name: string, rows: number, columns: number];
const attentionShapes = (name: string, d: number, pair: number): Shape[] => [
    [`${name}.n1.weight`, 1, d],
    [`${name}.n1.bias`, 1, d],
    [`${name}.nk.weight`, 1, d],
    [`${name}.nk.bias`, 1, d],
    [`${name}.q.weight`, d, d],
    [`${name}.q.bias`, 1, d],
    [`${name}.k.weight`, 2 * d, d],
    [`${name}.k.bias`, 1, 2 * d],
    [`${name}.o.weight`, d, d],
    [`${name}.o.bias`, 1, d],
    [`${name}.b.0.weight`, PAIR_HIDDEN, pair],
    [`${name}.b.0.bias`, 1, PAIR_HIDDEN],
    [`${name}.b.2.weight`, 2 * HEADS, PAIR_HIDDEN],
    [`${name}.b.2.bias`, 1, 2 * HEADS],
    [`${name}.n2.weight`, 1, d],
    [`${name}.n2.bias`, 1, d],
    [`${name}.f.0.weight`, 2 * d, d],
    [`${name}.f.0.bias`, 1, 2 * d],
    [`${name}.f.3.weight`, d, 2 * d],
    [`${name}.f.3.bias`, 1, d],
];
/** The model's tensors in the order of its weights, with the training code's names. */
export const setupNetOrder = (d: number, selfs: number, ownPair: number, outputs: number): Shape[] => [
    ["emb.weight", ROWS[0], d],
    ["num.0.weight", d, SETUP_NUMBERS],
    ["num.0.bias", 1, d],
    ["num.2.weight", d, d],
    ["num.2.bias", 1, d],
    ["side.0.weight", ROWS[1], d],
    ["side.1.weight", ROWS[2], d],
    ["side.2.weight", ROWS[3], d],
    ["aug.weight", ROWS[4], d],
    ["syn.weight", ROWS[5], d],
    ["map.weight", ROWS[6], d],
    ...Array.from({ length: selfs }, (_, i) => attentionShapes(`selfs.${i}`, d, ownPair)).flat(),
    ...attentionShapes("cross.0", d, ENEMY_PAIR),
    ["out.weight", 1, d],
    ["out.bias", 1, d],
    ["w.weight", 1, d],
    ["w.bias", 1, 1],
    ["head.0.weight", 2 * d, 4 * d],
    ["head.0.bias", 1, 2 * d],
    ["head.3.weight", outputs, 2 * d],
    ["head.3.bias", 1, outputs],
    ["bias", 3, outputs],
];
export const setupNetWeightCount = (d: number, selfs: number, ownPair: number, outputs: number): number =>
    setupNetOrder(d, selfs, ownPair, outputs).reduce((sum, [, rows, columns]) => sum + rows * columns, 0);

/** A side as numbers, the larger stacks (amount x health) first; the same encoding as in training. */
export interface IEncodedSetupSide {
    stacks: number;
    creatures: Uint8Array;
    numbers: Float32Array;
    /** Centre x, centre y and steps of each stack. */
    places: Float32Array;
    /** Artifacts, doctrine, upgrade levels, synergies (0 for none) and map. */
    side: Uint8Array;
    left: boolean;
    /** x and y of each barrel. */
    barrels: Int8Array;
    barrelCount: number;
}
export const emptyEncodedSetupSide = (): IEncodedSetupSide => ({
    stacks: 0,
    creatures: new Uint8Array(SETUP_MAX_STACKS),
    numbers: new Float32Array(SETUP_MAX_STACKS * SETUP_NUMBERS),
    places: new Float32Array(SETUP_MAX_STACKS * 3),
    side: new Uint8Array(SETUP_SIDE_BYTES),
    left: true,
    barrels: new Int8Array(2 * SETUP_MAX_BARRELS),
    barrelCount: 0,
});
export const setupMap = (gridType: number): number => {
    const map = MAPS[gridType];
    if (map === undefined) throw new Error(`The setup nets do not know grid type ${gridType}`);
    return map;
};
/** Writes `side` into `to` (a reused buffer) and returns it. */
export function encodeSetupSide(side: ISetupSide, to = emptyEncodedSetupSide()): IEncodedSetupSide {
    const { stacks, left, barrels } = side;
    if (!stacks.length || stacks.length > SETUP_MAX_STACKS) throw new Error(`A side of ${stacks.length} stacks`);
    if (barrels.length > SETUP_MAX_BARRELS) throw new Error(`A side with ${barrels.length} barrels`);
    to.barrelCount = barrels.length;
    barrels.forEach((cell, i) => to.barrels.set(cell, i * 2));
    const order = stacks.map((_, i) => i);
    order.sort((a, b) => stacks[b].amount * stacks[b].maxHp - stacks[a].amount * stacks[a].maxHp || a - b);
    to.stacks = stacks.length;
    to.left = left;
    to.side.fill(0);
    to.side.set([...side.artifacts, side.doctrine, ...side.upgrades]);
    for (const synergy of side.synergies) {
        const [faction, variant, level] = synergy.split(":");
        const row = FACTIONS.indexOf(faction);
        if (row < 0) throw new Error(`Unknown synergy ${synergy}`);
        to.side[9 + row] = 1 + (Number(variant) - 1) * 4 + Math.min(Number(level), 4) - 1;
    }
    to.side[13] = setupMap(side.map);
    order.forEach((from, i) => {
        const s = stacks[from];
        const x = s.x - (s.width - 1) / 2;
        const y = s.y - (s.height - 1) / 2;
        to.creatures[i] = s.creature;
        to.places.set([x, y, s.steps], i * 3);
        to.numbers.set(
            [
                Math.log2(s.amount) / 4,
                Math.log2(s.amount * s.maxHp) / 6,
                Math.log2(s.maxHp) / 4,
                s.initiative / 5,
                s.steps / 5,
                s.armor / 10,
                Math.log2(1 + s.attack) / 4,
                s.shots > 0 ? 1 : 0,
                s.luck / 10,
                s.morale / 10,
                s.attackType === 2 || s.attackType === 3 ? 1 : 0,
                s.attackType >= 3 ? 1 : 0,
                s.amount === 1 ? 1 : 0,
                (left ? x : 15 - x) / 8 - 1,
                Math.abs(y - 7.5) / 8,
                s.width - 1,
                s.height - 1,
            ],
            i * SETUP_NUMBERS,
        );
    });
    return to;
}

// ---- the reference evaluation ----------------------------------------------------------------------------------------

const erf = (x: number): number => {
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const p =
        ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
        t *
        Math.exp(-x * x);
    return x < 0 ? p - 1 : 1 - p;
};
const gelu = (x: number): number => 0.5 * x * (1 + erf(x * Math.SQRT1_2));

interface ILinear {
    w: Float32Array;
    b: Float32Array;
    inputs: number;
    outputs: number;
}
interface INorm {
    w: Float32Array;
    b: Float32Array;
}
interface IAttention {
    n1: INorm;
    nk: INorm;
    q: ILinear;
    k: ILinear;
    o: ILinear;
    b0: ILinear;
    b2: ILinear;
    n2: INorm;
    f0: ILinear;
    f3: ILinear;
}
/** One side as a net reads it: everything that does not depend on the other side. */
export interface ISetupReading {
    n: number;
    barrels: ISetupSide["barrels"];
    places: Float32Array;
    x: Float64Array[];
    q: Float64Array[];
    kv: Float64Array[];
}

const linear = ({ w, b, inputs, outputs }: ILinear, x: ArrayLike<number>): Float64Array => {
    const out = new Float64Array(outputs);
    for (let i = 0; i < outputs; i++) {
        let sum = b[i];
        for (let j = 0; j < inputs; j++) sum += w[i * inputs + j] * x[j];
        out[i] = sum;
    }
    return out;
};
const norm = ({ w, b }: INorm, x: Float64Array): Float64Array => {
    const mean = x.reduce((sum, v) => sum + v, 0) / x.length;
    const scale = 1 / Math.sqrt(x.reduce((sum, v) => sum + (v - mean) ** 2, 0) / x.length + 1e-5);
    return x.map((v, i) => (v - mean) * scale * w[i] + b[i]);
};
const softmax = (scores: readonly number[]): number[] => {
    const top = Math.max(...scores);
    const exps = scores.map((s) => Math.exp(s - top));
    const sum = exps.reduce((a, b) => a + b, 0);
    return exps.map((e) => e / sum);
};
/** Blocked cells of one kind within 0.7 of the line between two centres, at most four, halved. */
function blocked(ax: number, ay: number, bx: number, by: number, terrain: SetupTerrain, kind: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    const length = Math.max(dx * dx + dy * dy, 1e-6);
    let count = 0;
    for (const [x, y, cell] of terrain) {
        if (cell !== kind) continue;
        const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / length));
        if ((ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2 < 0.49) count++;
    }
    return Math.min(4, count) / 2;
}

/** The reference: the same numbers as the native library's, in plain TypeScript. */
export class SetupNet {
    private readonly tensors = new Map<string, Float32Array>();
    private readonly selfs: IAttention[];
    private readonly cross: IAttention;
    public constructor(private readonly model: ISetupNetModel) {
        const { width, selfs, ownPair, outputs, weights } = model;
        let at = 0;
        for (const [name, rows, columns] of setupNetOrder(width, selfs, ownPair, outputs)) {
            this.tensors.set(name, weights.subarray(at, (at += rows * columns)));
        }
        if (at !== weights.length) throw new Error(`A setup net of ${weights.length} weights, not ${at}`);
        this.selfs = Array.from({ length: selfs }, (_, i) => this.attention(`selfs.${i}`));
        this.cross = this.attention("cross.0");
    }
    private linear(name: string): ILinear {
        const b = this.tensors.get(`${name}.bias`)!;
        const w = this.tensors.get(`${name}.weight`)!;
        return { w, b, outputs: b.length, inputs: w.length / b.length };
    }
    private norm(name: string): INorm {
        return { w: this.tensors.get(`${name}.weight`)!, b: this.tensors.get(`${name}.bias`)! };
    }
    private attention(name: string): IAttention {
        const l = (part: string): ILinear => this.linear(`${name}.${part}`);
        const n = (part: string): INorm => this.norm(`${name}.${part}`);
        return {
            n1: n("n1"),
            nk: n("nk"),
            q: l("q"),
            k: l("k"),
            o: l("o"),
            b0: l("b.0"),
            b2: l("b.2"),
            n2: n("n2"),
            f0: l("f.0"),
            f3: l("f.3"),
        };
    }
    /** X's stacks attend to Y's, then the feed-forward step; `extra` gives a pair's numbers after the nine geometric ones. */
    private attend(
        a: IAttention,
        X: ISetupReading,
        Y: ISetupReading,
        extra: (i: number, j: number) => number[],
    ): Float64Array[] {
        const { width: d } = this.model;
        const part = d / HEADS;
        return X.x.map((x, i) => {
            const [xx, xy, xs] = X.places.subarray(i * 3);
            const pairs = Y.x.map((_, j) => {
                const [yx, yy, ys] = Y.places.subarray(j * 3);
                const dx = Math.abs(xx - yx);
                const dy = Math.abs(xy - yy);
                const far = Math.sqrt(dx * dx + dy * dy + 1e-9);
                const numbers = [
                    dx / 8,
                    dy / 8,
                    far / 8,
                    Math.tanh((xs - far) / 2),
                    Math.tanh((ys - far) / 2),
                    Math.tanh((2 * xs - far) / 3),
                    Math.tanh((2 * ys - far) / 3),
                    Math.exp(-far / 2),
                    far < 1.6 ? 1 : 0,
                    ...extra(i, j),
                ];
                return linear(a.b2, linear(a.b0, numbers).map(gelu));
            });
            const mix = new Float64Array(d);
            for (let g = 0; g < HEADS; g++) {
                const from = g * part;
                const weights = softmax(
                    pairs.map((pair, j) => {
                        let dot = 0;
                        for (let e = 0; e < part; e++) dot += X.q[i][from + e] * Y.kv[j][from + e];
                        return dot / Math.sqrt(part) + pair[g];
                    }),
                );
                for (let e = 0; e < part; e++) {
                    mix[from + e] = weights.reduce(
                        (sum, w, j) => sum + w * (1 + Math.tanh(pairs[j][HEADS + g])) * Y.kv[j][d + from + e],
                        0,
                    );
                }
            }
            const moved = linear(a.o, mix).map((v, e) => v + x[e]);
            return linear(a.f3, linear(a.f0, norm(a.n2, moved)).map(gelu)).map((v, e) => v + moved[e]);
        });
    }
    private project(a: IAttention, reading: ISetupReading): void {
        reading.q = reading.x.map((x) => linear(a.q, norm(a.n1, x)));
        reading.kv = reading.x.map((x) => linear(a.k, norm(a.nk, x)));
    }
    public read(side: ISetupSide): ISetupReading {
        const { width: d, ownPair } = this.model;
        const { stacks: n, creatures, numbers, places, side: bytes, left } = encodeSetupSide(side);
        const common = new Float64Array(d);
        const add = (name: string, row: number): void => {
            const table = this.tensors.get(name)!;
            for (let e = 0; e < d; e++) common[e] += table[row * d + e];
        };
        add("side.0.weight", bytes[0]);
        add("side.1.weight", bytes[1]);
        add("side.2.weight", bytes[2]);
        for (let kind = 0; kind < 6; kind++) add("aug.weight", kind * 5 + bytes[3 + kind]);
        for (let faction = 0; faction < 4; faction++) add("syn.weight", faction * 12 + bytes[9 + faction]);
        add("map.weight", bytes[13]);
        const creature = this.tensors.get("emb.weight")!;
        const num0 = this.linear("num.0");
        const num2 = this.linear("num.2");
        const reading: ISetupReading = {
            n,
            barrels: side.barrels,
            places,
            q: [],
            kv: [],
            x: Array.from({ length: n }, (_, i) =>
                linear(num2, linear(num0, numbers.subarray(i * SETUP_NUMBERS, (i + 1) * SETUP_NUMBERS)).map(gelu)).map(
                    (v, e) => v + creature[creatures[i] * d + e] + common[e],
                ),
            ),
        };
        const front = left ? 0.25 : -0.25;
        const extra = (i: number, j: number): number[] =>
            ownPair > 9 ? [Math.tanh((places[j * 3] - places[i * 3]) * front)] : [];
        for (const layer of this.selfs) {
            this.project(layer, reading);
            reading.x = this.attend(layer, reading, reading, extra);
        }
        this.project(this.cross, reading);
        return reading;
    }
    private pool(stacks: readonly Float64Array[]): number[] {
        const z = stacks.map((x) => norm(this.norm("out"), x));
        const w = this.tensors.get("w.weight")!;
        const bias = this.tensors.get("w.bias")![0];
        const weights = softmax(z.map((v) => v.reduce((sum, value, e) => sum + value * w[e], bias)));
        const over = (f: (i: number, e: number) => number): number[] =>
            Array.from({ length: w.length }, (_, e) => z.reduce((sum, _v, i) => sum + f(i, e), 0));
        return [...over((i, e) => weights[i] * z[i][e]), ...over((i, e) => z[i][e] / 8)];
    }
    /** The model's outputs for LEFT. */
    public matchup(left: ISetupReading, right: ISetupReading, gridType: number, terrain: SetupTerrain): number[] {
        const map = setupMap(gridType);
        const cells: SetupTerrain = [
            ...terrain,
            ...[...left.barrels, ...right.barrels].map(([x, y]) => [x, y, -1] as const),
        ];
        const line = (i: number, j: number): number[] => {
            const [ax, ay] = left.places.subarray(i * 3);
            const [bx, by] = right.places.subarray(j * 3);
            return [blocked(ax, ay, bx, by, cells, -1), blocked(ax, ay, bx, by, cells, -3)];
        };
        const L = this.pool(this.attend(this.cross, left, right, line));
        const R = this.pool(this.attend(this.cross, right, left, (i, j) => line(j, i)));
        const head = (x: number[]): Float64Array =>
            linear(this.linear("head.3"), linear(this.linear("head.0"), x).map(gelu));
        const forward = head([...L, ...R]);
        const back = head([...R, ...L]);
        const bias = this.tensors.get("bias")!;
        const { outputs } = this.model;
        return Array.from({ length: outputs }, (_, i) => forward[i] - back[i] + bias[map * outputs + i]);
    }
}
