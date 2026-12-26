/*
 * The Zig bridge without a loader: the engine and state wrappers, the request and result types, the scope manifest and
 * the self-test, over any IHocSymbols. zig/ffi/bridge.ts binds them to the shared library with bun:ffi; a browser binds
 * them to the WebAssembly module with zig/ffi/wasm_bridge.ts. Nothing here imports a Bun or Node module. The ABI, the
 * state and request formats and the ownership rules are in zig/BRIDGE.md.
 */

import type { ISearchReplyTree } from "../../src/simulation/search_reply_tree";

/** Must equal ffi.zig ABI_VERSION. */
export const HOC_ABI_VERSION = 3;

/** A library address: a bun:ffi pointer, or an offset into the WebAssembly module's memory. */
export type HocPointer = number;

/** A C string the library returned (bun:ffi's CString, or the WebAssembly loader's decoded string). */
export type HocText = { toString(): string } | null;

/** The C ABI of zig/src/ffi.zig as the wrappers call it; buffers are the caller's, the library writes the out ones. */
export interface IHocSymbols {
    hoc_abi_version(): number;
    hoc_now_ns(): number | bigint;
    hoc_engine_new(): HocPointer | null;
    hoc_engine_free(engine: HocPointer): void;
    hoc_last_error(engine: HocPointer): HocText;
    hoc_state_load(engine: HocPointer, json: Uint8Array, len: number): HocPointer | null;
    hoc_state_clone(engine: HocPointer, state: HocPointer): HocPointer | null;
    hoc_state_free(engine: HocPointer, state: HocPointer | null): void;
    hoc_state_digest_json(engine: HocPointer, state: HocPointer, out: Uint8Array, cap: number): number | bigint;
    hoc_state_check_digest(engine: HocPointer, state: HocPointer, json: Uint8Array, len: number): number;
    hoc_play_v01(engine: HocPointer, state: HocPointer, maxLaps: number, out: Int32Array): number;
    hoc_rollouts(
        engine: HocPointer,
        state: HocPointer,
        json: Uint8Array,
        len: number,
        out: Float64Array,
        cap: number,
        deadlineNs: bigint,
    ): number;
    hoc_rollout_stats(engine: HocPointer, out: BigUint64Array): number;
    hoc_rollout_pairs(engine: HocPointer, out: Uint8Array | null, cap: number): number;
    hoc_build_info(): HocText;
    hoc_scope_manifest(name: Uint8Array | null, len: number): HocText;
    hoc_exp(x: number): number;
    hoc_self_test(engine: HocPointer): number;
}

export class HocError extends Error {}

/** hoc_build_info(): the library's identity. */
export interface IHocBuildInfo {
    abi: number;
    /** the common commit it was built from (`-Dcommon-sha`), "unknown" for a development build */
    commonSha: string;
    /** sha256 of the scope manifest's body: the coverage this build accepts */
    coverage: string;
    zig: string;
    target: string;
    cpu: string;
    optimize: string;
    snapshotFormat: number;
    glibc: string | null;
    /** the engine paths a rollout request may select (`engine`): "match", and "server" once that mode is built */
    supportedEngines: string[];
    /** 1: the build plays a request's `reply` */
    replyModel?: number;
    /** the build's own fight value net (a request's `net` without an id) */
    fightNet?: string;
    /** 1: the build grows a request's `tree` with that net */
    replyTree?: number;
}

/** A loaded library: where it came from (a path, or the WebAssembly module's name), its symbols and identity. */
export interface ILoadedLibrary {
    path: string;
    symbols: IHocSymbols;
    buildInfo: IHocBuildInfo;
}

let defaultOpener: ((path?: string) => ILoadedLibrary) | undefined;

/** zig/ffi/bridge.ts registers the shared library here, for HocEngine.open(). */
export function setDefaultHocLibraryOpener(open: (path?: string) => ILoadedLibrary): void {
    defaultOpener = open;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8(value: string | object): Uint8Array {
    // A zero-length buffer cannot be passed as a pointer; JSON is never empty.
    return encoder.encode(typeof value === "string" ? value : JSON.stringify(value));
}

export interface IHocPlayResult {
    /** 0 elimination, 1 turn cap, 2 stuck, 3 observer stop, 4 unsupported (no longer produced: the recovery net is ported) */
    end: number;
    /** fight_finished's team (2 = LEFT/green, 1 = RIGHT/red, 0 = none), -1 when the fight did not finish */
    winner: number;
    lap: number;
    steps: number;
    decisions: number;
    /** the random stream's state at the end */
    rng: number;
}

export const HOC_END_REASONS = ["elimination", "turn_cap", "stuck", "observer_stop", "unsupported"] as const;
export const HOC_ROLLOUT_STOPS = ["done", "deadline", "turn_budget", "out_full"] as const;

/** One candidate of a rollouts request: a GameAction list; kind "incumbent" gets the real loop's semantics. */
export interface IHocCandidate {
    kind: string;
    actions: unknown[];
}

/** v0.7's army profile of one team (StrategyV0_7.primeArmyProfile at placement), as the v0.8 policy needs it. */
export interface IHocArmyProfile {
    /** MELEE_MAGIC stacks at the fight's start */
    meleeMagic: number;
    /** every stack emits an aura (v0.7's v0.4 anchor) */
    auraSaturated?: boolean;
    /** v0.7's isMeleeMagicAnchorArmy (at least two MELEE_MAGIC stacks, no Resurrection or Wind Flow); false passes 0 */
    meleeMagicAnchor?: boolean;
}

/**
 * ABI 3: SearchDriver.scoreCandidates' bank semantics for one call (zig/BRIDGE.md). Pairs must be candidate-major
 * when `skipAfterIllegal` or `tailBound` is set. Unknown keys are refused.
 */
export interface IHocBank {
    /** scoreCandidates' `break` after a -Infinity rollout: the candidate's later pairs are skipped */
    skipAfterIllegal?: boolean;
    /** "rollout": runMatch's captureAuxiliaryState restores the summon sequence after every rollout; "call" (default):
     * it carries over (the server, which names summons by uuid) */
    summonScope?: "call" | "rollout";
    /** the A19 material sample after every finite rollout ("turns" banks with captureA19Material) */
    material?: boolean;
    /** remainingRolloutsCannotWin with one reference for the call (null reference = -Infinity: never fires) */
    tailBound?: { reference: number | null; margin: number; rolloutCount: number } | null;
}

/** hoc_rollouts' request (zig/BRIDGE.md). Unported options fail the call instead of being ignored. */
export interface IHocRolloutRequest {
    actor: string;
    actingTeam?: number;
    seedBase: number;
    /**
     * "plain": makeRng((seedBase + r * 0x9e3779b1) >>> 0); "antithetic": SearchDriver's complementary R2 stream,
     * makeSearchChanceStream(seedBase, r, "actor-antithetic") (r 0..3, a uint32 seedBase)
     */
    chance?: "plain" | "antithetic";
    horizon?: { mode: "turns" | "lap" | "reply" | "leaf"; turns?: number };
    /** "material", "v1" (DEFAULT_V07_VALUE_WEIGHTS) or "v2" (V08_A13_VALUE_LEAF, production's) */
    leaf?: { kind: "material" | "v1" | "v2"; exactTerminal?: boolean };
    /** per team ("1" RIGHT, "2" LEFT): the policy version ("v0.1" or "v0.8") and its switches (none supported yet) */
    policies: Record<string, { version: string; switches?: Record<string, unknown> }>;
    candidates: IHocCandidate[];
    /** [candidateIndex, r] in output order */
    pairs: [number, number][];
    /** rollout turns the call may play (rolloutTurnLimit - rolloutTurnsTotal); absent = unbounded */
    turnBudget?: number;
    /** SearchDriver's sole-Abomination Armageddon defend rule (on in the A19 profile) */
    soleAbominationDefend?: boolean;
    /** test hook for the recovery net: drop the policy calls whose per-rollout index n has imul(n + 1, 0x85ebca6b) % k == 0 */
    testDropDecisions?: number;
    /** per team: overrides the export's harness.armyProfile (a v0.8 seat needs one) */
    armyProfile?: Record<string, IHocArmyProfile | null>;
    /** the counters the first rollout starts from (default: the export's harness values) */
    summonSequence?: number;
    uuidSequence?: number;
    /** how a summon is named: runMatch's createSummonedUnit ("match", default) or the server's createSecureUuid */
    summonIds?: "match" | "uuidSequence";
    /** the engine path the rollouts reproduce: runMatch's ("match", default) or the server's bot-seat deps ("server",
     * which needs summonIds "uuidSequence" and a library whose supportedEngines lists it) */
    engine?: "match" | "server";
    /** ABI 3: scoreCandidates' bank semantics; absent = ABI 2's plain pair loop */
    bank?: IHocBank;
    /** the enemy looks ahead (a finalist pass, src/simulation/search_reply_model.ts); needs buildInfo.replyModel 1 */
    reply?: { horizon: number; first: number };
    /** a fight value net judges the rollouts after at most `turns` script turns (src/simulation/fight_net.ts): the
     * build's own (needs buildInfo.fightNet), or one loaded with zig/ffi/fight_net.ts */
    net?: { id?: number; turns: number; every?: number };
    /** the candidates share the rollouts as one tree (zig/src/reply_tree.zig) instead of playing `pairs`, which stays
     * empty; needs buildInfo.replyTree 1 and a `net` with a move part */
    tree?: ISearchReplyTree;
}

export interface IHocRolloutResult {
    /** one value per completed pair (a prefix of the request's pairs; NaN for a pair the bank skipped); with a `tree` every
     * candidate's worth (-Infinity for a rejected one), then how many rollouts each had, also when `stop` cut it */
    values: Float64Array;
    turns: number;
    stop: (typeof HOC_ROLLOUT_STOPS)[number];
    /** the summon counters after the call (aborted rollouts included), for the next request */
    summonSequence: number;
    uuidSequence: number;
}

/** rollout.PairFlag */
export const HOC_PAIR_PLAYED = 0;
export const HOC_PAIR_SKIPPED_ILLEGAL = 1;
export const HOC_PAIR_ABORTED = 2;
export const HOC_PAIR_NOT_REACHED = 3;
export const HOC_PAIR_SKIPPED_TAIL = 4;
const HOC_PAIR_REUSED = 1 << 8;

/** rollout.PairRecord: one pair of the last hoc_rollouts call. */
export interface IHocPairRecord {
    /** the leaf value, -Infinity for a rejected candidate, NaN when not played */
    value: number;
    /** the A19 material sample (bank.material and a finite value), else NaN */
    material: number;
    /** rollout turns the pair played (an aborted one included) */
    turns: number;
    /** HOC_PAIR_* */
    flags: number;
    /** A completed sample credited from an earlier pass. */
    reused?: true;
    /** the counters after the pair */
    summonSequence: number;
    uuidSequence: number;
    /** the fight_finished team inside the rollout (0 none), -1 when it did not finish */
    winner: number;
}

const PAIR_RECORD_BYTES = 40;

export class HocEngine {
    private records = new ArrayBuffer(PAIR_RECORD_BYTES * 64);

    private constructor(
        public readonly ptr: HocPointer,
        private readonly sym: IHocSymbols,
        public readonly buildInfo: IHocBuildInfo,
    ) {}

    /**
     * A new engine on the default library (or `path`): the shared library once zig/ffi/bridge.ts is imported. Throws
     * HocError when the library is unusable or this platform has none (a browser loads the WebAssembly module instead).
     */
    public static open(path?: string): HocEngine {
        if (!defaultOpener) throw new HocError("no shared library here: load the WebAssembly module (wasm_bridge.ts)");
        return HocEngine.on(defaultOpener(path));
    }

    /** A new engine on a loaded library. */
    public static on(lib: ILoadedLibrary): HocEngine {
        const ptr = lib.symbols.hoc_engine_new();
        if (!ptr) throw new HocError("hoc_engine_new failed");
        return new HocEngine(ptr, lib.symbols, lib.buildInfo);
    }

    /** @internal the symbols this engine calls */
    public get symbols(): IHocSymbols {
        return this.sym;
    }

    public lastError(): string {
        return String(this.sym.hoc_last_error(this.ptr));
    }

    /** The library's monotonic clock in nanoseconds: the clock of rollouts' `deadlineNs`. */
    public nowNs(): bigint {
        return BigInt(this.sym.hoc_now_ns());
    }

    /** Loads an exportBattleState object (or its JSON text). Throws HocError naming an unsupported state. */
    public load(state: string | object): HocState {
        const json = utf8(state);
        const ptr = this.sym.hoc_state_load(this.ptr, json, json.length);
        if (!ptr) throw new HocError(this.lastError());
        return new HocState(this, ptr);
    }

    /**
     * Runs the request's rollouts. `deadlineNs` is absolute on hocNowNs()'s clock (0n = none). Throws HocError on an
     * unsupported or malformed request or a rollout that reached unported code (fall back to TypeScript).
     */
    public rollouts(state: HocState, request: IHocRolloutRequest | string, deadlineNs = 0n): IHocRolloutResult {
        const json = utf8(request);
        const { pairs, tree, candidates } = (
            typeof request === "string" ? JSON.parse(request) : request
        ) as IHocRolloutRequest;
        const cap = tree ? 2 * candidates.length : (pairs?.length ?? 0);
        const out = new Float64Array(Math.max(1, cap));
        const written = this.sym.hoc_rollouts(this.ptr, state.ptr, json, json.length, out, cap, deadlineNs);
        if (written < 0) throw new HocError(this.lastError());
        const stats = new BigUint64Array(4);
        this.sym.hoc_rollout_stats(this.ptr, stats);
        const stop = new Int32Array(stats.buffer, 12, 1)[0];
        return {
            values: out.slice(0, written),
            turns: Number(stats[0]),
            stop: HOC_ROLLOUT_STOPS[stop] ?? "done",
            summonSequence: Number(stats[2]),
            uuidSequence: Number(stats[3]),
        };
    }

    /** The last rollouts call's per-pair records (one per request pair, in order). */
    public rolloutPairs(): IHocPairRecord[] {
        let n = this.sym.hoc_rollout_pairs(this.ptr, null, 0);
        if (n < 0) throw new HocError("hoc_rollout_pairs failed");
        if (this.records.byteLength < n * PAIR_RECORD_BYTES) this.records = new ArrayBuffer(n * PAIR_RECORD_BYTES * 2);
        const buf = this.records;
        n = this.sym.hoc_rollout_pairs(this.ptr, new Uint8Array(buf), n);
        const f = new Float64Array(buf);
        const u = new Uint32Array(buf);
        const s = new Int32Array(buf);
        const out: IHocPairRecord[] = new Array(n);
        for (let i = 0; i < n; i++) {
            const w = i * 10;
            const flags = u[w + 5];
            out[i] = {
                value: f[i * 5],
                material: f[i * 5 + 1],
                turns: u[w + 4],
                flags: flags & ~HOC_PAIR_REUSED,
                ...(flags & HOC_PAIR_REUSED ? { reused: true } : {}),
                summonSequence: u[w + 6],
                winner: s[w + 7],
                // uuid_seq is a u64; the TypeScript counter is a safe integer
                uuidSequence: u[w + 8] + u[w + 9] * 4294967296,
            };
        }
        return out;
    }

    /** The scope manifest for `policy` ("v0.1", "v0.8"; "" = every policy). */
    public scopeManifest(policy = ""): IHocScopeManifest {
        return scopeManifestOf(this.sym, policy);
    }

    public free(): void {
        this.sym.hoc_engine_free(this.ptr);
    }
}

export class HocState {
    public constructor(
        private readonly engine: HocEngine,
        public readonly ptr: HocPointer,
    ) {}

    public clone(): HocState {
        const ptr = this.engine.symbols.hoc_state_clone(this.engine.ptr, this.ptr);
        if (!ptr) throw new HocError(this.engine.lastError());
        return new HocState(this.engine, ptr);
    }

    /** The state as zig/src/digest.zig writes it (record.ts digest columns plus `active` and `rng`). */
    public digest(): { units: unknown[][]; fight: Record<string, unknown>; active: string; rng: number } {
        let cap = 1 << 16;
        for (;;) {
            const buf = new Uint8Array(cap);
            const len = Number(this.engine.symbols.hoc_state_digest_json(this.engine.ptr, this.ptr, buf, cap));
            if (len < 0) throw new HocError(this.engine.lastError());
            if (len <= cap) return JSON.parse(decoder.decode(buf.subarray(0, len)));
            cap = len;
        }
    }

    /** compare.state against a zig/parity/digest.ts battleDigest: null when identical, else the first difference. */
    public checkDigest(digest: object): string | null {
        const json = utf8(digest);
        const r = this.engine.symbols.hoc_state_check_digest(this.engine.ptr, this.ptr, json, json.length);
        if (r < 0) throw new HocError(this.engine.lastError());
        return r === 1 ? null : this.engine.lastError();
    }

    /** Plays the battle out IN PLACE with v0.1 on both seats (clone first to keep it). */
    public playV01(maxLaps = 60): IHocPlayResult {
        const out = new Int32Array(6);
        if (this.engine.symbols.hoc_play_v01(this.engine.ptr, this.ptr, maxLaps, out) !== 0) {
            throw new HocError(this.engine.lastError());
        }
        const u = new Uint32Array(out.buffer);
        return { end: out[0], winner: out[1], lap: out[2], steps: u[3], decisions: u[4], rng: u[5] };
    }

    public free(): void {
        this.engine.symbols.hoc_state_free(this.engine.ptr, this.ptr);
    }
}

// ---- scope manifest ------------------------------------------------------------------------------------------------

/** hoc_scope_manifest (zig/src/scope.zig): what the library accepts, generated from the loader's own tables. */
export interface IHocScopeManifest {
    abi: number;
    commonSha: string;
    coverage: string;
    /** the policy this manifest is for, null for every policy */
    policy: string | null;
    scope: {
        loader: {
            format: number;
            abilities: string[];
            auraEffects: string[];
            /** names a buff, debuff or effect row may carry */
            applied: string[];
            spells: string[];
            spellEntryPrefixes: string[];
            spellFactions: number[];
            summons: string[];
            unitTypes: number[];
            teams: number[];
            footprint: [number, number];
            gridTypes: number[];
            boardCodes: string[];
            stackingEffect: string;
            /** buff rows whose stored properties are read besides the aura rows (augments, artifact rows) */
            storedPropertyBuffs: string[];
            /** the artifact ids the port plays per tier (artifactTier1PerTeam / artifactTier2PerTeam values; 0 = none) */
            artifacts: { tier1: number[]; tier2: number[] };
            /** the applied rows that make a board an artifact board (State.artifacts; a policy may refuse them) */
            artifactRows: { buffs: string[]; debuffs: string[] };
            capacities: Record<
                | "units"
                | "ids"
                | "abilities"
                | "stolen"
                | "buffs"
                | "debuffs"
                | "effects"
                | "spellEntries"
                | "spells"
                | "unitAuras"
                | "auraDefs"
                | "vines"
                | "smoke"
                | "fireWalls"
                | "stones"
                | "barrels"
                | "lap"
                | "possibleAttackTypes"
                | "storedProperty",
                number
            >;
            refuse: {
                unitFields: string[];
                /** "field.part": refused when the field and its part are both present (lastFuseFatalHit.source) */
                unitFieldParts: string[];
                unitProps: string[];
                /** name lists that may hold only these names (artifact_granted_abilities: the Wounding Charm's card) */
                unitPropsLimited: Record<string, string[]>;
                unitPropSuffix: string;
                unitPropSuffixKept: string[];
                grid: string[];
                fight: string[];
                artifactsPerTeam: string[];
            };
        };
        policies: Record<
            string,
            {
                castable: string[] | null;
                refusedAbilities: string[];
                refusedDebuffs: string[];
                refusedEffects: string[];
                refusedBuffs: string[];
                /** no unit may be a revived one (more applied_buffs names than buff objects: orphan augment rows) */
                refusedRevived: boolean;
                /** no unit may carry an artifact row (loader.artifactRows) */
                refusedArtifactRows: boolean;
                /** the board may hold no smoke cloud */
                refusedSmoke: boolean;
                /** the board may hold no burning cell (fire walls) */
                refusedFireWalls: boolean;
            }
        >;
        actions: string[];
        /** the engine paths a rollout request may select */
        supportedEngines: string[];
    };
}

function scopeManifestOf(sym: IHocSymbols, policy: string): IHocScopeManifest {
    const name = encoder.encode(policy);
    const text = sym.hoc_scope_manifest(name.length ? name : null, name.length);
    if (!text) throw new HocError(`no scope manifest for policy "${policy}"`);
    return JSON.parse(String(text)) as IHocScopeManifest;
}

// ---- the self-test ------------------------------------------------------------------------------------------------

export interface IHocSelfTestReport {
    ok: boolean;
    reason?: string;
    path: string;
    buildInfo?: IHocBuildInfo;
    /** Math.exp against the library's libc exp on the fixed table */
    exp?: { inputs: number; mismatches: number; first?: { x: number; js: number; native: number } };
    /** the compiled-in state and request (hoc_self_test) */
    fixture?: { ok: boolean; error?: string };
}

/** The exp table: the leaves' logit range on a fixed mulberry32 stream, the extremes, and the special values. */
export function hocExpTable(): number[] {
    const out = [0, -0, 1, -1, 0.5, -0.5, 1e-300, -1e-300, 5e-324, 708, 709.78, -708, -745, -745.2, 20, -20, 40, -40];
    let state = 0x5eed1234 >>> 0;
    const next = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < 4096; i++) out.push((next() - 0.5) * 24); // |z| <= 12: where every leaf logit lands
    for (let i = 0; i < 1024; i++) out.push((next() - 0.5) * 1400); // the whole finite range
    return out;
}

/**
 * The self-test of a loaded library: its common commit, Math.exp against its exp on the fixed table, and the compiled-in
 * rollouts (hoc_self_test).
 */
export function selfTestHocLibrary(lib: ILoadedLibrary, commonSha?: string): IHocSelfTestReport {
    const path = lib.path;
    const report: IHocSelfTestReport = { ok: false, path, buildInfo: lib.buildInfo };
    if (commonSha !== undefined && lib.buildInfo.commonSha !== commonSha) {
        report.reason = `libhocsim was built from common ${lib.buildInfo.commonSha}, this process runs ${commonSha}`;
        return report;
    }
    const inputs = hocExpTable();
    let mismatches = 0;
    for (const x of inputs) {
        const js = Math.exp(x);
        const native = lib.symbols.hoc_exp(x);
        if (!Object.is(js, native)) {
            mismatches += 1;
            report.exp ??= { inputs: inputs.length, mismatches: 0, first: { x, js, native } };
        }
    }
    report.exp = { ...(report.exp ?? { inputs: inputs.length }), inputs: inputs.length, mismatches };
    if (mismatches) {
        report.reason = `Math.exp differs from libhocsim's exp on ${mismatches} of ${inputs.length} inputs`;
        return report;
    }
    const engine = HocEngine.on(lib);
    try {
        const r = lib.symbols.hoc_self_test(engine.ptr);
        report.fixture = r === 1 ? { ok: true } : { ok: false, error: engine.lastError() };
    } finally {
        engine.free();
    }
    if (!report.fixture.ok) {
        report.reason = `libhocsim self-test failed: ${report.fixture.error}`;
        return report;
    }
    report.ok = true;
    return report;
}
