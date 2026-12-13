/*
 * bun:ffi binding of the Zig bridge (zig/src/ffi.zig, built by `cd zig && zig build lib -Drelease=true`). The ABI,
 * the state and request formats and the ownership rules are in zig/BRIDGE.md.
 *
 *   const engine = HocEngine.open();                      // one per worker thread; throws when the library is unusable
 *   const state = engine.load(exportBattleState(ctx, { rng, activeUnitId, armyProfile }));
 *   const values = engine.rollouts(state, request);       // one f64 per (candidate, r) pair
 *   const pairs = engine.rolloutPairs();                  // the call's per-pair records (ABI 3)
 *   state.free(); engine.free();
 *
 * Production callers use the fail-safe entry instead: `loadHocEngine({ commonSha })` returns null (and logs once) when
 * the library is missing, fails to load, has another ABI or common commit, or fails its self-test; the caller then runs
 * TypeScript. Importing this module never loads the library.
 *
 * The loader-free part (the wrappers, the types, the self-test) is zig/ffi/bridge_core.ts, which this module re-exports;
 * a browser loads the WebAssembly module with zig/ffi/wasm_bridge.ts instead.
 *
 * HOC_SIM_LIB overrides the library path (default zig/zig-out/lib/libhocsim.<dylib|so>).
 */

import { dlopen, FFIType, suffix } from "bun:ffi";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    HocEngine,
    HOC_ABI_VERSION,
    HocError,
    selfTestHocLibrary,
    setDefaultHocLibraryOpener,
    type IHocBuildInfo,
    type IHocSelfTestReport,
    type IHocSymbols,
    type ILoadedLibrary,
} from "./bridge_core";

export * from "./bridge_core";

export const HOC_LIB_PATH =
    process.env.HOC_SIM_LIB ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "zig-out", "lib", `libhocsim.${suffix}`);

const { ptr: P, u32, i32, i64, u64, f64, cstring, void: VOID } = FFIType;

const SYMBOLS = {
    hoc_abi_version: { args: [], returns: u32 },
    hoc_now_ns: { args: [], returns: u64 },
    hoc_engine_new: { args: [], returns: P },
    hoc_engine_free: { args: [P], returns: VOID },
    hoc_last_error: { args: [P], returns: cstring },
    hoc_state_load: { args: [P, P, u64], returns: P },
    hoc_state_clone: { args: [P, P], returns: P },
    hoc_state_free: { args: [P, P], returns: VOID },
    hoc_state_digest_json: { args: [P, P, P, u64], returns: i64 },
    hoc_state_check_digest: { args: [P, P, P, u64], returns: i32 },
    hoc_play_v01: { args: [P, P, i32, P], returns: i32 },
    hoc_rollouts: { args: [P, P, P, u64, P, u64, u64], returns: i32 },
    hoc_rollout_stats: { args: [P, P], returns: i32 },
    hoc_rollout_pairs: { args: [P, P, u64], returns: i32 },
    hoc_build_info: { args: [], returns: cstring },
    hoc_scope_manifest: { args: [P, u64], returns: cstring },
    hoc_exp: { args: [f64], returns: f64 },
    hoc_self_test: { args: [P], returns: i32 },
} as const;

type HocSymbols = ReturnType<typeof dlopen<typeof SYMBOLS>>["symbols"];

const opened = new Map<string, ILoadedLibrary | { error: string }>();

/** dlopen + ABI check, once per path; never throws. */
function openLibrary(path: string): ILoadedLibrary | { error: string } {
    const known = opened.get(path);
    if (known) return known;
    let result: ILoadedLibrary | { error: string };
    try {
        // The ABI first, through the one symbol every version exports: another ABI may lack the newer symbols.
        const probe = dlopen(path, { hoc_abi_version: SYMBOLS.hoc_abi_version });
        const abi = probe.symbols.hoc_abi_version();
        probe.close();
        if (abi !== HOC_ABI_VERSION) {
            result = { error: `libhocsim ABI ${abi} != binding ${HOC_ABI_VERSION}: rebuild the library (${path})` };
        } else {
            const lib = dlopen(path, SYMBOLS);
            const info = JSON.parse(String(lib.symbols.hoc_build_info())) as IHocBuildInfo;
            result = { path, symbols: lib.symbols as unknown as IHocSymbols, buildInfo: info };
        }
    } catch (e) {
        result = { error: `libhocsim unavailable at ${path}: ${(e as Error).message}` };
    }
    opened.set(path, result);
    return result;
}

/** The loaded library at `path` (default HOC_LIB_PATH); throws HocError when it is missing or has another ABI. */
export function requireHocLibrary(path = HOC_LIB_PATH): ILoadedLibrary {
    const lib = openLibrary(path);
    if ("error" in lib) throw new HocError(lib.error);
    return lib;
}

/**
 * The raw symbols of the default library, for overhead measurements (resolved on first use, so importing this module
 * loads nothing; a missing library throws at that first use).
 */
export const hocSymbols: HocSymbols = new Proxy({} as HocSymbols, {
    get: (_target, key) => (requireHocLibrary().symbols as any)[key],
});

/** CLOCK_MONOTONIC nanoseconds (the clock of the rollouts deadline). */
export function hocNowNs(): bigint {
    return BigInt(requireHocLibrary().symbols.hoc_now_ns());
}

setDefaultHocLibraryOpener((path) => requireHocLibrary(path));

// ---- fail-safe loading and the self-test ---------------------------------------------------------------------------

export interface IHocLoadOptions {
    /** the library (default HOC_LIB_PATH) */
    path?: string;
    /** the common commit the TypeScript beside it was built from; a library built from another (or "unknown") is refused */
    commonSha?: string;
    /** run the self-test before the first use (default true) */
    selfTest?: boolean;
    /** where the one-time refusal message goes (default console.error) */
    log?: (message: string) => void;
}

/** Runs the self-test on the library at `path` (dlopen, ABI, commonSha, exp table, compiled-in rollouts). */
export function runHocSelfTest(opts: Pick<IHocLoadOptions, "path" | "commonSha"> = {}): IHocSelfTestReport {
    const path = opts.path ?? HOC_LIB_PATH;
    const lib = openLibrary(path);
    if ("error" in lib) return { ok: false, reason: lib.error, path };
    return selfTestHocLibrary(lib, opts.commonSha);
}

const verdicts = new Map<string, IHocSelfTestReport>();

/**
 * The fail-safe entry: a new engine on a usable library, or null (logged once per process and reason) when the
 * library is missing, does not load, has another ABI, was built from another common commit than `commonSha`, or fails
 * its self-test. Never throws; the verdict is cached per path, commit and self-test setting.
 */
export function loadHocEngine(opts: IHocLoadOptions = {}): HocEngine | null {
    const path = opts.path ?? HOC_LIB_PATH;
    const selfTest = opts.selfTest ?? true;
    const key = `${path}\u0000${opts.commonSha ?? ""}\u0000${selfTest}`;
    let verdict = verdicts.get(key);
    if (!verdict) {
        try {
            if (selfTest) {
                verdict = runHocSelfTest({ path, commonSha: opts.commonSha });
            } else {
                const lib = openLibrary(path);
                if ("error" in lib) verdict = { ok: false, reason: lib.error, path };
                else if (opts.commonSha !== undefined && lib.buildInfo.commonSha !== opts.commonSha)
                    verdict = {
                        ok: false,
                        path,
                        buildInfo: lib.buildInfo,
                        reason: `libhocsim was built from common ${lib.buildInfo.commonSha}, this process runs ${opts.commonSha}`,
                    };
                else verdict = { ok: true, path, buildInfo: lib.buildInfo };
            }
        } catch (e) {
            verdict = { ok: false, path, reason: `libhocsim check failed: ${(e as Error).message}` };
        }
        verdicts.set(key, verdict);
        if (!verdict.ok) (opts.log ?? console.error)(`[hocsim] native rollouts off: ${verdict.reason}`);
    }
    if (!verdict.ok) return null;
    try {
        const lib = openLibrary(path);
        return "error" in lib ? null : HocEngine.on(lib);
    } catch {
        return null;
    }
}
