/*
 * A bot seat brain on the WebAssembly engine: common's BotSeatBrain with the browser's hocsim.wasm as its native
 * rollouts, searching as the game server's brain workers search with libhocsim (the production host: the Zig deepening,
 * rollout reuse and the Nightmare ready-Empower support). A host starts the engine once (its self-test, its common commit
 * and its speed), and runs brains only when it can search as deep as the server: the production search spends its
 * rollouts within ZIG_BOT_SEARCH_TIME_MS, and a slower machine would stop shallower, a weaker bot.
 *
 * Importing this module loads no engine: the host passes the module's bytes. Browser-safe (no bun:ffi, no node:).
 */
import { BotSeatBrain, type IBotSeatBrainOptions, type IBotSeatBrainSeed } from "../../src/simulation/bot_seat/brain";
import { REPLY_TREE } from "../../src/simulation/bot_seat/reply_tree_search";
import { SERVER_NATIVE_HARNESS } from "../../src/simulation/bot_seat/search_profile";
import {
    createHostBotSeatSearchDriver,
    PRODUCTION_BOT_SEAT_SEARCH_HOST,
    ZIG_BOT_SEARCH_ROLLOUT_TURNS,
    ZIG_BOT_SEARCH_TIME_MS,
} from "../../src/simulation/bot_seat/seat_search";
import {
    installNativeRolloutBackend,
    type INativeEngine,
    type INativeRolloutModules,
} from "../../src/simulation/native_rollouts";
import { battleDigest } from "../parity/digest";
import { exportBattleState } from "../parity/state_export";
import {
    HocError,
    HOC_PAIR_ABORTED,
    HOC_PAIR_NOT_REACHED,
    HOC_PAIR_PLAYED,
    HOC_PAIR_SKIPPED_ILLEGAL,
    HOC_PAIR_SKIPPED_TAIL,
    type HocEngine,
    type IHocBuildInfo,
    type IHocRolloutRequest,
} from "./bridge_core";
import { compileHocPrecheck } from "./precheck";
import { hocWasmEngine, instantiateHocWasm } from "./wasm_bridge";

/**
 * What a rollout of the reply tree costs at most in the speed test's rollout turns, for it asks the net at every turn of
 * the tree: the slowest of 73 recorded trees of 800 took 58,000 of them, the median 30,000 (December 26, 2026).
 */
const TREE_ROLLOUT_TURNS = 75;
/**
 * The slowest engine a brain may search on, in the speed test's rollout turns per ms. For the reply tree (38.5) that is
 * the speed at which its most expensive decision takes four fifths of the clock: all but a few ms of a decision are its
 * rollouts. For the ladder (10.3) it is twice the speed at which its turn budget ends on the clock, as the decision's own
 * TypeScript takes the other half; its finalist pass then spends what the clock has left, as on the server, and a slow
 * engine drops some passes and keeps the ladder's moves.
 */
export const WASM_BRAIN_MIN_TURNS_PER_MS =
    (PRODUCTION_BOT_SEAT_SEARCH_HOST.replyTree
        ? 1.25 * TREE_ROLLOUT_TURNS * REPLY_TREE.games
        : 2 * ZIG_BOT_SEARCH_ROLLOUT_TURNS) / ZIG_BOT_SEARCH_TIME_MS;

/** What the speed test runs: zig/src/selftest's state and requests, the server's native self-test fixture. */
export interface IWasmBrainBenchmark {
    readonly state: string;
    readonly requests: readonly IHocRolloutRequest[];
    /** Measure for at least this long (default 250 ms). */
    readonly minMs?: number;
}

export type WasmBrainHostStart =
    | { readonly ok: true; readonly turnsPerMs: number; readonly buildInfo: IHocBuildInfo }
    | { readonly ok: false; readonly reason: string; readonly turnsPerMs?: number };

let hostStarted = false;

/** The engine's rollout speed on the benchmark, in rollout turns per ms. */
export function measureHocRolloutSpeed(engine: HocEngine, benchmark: IWasmBrainBenchmark): number {
    const minMs = benchmark.minMs ?? 250;
    const root = engine.load(benchmark.state);
    try {
        // One pass first: the module's code and the root's caches warm up as the server's long-lived library has.
        for (const request of benchmark.requests) engine.rollouts(root, request);
        let turns = 0;
        const started = performance.now();
        let elapsed = 0;
        do {
            for (const request of benchmark.requests) turns += engine.rollouts(root, request).turns;
            elapsed = performance.now() - started;
        } while (elapsed < minMs);
        return turns / elapsed;
    } finally {
        root.free();
    }
}

/**
 * Starts the process's engine on the module: the self-test and the common commit (the TypeScript beside it was built
 * from `commonSha`), the speed test, then the native rollout backend every later search uses. Refuses (and installs
 * nothing) when any of them fails or the engine is slower than WASM_BRAIN_MIN_TURNS_PER_MS. Never throws.
 */
export async function startWasmBrainHost(
    module: BufferSource | WebAssembly.Module | Response | Promise<Response>,
    options: { readonly commonSha: string; readonly benchmark: IWasmBrainBenchmark },
): Promise<WasmBrainHostStart> {
    // Asking getNativeRolloutBackend() here would run Bun's loader, which a browser does not have.
    if (hostStarted) return { ok: false, reason: "this process already started its engine" };
    hostStarted = true;
    let reason = "the engine refused";
    try {
        const lib = await instantiateHocWasm(module);
        const engine = hocWasmEngine(lib, {
            commonSha: options.commonSha,
            log: (message) => {
                reason = message;
            },
        });
        if (!engine) return { ok: false, reason };
        const turnsPerMs = measureHocRolloutSpeed(engine, options.benchmark);
        if (!(turnsPerMs >= WASM_BRAIN_MIN_TURNS_PER_MS)) {
            engine.free();
            return {
                ok: false,
                turnsPerMs,
                reason: `${turnsPerMs.toFixed(1)} rollout turns/ms is under the ${WASM_BRAIN_MIN_TURNS_PER_MS.toFixed(1)} a full-strength search needs`,
            };
        }
        // HocEngine takes its own HocState where the backend's narrower interface passes the handle it loaded.
        const backend = installNativeRolloutBackend(engine as unknown as INativeEngine, {
            bridge: {
                HocError,
                HOC_PAIR_PLAYED,
                HOC_PAIR_SKIPPED_ILLEGAL,
                HOC_PAIR_ABORTED,
                HOC_PAIR_NOT_REACHED,
                HOC_PAIR_SKIPPED_TAIL,
            },
            nowNs: () => engine.nowNs(),
            compileHocPrecheck,
            exportBattleState,
            // Bun's loader hands the same function over untyped (import.meta.require): the backend passes IDigestOptions.
            battleDigest: battleDigest as unknown as INativeRolloutModules["battleDigest"],
        });
        if (!backend) return { ok: false, turnsPerMs, reason: "the native rollout pre-checks did not build" };
        return { ok: true, turnsPerMs, buildInfo: lib.buildInfo };
    } catch (error) {
        return { ok: false, reason: (error as Error).message };
    }
}

/**
 * A brain for one fight, searching as the server's brain workers do. Call startWasmBrainHost first: without its
 * backend the production ladder is not built and the seat would search less (the brain still decides, on TypeScript
 * rollouts, as the server does without libhocsim).
 */
export function createWasmBotSeatBrain(
    seed: IBotSeatBrainSeed,
    options: Omit<IBotSeatBrainOptions, "driverFactory" | "nativeHarness"> = {},
): BotSeatBrain {
    return new BotSeatBrain(seed, {
        ...options,
        driverFactory: (deps, match, version, profile, driverOptions) =>
            createHostBotSeatSearchDriver(
                deps,
                match,
                version,
                profile,
                driverOptions ?? {},
                PRODUCTION_BOT_SEAT_SEARCH_HOST,
            ),
        nativeHarness: SERVER_NATIVE_HARNESS,
    });
}
