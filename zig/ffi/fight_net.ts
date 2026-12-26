/*
 * bun:ffi binding of the fight value net (zig/src/fight_net.zig; the model and the TypeScript reference are in
 * src/simulation/fight_net.ts). Play needs none of it: a rollout request's `net` asks the library's own net. Research and
 * tests load further nets, whose `id` such a request may name, and read positions:
 *
 *   const net = new NativeFightNet(model);                        // throws when the library or the model is unusable
 *   const record = fightRecord(state, unitId);                    // the position's bytes with that unit to move
 *   const odds = net.value(record); net.free();
 */

import { dlopen, FFIType, ptr } from "bun:ffi";

import { HOC_LIB_PATH, requireHocLibrary, type HocState } from "./bridge";
import {
    FIGHT_NET_OUTPUTS,
    type IFightMovesModel,
    type IFightNetModel,
    type IFightOption,
} from "../../src/simulation/fight_net";

const P = FFIType.ptr;
const U32 = FFIType.u32;
const U64 = FFIType.u64;
const SYMBOLS = {
    hoc_fight_net_new: { args: [U32, U32, U32, P, U64], returns: U32 },
    hoc_fight_net_free: { args: [U32], returns: FFIType.void },
    hoc_fight_record: { args: [P, P, U64, P, U64], returns: U32 },
    hoc_fight_net_value: { args: [U32, P, U64, P], returns: U32 },
    hoc_fight_net_moves: { args: [U32, U32, U32, U32, P, U64], returns: U32 },
    hoc_fight_net_prefer: { args: [U32, P, U64, P, U64, P], returns: U32 },
} as const;
type FightSymbols = ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"];

const opened = new Map<string, FightSymbols>();
function symbolsOf(path: string): FightSymbols {
    let symbols = opened.get(path);
    if (!symbols) {
        // The bridge's checks (the file, its ABI) come first: they name the problem.
        requireHocLibrary(path);
        symbols = dlopen(path, SYMBOLS).symbols;
        opened.set(path, symbols);
    }
    return symbols;
}

/** The library's record of a loaded state with `actor` (a unit id) to move. */
export function fightRecord(state: HocState, actor: string, path = HOC_LIB_PATH): Uint8Array {
    const id = new TextEncoder().encode(actor);
    const buffer = new Uint8Array(16_384);
    const bytes = symbolsOf(path).hoc_fight_record(state.ptr as never, ptr(id), id.length, ptr(buffer), buffer.length);
    if (!bytes) throw new Error(`The native library has no record for unit ${actor}`);
    return buffer.slice(0, bytes);
}

export class NativeFightNet {
    /** The net's number in this library, for a request's `net`. */
    public readonly id: number;
    private readonly symbols: FightSymbols;
    private readonly out = new Float32Array(FIGHT_NET_OUTPUTS);

    /** Loads `model` with its move part, or takes the library's own net without one. */
    public constructor(model?: IFightNetModel, moves?: IFightMovesModel, path = HOC_LIB_PATH) {
        this.symbols = symbolsOf(path);
        this.id = 0;
        if (model) {
            const { width, layers, expand, weights } = model;
            this.id = this.symbols.hoc_fight_net_new(width, layers, expand, ptr(weights), weights.length);
            if (!this.id) throw new Error("The native library refused the fight net");
        }
        if (moves) {
            const { width, heads, expand, weights } = moves;
            if (!this.symbols.hoc_fight_net_moves(this.id, width, heads, expand, ptr(weights), weights.length)) {
                throw new Error("The native library refused the net's move part");
            }
        }
    }
    /** The outputs for the side of the record's acting stack. */
    public value(record: Uint8Array): number[] {
        if (!this.symbols.hoc_fight_net_value(this.id, ptr(record), record.length, ptr(this.out))) {
            throw new Error("The native library refused the record");
        }
        return [...this.out];
    }
    /** A score for each option of the record's acting stack. */
    public prefer(record: Uint8Array, options: readonly IFightOption[]): number[] {
        const numbers = new Float32Array(
            options.flatMap(({ kind, script, target = -1, to, aim = [99, 99], damage = 0, kills, spell = -1 }) => [
                kind,
                script ? 1 : 0,
                target,
                ...to,
                ...aim,
                damage,
                kills ? 1 : 0,
                spell,
            ]),
        );
        const scores = new Float32Array(options.length);
        const done = this.symbols.hoc_fight_net_prefer(
            this.id,
            ptr(record),
            record.length,
            ptr(numbers),
            options.length,
            ptr(scores),
        );
        if (!done) throw new Error("The native library refused the options");
        return [...scores];
    }
    public free(): void {
        if (this.id) this.symbols.hoc_fight_net_free(this.id);
    }
}
