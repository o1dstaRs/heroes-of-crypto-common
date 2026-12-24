/*
 * The browser's bot brain against the server's: decides test/fixtures/bot_seat's recorded turns with the production
 * search (the Zig deepening ladder) once on libhocsim and once on hocsim.wasm, each in its own process (a process has
 * one native rollout backend), and requires the same decisions. Build both first:
 *
 *   cd zig && zig build lib -Drelease=true && zig build wasm -Drelease=true && cd ..
 *   bun zig/ffi/wasm_brain_smoke.ts [path/to/hocsim.wasm]
 *
 * The production ladder is clocked: a decision the clock cut (a busy machine) is reported and not compared.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { getNativeRolloutBackend } from "../../src/simulation/native_rollouts";
import type { IBotSeatBrainSeed } from "../../src/simulation/bot_seat/brain";
import type { TeamType } from "../../src/generated/protobuf/v1/types_gen";
import type { IHocRolloutRequest } from "./bridge_core";
import { createWasmBotSeatBrain, startWasmBrainHost } from "./wasm_brain";
import { createWasmPremiumTurnBrain } from "./wasm_premium_brain";
import { deserializeState, serializeState } from "../../src/simulation/session_state/state_codec";
import { PREMIUM_TURN_STATE_VERSION } from "../../src/premium/turn_state_version";
import { instantiateHocWasm } from "./wasm_bridge";

interface IRun {
    readonly engine: string;
    readonly turnsPerMs?: number;
    readonly decisions: unknown[];
    /** How each decision's finalist pass ended. */
    readonly passes: string[];
    readonly clockCuts: number[];
    readonly ms: number[];
    /** Premium's suggestions for the same turns, from the recorded seat's point of view. */
    readonly premium: unknown[];
    readonly premiumCuts: number[];
}

/** A restart state cut down to the battle the server hands a Premium brain. */
const premiumState = (restartState: string): string => {
    const env = deserializeState(restartState) as Record<string, unknown>;
    return serializeState({
        v: PREMIUM_TURN_STATE_VERSION,
        sequence: env.latestSequence,
        currentActiveUnitId: env.currentActiveUnitId,
        unitMeta: env.unitMeta,
        grid: env.grid,
        fight: env.fight,
        holder: env.holder,
        units: env.units,
        damageStats: env.damageStats,
    });
};

const wasmPath = process.argv[3] ?? process.argv[2] ?? new URL("../zig-out/bin/hocsim.wasm", import.meta.url).pathname;

async function decideAll(engine: "native" | "wasm"): Promise<IRun> {
    const fixture = JSON.parse(
        gunzipSync(readFileSync(new URL("../../test/fixtures/bot_seat/live_turns.json.gz", import.meta.url))).toString(
            "utf8",
        ),
    ) as { seed: IBotSeatBrainSeed; turns: Array<{ team: TeamType; state: string }> };
    let turnsPerMs: number | undefined;
    if (engine === "wasm") {
        const bytes = readFileSync(wasmPath);
        const commonSha = (await instantiateHocWasm(bytes)).buildInfo.commonSha;
        const selftest = new URL("../src/selftest/", import.meta.url);
        const started = await startWasmBrainHost(bytes, {
            commonSha,
            benchmark: {
                state: readFileSync(new URL("state.json", selftest), "utf8"),
                requests: JSON.parse(readFileSync(new URL("requests.json", selftest), "utf8")) as IHocRolloutRequest[],
            },
        });
        if (!started.ok) throw new Error(`the WebAssembly host did not start: ${started.reason}`);
        turnsPerMs = started.turnsPerMs;
    } else {
        process.env.HOC_NATIVE_ROLLOUTS = "1";
        if (!getNativeRolloutBackend()) throw new Error("libhocsim did not load (zig build lib -Drelease=true)");
    }
    const brain = createWasmBotSeatBrain(fixture.seed, {
        log: { info: () => undefined, warn: () => undefined, error: console.error },
    });
    const run: IRun = {
        engine,
        ...(turnsPerMs === undefined ? {} : { turnsPerMs }),
        decisions: [],
        passes: [],
        clockCuts: [],
        ms: [],
        premium: [],
        premiumCuts: [],
    };
    const premium = createWasmPremiumTurnBrain(
        { gridType: fixture.seed.gridType, searchSeed: fixture.seed.searchSeed },
        { warn: () => undefined },
    );
    try {
        for (const turn of fixture.turns) {
            const cutsBefore = brain.searchClockCuts;
            const started = performance.now();
            run.decisions.push(brain.decide(turn.team, turn.state));
            run.ms.push(Math.round(performance.now() - started));
            run.passes.push(brain.finalistPass ?? "none");
            run.clockCuts.push(brain.searchClockCuts - cutsBefore);
            const premiumCutsBefore = premium.searchClockCuts;
            run.premium.push(premium.suggest(premiumState(turn.state), turn.team));
            run.premiumCuts.push(premium.searchClockCuts - premiumCutsBefore);
        }
    } finally {
        brain.end();
        premium.end();
    }
    return run;
}

const child = process.argv[2];
if (child === "native" || child === "wasm") {
    console.log(JSON.stringify(await decideAll(child)));
    process.exit(0);
}

const runChild = (engine: string): IRun => {
    const result = Bun.spawnSync([process.execPath, import.meta.path, engine, wasmPath], { stderr: "inherit" });
    if (result.exitCode !== 0) throw new Error(`the ${engine} run failed`);
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as IRun;
};
const native = runChild("native");
const wasm = runChild("wasm");
const failures: string[] = [];
for (const [index] of native.decisions.entries()) {
    const cut = native.clockCuts[index]! > 0 || wasm.clockCuts[index]! > 0;
    const passes = [native.passes[index], wasm.passes[index]];
    const same =
        JSON.stringify(native.decisions[index]) === JSON.stringify(wasm.decisions[index]) && passes[0] === passes[1];
    console.log(
        `turn ${index + 1}: native ${native.ms[index]} ms, wasm ${wasm.ms[index]} ms` +
            (cut ? ` (clock cut: native ${native.clockCuts[index]}, wasm ${wasm.clockCuts[index]})` : "") +
            (same ? `, same decision, pass ${passes[0]}` : `, DIFFERENT decision or pass (${passes.join(" / ")})`),
    );
    if (!same && !cut) failures.push(`turn ${index + 1} decided differently`);
    const premiumCut = native.premiumCuts[index]! > 0 || wasm.premiumCuts[index]! > 0;
    const samePremium = JSON.stringify(native.premium[index]) === JSON.stringify(wasm.premium[index]);
    console.log(
        `turn ${index + 1} Premium: ` +
            (premiumCut ? `clock cut (native ${native.premiumCuts[index]}, wasm ${wasm.premiumCuts[index]}), ` : "") +
            (samePremium ? "same suggestions" : "DIFFERENT suggestions"),
    );
    if (!samePremium && !premiumCut) failures.push(`turn ${index + 1} Premium suggested differently`);
}
console.log(`wasm speed test: ${wasm.turnsPerMs?.toFixed(1)} rollout turns/ms`);
if (failures.length) {
    console.error(`FAIL\n${failures.join("\n")}`);
    process.exit(1);
}
console.log("ok: the WebAssembly brains decided and suggested every uncut turn as the native ones");
