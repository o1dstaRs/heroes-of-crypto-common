/*
 * bun:ffi binding of the setup value net (zig/src/setup_net.zig; the encoding and the TypeScript reference are in
 * src/simulation/setup_net.ts). The exports use their own handles and need no engine.
 *
 *   const net = new NativeSetupNet(model);                        // throws when the library or the model is unusable
 *   const others = openings.map((side) => net.read(side));        // the other seat's sides, read once
 *   const odds = net.against(mine, others, gridType, terrain);    // `outputs` numbers for LEFT each
 *   others.forEach((side) => side.free()); net.free();
 */

import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";

import { HOC_LIB_PATH, requireHocLibrary } from "./bridge";
import {
    emptyEncodedSetupSide,
    encodeSetupSide,
    setupMap,
    type IEncodedSetupSide,
    type ISetupNetModel,
    type ISetupSide,
    type SetupTerrain,
} from "../../src/simulation/setup_net";

const P = FFIType.ptr;
const U32 = FFIType.u32;
const SYMBOLS = {
    hoc_setup_net_new: { args: [U32, U32, U32, U32, P, FFIType.u64], returns: P },
    hoc_setup_net_free: { args: [P], returns: FFIType.void },
    hoc_setup_side_new: { args: [P, U32, P, P, P, P, U32, P, U32], returns: P },
    hoc_setup_side_free: { args: [P], returns: FFIType.void },
    hoc_setup_net_against: {
        args: [P, U32, P, P, P, P, U32, P, U32, P, U32, U32, P, U32, P],
        returns: FFIType.i32,
    },
} as const;
type SetupSymbols = ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"];
/** An address as bun:ffi returns it. */
type Handle = Pointer | bigint;

const opened = new Map<string, SetupSymbols>();
function symbolsOf(path: string): SetupSymbols {
    let symbols = opened.get(path);
    if (!symbols) {
        // The bridge's checks (the file, its ABI) come first: they name the problem.
        requireHocLibrary(path);
        symbols = dlopen(path, SYMBOLS).symbols;
        opened.set(path, symbols);
    }
    return symbols;
}

/** A side read by one net. */
export class NativeSetupSide {
    public constructor(
        private readonly symbols: SetupSymbols,
        private handle: Handle | null,
    ) {}
    /** The library's pointer; throws once freed. */
    public get pointer(): Handle {
        if (this.handle === null) throw new Error("A freed setup side");
        return this.handle;
    }
    public free(): void {
        if (this.handle !== null) this.symbols.hoc_setup_side_free(this.handle);
        this.handle = null;
    }
}

export class NativeSetupNet {
    public readonly outputs: number;
    private readonly symbols: SetupSymbols;
    private handle: Handle | null;
    private readonly buffer = emptyEncodedSetupSide();
    private grounds = new WeakMap<SetupTerrain, Int8Array>();
    private others = new BigUint64Array(16);
    private values = new Float32Array(16 * 8);

    public constructor(model: ISetupNetModel, path = HOC_LIB_PATH) {
        const { width, selfs, ownPair, outputs, weights } = model;
        this.symbols = symbolsOf(path);
        this.outputs = outputs;
        this.handle = this.symbols.hoc_setup_net_new(width, selfs, ownPair, outputs, ptr(weights), weights.length);
        if (this.handle === null) throw new Error("The native library refused the setup net");
    }
    private get net(): Handle {
        if (this.handle === null) throw new Error("A freed setup net");
        return this.handle;
    }
    private encode(side: ISetupSide): IEncodedSetupSide {
        return encodeSetupSide(side, this.buffer);
    }
    public read(side: ISetupSide): NativeSetupSide {
        const { stacks, creatures, numbers, places, side: bytes, barrels, barrelCount } = this.encode(side);
        const handle = this.symbols.hoc_setup_side_new(
            this.net,
            stacks,
            ptr(creatures),
            ptr(numbers),
            ptr(places),
            ptr(bytes),
            side.left ? 1 : 0,
            ptr(barrels),
            barrelCount,
        );
        if (handle === null) throw new Error("The native library refused a side");
        return new NativeSetupSide(this.symbols, handle);
    }
    private ground(terrain: SetupTerrain): Int8Array {
        let cells = this.grounds.get(terrain);
        if (!cells) {
            // At least one cell's room: an empty array has no address.
            cells = new Int8Array(Math.max(3, terrain.length * 3));
            terrain.forEach((cell, i) => cells!.set(cell, i * 3));
            this.grounds.set(terrain, cells);
        }
        return cells;
    }
    /** `side` against sides of the other seat: `outputs` numbers for LEFT each, in a buffer the next call reuses. */
    public against(
        side: ISetupSide,
        others: readonly NativeSetupSide[],
        gridType: number,
        terrain: SetupTerrain,
    ): Float32Array {
        if (others.length > this.others.length) {
            this.others = new BigUint64Array(others.length);
            this.values = new Float32Array(others.length * 8);
        }
        others.forEach((other, i) => (this.others[i] = BigInt(other.pointer)));
        const { stacks, creatures, numbers, places, side: bytes, barrels, barrelCount } = this.encode(side);
        const written = this.symbols.hoc_setup_net_against(
            this.net,
            stacks,
            ptr(creatures),
            ptr(numbers),
            ptr(places),
            ptr(bytes),
            side.left ? 1 : 0,
            ptr(barrels),
            barrelCount,
            ptr(this.others),
            others.length,
            setupMap(gridType),
            ptr(this.ground(terrain)),
            terrain.length,
            ptr(this.values),
        );
        if (written !== this.outputs) throw new Error("The native library refused a setup");
        return this.values.subarray(0, others.length * this.outputs);
    }
    public free(): void {
        if (this.handle !== null) this.symbols.hoc_setup_net_free(this.handle);
        this.handle = null;
    }
}
