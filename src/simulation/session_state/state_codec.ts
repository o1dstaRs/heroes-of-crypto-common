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

import Denque from "denque";

/**
 * JSON-safe codec for the battle-state field bags (see battle_snapshot.ts): everything the snapshot
 * captures is primitives, Arrays, plain objects, Maps, Sets, Denques and typed arrays — exactly the
 * closed set encoded here with type tags. Class instances are deliberately NOT round-tripped by this
 * codec: the restore path reconstructs them through their factories and overlays these plain fields,
 * so prototypes always come from live code, never from disk.
 */

const TAG = "__hocState";

type Encoded =
    | null
    | boolean
    | number
    | string
    | Encoded[]
    | { [key: string]: Encoded }
    | { [TAG]: string; v?: Encoded; k?: Encoded[]; e?: Encoded[] };

export const encodeState = (value: unknown): Encoded => {
    if (value === undefined) {
        return { [TAG]: "undef" };
    }
    if (value === null || typeof value === "boolean" || typeof value === "string") {
        return value as Encoded;
    }
    if (typeof value === "number") {
        if (Number.isNaN(value)) {
            return { [TAG]: "nan" };
        }
        if (value === Infinity) {
            return { [TAG]: "inf" };
        }
        if (value === -Infinity) {
            return { [TAG]: "-inf" };
        }
        return value;
    }
    if (typeof value !== "object") {
        // functions/symbols have no place in persisted state — encode as absent.
        return { [TAG]: "undef" };
    }
    if (value instanceof Map) {
        const keys: Encoded[] = [];
        const entries: Encoded[] = [];
        for (const [key, entry] of value as Map<unknown, unknown>) {
            keys.push(encodeState(key));
            entries.push(encodeState(entry));
        }
        return { [TAG]: "map", k: keys, e: entries };
    }
    if (value instanceof Set) {
        return { [TAG]: "set", e: [...(value as Set<unknown>)].map(encodeState) };
    }
    if (value instanceof Denque) {
        return { [TAG]: "denque", e: (value as Denque<unknown>).toArray().map(encodeState) };
    }
    if (ArrayBuffer.isView(value)) {
        const view = value as unknown as { constructor: { name: string } } & ArrayLike<number>;
        return { [TAG]: `ta:${view.constructor.name}`, e: Array.from(view).map((n) => encodeState(n)) };
    }
    if (Array.isArray(value)) {
        return value.map(encodeState);
    }
    const out: { [key: string]: Encoded } = {};
    for (const key of Object.keys(value as object)) {
        out[key] = encodeState((value as Record<string, unknown>)[key]);
    }
    return out;
};

const TYPED_ARRAYS: Record<string, new (values: number[]) => unknown> = {
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    Float64Array,
};

export const decodeState = (value: Encoded): unknown => {
    if (value === null || typeof value !== "object") {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(decodeState);
    }
    const tag = (value as Record<string, unknown>)[TAG] as string | undefined;
    if (tag === undefined) {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
            out[key] = decodeState((value as Record<string, Encoded>)[key]);
        }
        return out;
    }
    if (tag === "undef") {
        return undefined;
    }
    if (tag === "nan") {
        return NaN;
    }
    if (tag === "inf") {
        return Infinity;
    }
    if (tag === "-inf") {
        return -Infinity;
    }
    if (tag === "map") {
        const keys = ((value as { k?: Encoded[] }).k ?? []).map(decodeState);
        const entries = ((value as { e?: Encoded[] }).e ?? []).map(decodeState);
        const map = new Map<unknown, unknown>();
        for (let i = 0; i < keys.length; i++) {
            map.set(keys[i], entries[i]);
        }
        return map;
    }
    if (tag === "set") {
        return new Set(((value as { e?: Encoded[] }).e ?? []).map(decodeState));
    }
    if (tag === "denque") {
        return new Denque(((value as { e?: Encoded[] }).e ?? []).map(decodeState));
    }
    if (tag.startsWith("ta:")) {
        const ctor = TYPED_ARRAYS[tag.slice(3)];
        const numbers = (((value as { e?: Encoded[] }).e ?? []).map(decodeState) as number[]) ?? [];
        return ctor ? new ctor(numbers) : numbers;
    }
    return undefined;
};

export const serializeState = (value: unknown): string => JSON.stringify(encodeState(value));
export const deserializeState = (text: string): unknown => decodeState(JSON.parse(text) as Encoded);
