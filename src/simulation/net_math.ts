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
 * The arithmetic of the value nets' reference evaluations (setup_net.ts, fight_net.ts), in plain TypeScript. The native
 * library computes the same with 32-bit vectors (zig/src/net_math.zig).
 */

/** A tensor of a model file: its name in the training code and its size. */
export type NetShape = readonly [name: string, rows: number, columns: number];

export const netWeightCount = (order: readonly NetShape[]): number =>
    order.reduce((sum, [, rows, columns]) => sum + rows * columns, 0);

const erf = (x: number): number => {
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const p =
        ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
        t *
        Math.exp(-x * x);
    return x < 0 ? p - 1 : 1 - p;
};
export const gelu = (x: number): number => 0.5 * x * (1 + erf(x * Math.SQRT1_2));

export interface ILinear {
    w: Float32Array;
    b: Float32Array;
    inputs: number;
    outputs: number;
}
export interface INorm {
    w: Float32Array;
    b: Float32Array;
}
export const linear = ({ w, b, inputs, outputs }: ILinear, x: ArrayLike<number>): Float64Array => {
    const out = new Float64Array(outputs);
    for (let i = 0; i < outputs; i++) {
        let sum = b[i];
        for (let j = 0; j < inputs; j++) sum += w[i * inputs + j] * x[j];
        out[i] = sum;
    }
    return out;
};
export const norm = ({ w, b }: INorm, x: Float64Array): Float64Array => {
    const mean = x.reduce((sum, v) => sum + v, 0) / x.length;
    const scale = 1 / Math.sqrt(x.reduce((sum, v) => sum + (v - mean) ** 2, 0) / x.length + 1e-5);
    return x.map((v, i) => (v - mean) * scale * w[i] + b[i]);
};
export const softmax = (scores: readonly number[]): number[] => {
    const top = Math.max(...scores);
    const exps = scores.map((s) => Math.exp(s - top));
    const sum = exps.reduce((a, b) => a + b, 0);
    return exps.map((e) => e / sum);
};

/** A model's tensors by their names; throws when its weights are not exactly the tensors of `order`. */
export class NetTensors {
    private readonly tensors = new Map<string, Float32Array>();
    public constructor(order: readonly NetShape[], weights: Float32Array) {
        const count = netWeightCount(order);
        if (count !== weights.length) throw new Error(`A net of ${weights.length} weights, not ${count}`);
        let at = 0;
        for (const [name, rows, columns] of order) {
            this.tensors.set(name, weights.subarray(at, (at += rows * columns)));
        }
    }
    public table(name: string): Float32Array {
        const tensor = this.tensors.get(name);
        if (!tensor) throw new Error(`No tensor ${name}`);
        return tensor;
    }
    public linear(name: string): ILinear {
        const b = this.table(`${name}.bias`);
        const w = this.table(`${name}.weight`);
        return { w, b, outputs: b.length, inputs: w.length / b.length };
    }
    public norm(name: string): INorm {
        return { w: this.table(`${name}.weight`), b: this.table(`${name}.bias`) };
    }
}
