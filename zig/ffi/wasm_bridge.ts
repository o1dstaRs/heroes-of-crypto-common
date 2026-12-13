/*
 * The Zig bridge as WebAssembly, for a browser (or any host without bun:ffi). `cd zig && zig build wasm -Drelease=true`
 * writes zig-out/bin/hocsim.wasm: the C ABI of zig/src/ffi.zig as a wasm32-wasi reactor. This module instantiates it and
 * binds the bridge_core wrappers to it, so a browser runs the same engine, rollouts and self-test as the server's shared
 * library. Imports nothing from Bun or Node.
 *
 *   const lib = await instantiateHocWasm(fetch(wasmUrl), "hocsim.wasm");
 *   const engine = hocWasmEngine(lib, { commonSha });     // null (logged) when the module fails its self-test
 *
 * The module takes two things from its host. `env.hoc_host_exp` is the host's own Math.exp: the learned leaves'
 * sigmoid must match the TypeScript search bit for bit, and in a browser that search calls the browser's Math.exp. The
 * WASI clock is performance.now(), the clock of rollouts' deadlines (HocEngine.nowNs). Every other WASI call answers
 * ENOSYS, except stdout and stderr writes, which go to the console (a Zig panic message).
 *
 * Buffers: a WebAssembly module cannot read the host's memory, so each call copies its byte buffers into the module's
 * memory (hoc_alloc), and copies them back afterwards for the calls that write into them.
 */

import { HOC_ABI_VERSION, HocEngine, HocError, selfTestHocLibrary } from "./bridge_core";
import type { HocPointer, IHocBuildInfo, IHocSelfTestReport, IHocSymbols, ILoadedLibrary } from "./bridge_core";

const WASI_ENOSYS = 52;
const WASI_EBADF = 8;

interface IHocWasmExports {
    readonly memory: WebAssembly.Memory;
    hoc_alloc(len: number): number;
    hoc_dealloc(ptr: number, len: number): void;
    hoc_abi_version(): number;
    hoc_now_ns(): bigint;
    hoc_engine_new(): number;
    hoc_engine_free(engine: number): void;
    hoc_last_error(engine: number): number;
    hoc_state_load(engine: number, json: number, len: number): number;
    hoc_state_clone(engine: number, state: number): number;
    hoc_state_free(engine: number, state: number): void;
    hoc_state_digest_json(engine: number, state: number, out: number, cap: number): bigint;
    hoc_state_check_digest(engine: number, state: number, json: number, len: number): number;
    hoc_play_v01(engine: number, state: number, maxLaps: number, out: number): number;
    hoc_rollouts(
        engine: number,
        state: number,
        json: number,
        len: number,
        out: number,
        cap: number,
        deadlineNs: bigint,
    ): number;
    hoc_rollout_stats(engine: number, out: number): number;
    hoc_rollout_pairs(engine: number, out: number, cap: number): number;
    hoc_build_info(): number;
    hoc_scope_manifest(name: number, len: number): number;
    hoc_exp(x: number): number;
    hoc_self_test(engine: number): number;
}

const decoder = new TextDecoder();

/** The WASI imports the module lists: a clock, console writes, ENOSYS for the rest. */
function wasiImports(module: WebAssembly.Module, memory: () => WebAssembly.Memory): Record<string, unknown> {
    const origin = performance.now();
    const pending: Record<number, string> = {};
    const implemented: Record<string, (...args: never[]) => number> = {
        clock_time_get: (_id: number, _precision: bigint, out: number) => {
            const ns = BigInt(Math.round((performance.now() - origin) * 1e6));
            new DataView(memory().buffer).setBigUint64(out, ns, true);
            return 0;
        },
        fd_write: (fd: number, iovs: number, count: number, written: number) => {
            if (fd !== 1 && fd !== 2) return WASI_EBADF;
            const view = new DataView(memory().buffer);
            let total = 0;
            let text = "";
            for (let i = 0; i < count; i++) {
                const ptr = view.getUint32(iovs + i * 8, true);
                const len = view.getUint32(iovs + i * 8 + 4, true);
                text += decoder.decode(new Uint8Array(memory().buffer, ptr, len));
                total += len;
            }
            const lines = ((pending[fd] ?? "") + text).split("\n");
            pending[fd] = lines.pop() ?? "";
            for (const line of lines) console.error(`[hocsim.wasm] ${line}`);
            view.setUint32(written, total, true);
            return 0;
        },
    };
    const imports: Record<string, unknown> = {};
    for (const entry of WebAssembly.Module.imports(module)) {
        if (entry.module !== "wasi_snapshot_preview1" || entry.kind !== "function") continue;
        imports[entry.name] = implemented[entry.name] ?? (() => WASI_ENOSYS);
    }
    return imports;
}

/** The IHocSymbols of an instance: every buffer copied into the module's memory around the call. */
function wasmSymbols(x: IHocWasmExports): IHocSymbols {
    const text = (ptr: number): string | null => {
        if (!ptr) return null;
        const bytes = new Uint8Array(x.memory.buffer);
        let end = ptr;
        while (bytes[end] !== 0) end++;
        return decoder.decode(bytes.subarray(ptr, end));
    };
    const withBuffer = <T>(view: ArrayBufferView | null, call: (ptr: number) => T): T => {
        if (!view) return call(0);
        const len = view.byteLength;
        const ptr = x.hoc_alloc(len);
        if (!ptr) throw new HocError(`hocsim.wasm: out of memory for a ${len}-byte buffer`);
        try {
            new Uint8Array(x.memory.buffer, ptr, len).set(new Uint8Array(view.buffer, view.byteOffset, len));
            const result = call(ptr);
            // The module may have grown its memory during the call: take a fresh view.
            new Uint8Array(view.buffer, view.byteOffset, len).set(new Uint8Array(x.memory.buffer, ptr, len));
            return result;
        } finally {
            x.hoc_dealloc(ptr, len);
        }
    };
    const pointer = (ptr: number): HocPointer | null => (ptr ? ptr : null);
    return {
        hoc_abi_version: () => x.hoc_abi_version(),
        hoc_now_ns: () => x.hoc_now_ns(),
        hoc_engine_new: () => pointer(x.hoc_engine_new()),
        hoc_engine_free: (engine) => x.hoc_engine_free(engine),
        hoc_last_error: (engine) => text(x.hoc_last_error(engine)),
        hoc_state_load: (engine, json, len) => withBuffer(json, (ptr) => pointer(x.hoc_state_load(engine, ptr, len))),
        hoc_state_clone: (engine, state) => pointer(x.hoc_state_clone(engine, state)),
        hoc_state_free: (engine, state) => x.hoc_state_free(engine, state ?? 0),
        hoc_state_digest_json: (engine, state, out, cap) =>
            withBuffer(out, (ptr) => x.hoc_state_digest_json(engine, state, ptr, cap)),
        hoc_state_check_digest: (engine, state, json, len) =>
            withBuffer(json, (ptr) => x.hoc_state_check_digest(engine, state, ptr, len)),
        hoc_play_v01: (engine, state, maxLaps, out) =>
            withBuffer(out, (ptr) => x.hoc_play_v01(engine, state, maxLaps, ptr)),
        hoc_rollouts: (engine, state, json, len, out, cap, deadlineNs) =>
            withBuffer(json, (jsonPtr) =>
                withBuffer(out, (outPtr) =>
                    x.hoc_rollouts(engine, state, jsonPtr, len, outPtr, cap, BigInt(deadlineNs)),
                ),
            ),
        hoc_rollout_stats: (engine, out) => withBuffer(out, (ptr) => x.hoc_rollout_stats(engine, ptr)),
        hoc_rollout_pairs: (engine, out, cap) => withBuffer(out, (ptr) => x.hoc_rollout_pairs(engine, ptr, cap)),
        hoc_build_info: () => text(x.hoc_build_info()),
        hoc_scope_manifest: (name, len) => withBuffer(name, (ptr) => text(x.hoc_scope_manifest(ptr, len))),
        hoc_exp: (value) => x.hoc_exp(value),
        hoc_self_test: (engine) => x.hoc_self_test(engine),
    };
}

/** Binds an instantiated module; throws HocError on another ABI. */
function libraryOf(instance: WebAssembly.Instance, name: string): ILoadedLibrary {
    const exports = instance.exports as unknown as IHocWasmExports;
    const abi = exports.hoc_abi_version();
    if (abi !== HOC_ABI_VERSION) {
        throw new HocError(`${name} ABI ${abi} != binding ${HOC_ABI_VERSION}: rebuild the module`);
    }
    const symbols = wasmSymbols(exports);
    const buildInfo = JSON.parse(String(symbols.hoc_build_info())) as IHocBuildInfo;
    return { path: name, symbols, buildInfo };
}

function importsFor(module: WebAssembly.Module): { imports: WebAssembly.Imports; bind(i: WebAssembly.Instance): void } {
    let memory: WebAssembly.Memory | undefined;
    const imports = {
        wasi_snapshot_preview1: wasiImports(module, () => memory!),
        env: { hoc_host_exp: Math.exp },
    } as WebAssembly.Imports;
    return { imports, bind: (instance) => (memory = (instance.exports as unknown as IHocWasmExports).memory) };
}

/**
 * Instantiates the module from its bytes, a compiled module, or a fetch Response (streamed when the server sends
 * application/wasm). Rejects with HocError when the module has another ABI.
 */
export async function instantiateHocWasm(
    source: BufferSource | WebAssembly.Module | Response | Promise<Response>,
    name = "hocsim.wasm",
): Promise<ILoadedLibrary> {
    const resolved = await source;
    let module: WebAssembly.Module;
    if (resolved instanceof WebAssembly.Module) module = resolved;
    else if (typeof Response !== "undefined" && resolved instanceof Response) {
        if (!resolved.ok) throw new HocError(`${name}: HTTP ${resolved.status}`);
        module = await WebAssembly.compile(await resolved.arrayBuffer());
    } else module = await WebAssembly.compile(resolved as BufferSource);
    const { imports, bind } = importsFor(module);
    const instance = await WebAssembly.instantiate(module, imports);
    bind(instance);
    return libraryOf(instance, name);
}

/** instantiateHocWasm without promises, for a worker or a test that holds the compiled module already. */
export function instantiateHocWasmSync(module: WebAssembly.Module, name = "hocsim.wasm"): ILoadedLibrary {
    const { imports, bind } = importsFor(module);
    const instance = new WebAssembly.Instance(module, imports);
    bind(instance);
    return libraryOf(instance, name);
}

export interface IHocWasmEngineOptions {
    /** the common commit the TypeScript beside it was built from; a module built from another is refused */
    commonSha?: string;
    /** run the self-test before the first use (default true) */
    selfTest?: boolean;
    /** where the refusal message goes (default console.error) */
    log?: (message: string) => void;
}

/** The self-test of an instantiated module (its commit, Math.exp, the compiled-in rollouts). */
export function selfTestHocWasm(lib: ILoadedLibrary, commonSha?: string): IHocSelfTestReport {
    return selfTestHocLibrary(lib, commonSha);
}

/**
 * The fail-safe entry, as loadHocEngine is for the shared library: a new engine on the module, or null (logged) when it
 * was built from another common commit or fails its self-test. Never throws.
 */
export function hocWasmEngine(lib: ILoadedLibrary, opts: IHocWasmEngineOptions = {}): HocEngine | null {
    try {
        if (opts.selfTest ?? true) {
            const report = selfTestHocLibrary(lib, opts.commonSha);
            if (!report.ok) {
                (opts.log ?? console.error)(`[hocsim] ${lib.path} off: ${report.reason}`);
                return null;
            }
        } else if (opts.commonSha !== undefined && lib.buildInfo.commonSha !== opts.commonSha) {
            (opts.log ?? console.error)(
                `[hocsim] ${lib.path} off: built from common ${lib.buildInfo.commonSha}, this bundle runs ${opts.commonSha}`,
            );
            return null;
        }
        return HocEngine.on(lib);
    } catch (error) {
        (opts.log ?? console.error)(`[hocsim] ${lib.path} off: ${(error as Error).message}`);
        return null;
    }
}
