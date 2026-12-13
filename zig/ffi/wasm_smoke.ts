/*
 * The WebAssembly module against the shared library (zig/BRIDGE.md, "WebAssembly"): both pass the self-test, and the
 * self-test fixture's rollouts give the same values and per-pair records on both, then their speed.
 *
 *   cd zig && zig build wasm -Drelease=true && zig build lib -Drelease=true && cd ..
 *   bun zig/ffi/wasm_smoke.ts [hocsim.wasm] [repeats]
 *
 * Exits 1 on any difference. Without a shared library it checks the module alone.
 */

import { HocEngine, HocError, runHocSelfTest } from "./bridge";
import type { IHocRolloutRequest } from "./bridge_core";
import { hocWasmEngine, instantiateHocWasm } from "./wasm_bridge";

const wasmPath = process.argv[2] ?? new URL("../zig-out/bin/hocsim.wasm", import.meta.url).pathname;
const repeats = Number(process.argv[3] ?? 20);
const fixture = new URL("../src/selftest/", import.meta.url).pathname;
const state = await Bun.file(`${fixture}state.json`).text();
const requests = JSON.parse(await Bun.file(`${fixture}requests.json`).text()) as IHocRolloutRequest[];
const failures: string[] = [];

const lib = await instantiateHocWasm(await Bun.file(wasmPath).arrayBuffer(), "hocsim.wasm");
const wasm = hocWasmEngine(lib, { log: (message) => failures.push(message) });
console.log(`module: ${(Bun.file(wasmPath).size / 1024).toFixed(0)} KB, ${JSON.stringify(lib.buildInfo)}`);

const nativeReport = runHocSelfTest();
const native = nativeReport.ok ? HocEngine.open() : null;
if (!native) console.log(`no shared library to compare with: ${nativeReport.reason}`);

/** Every request's values and per-pair records, then the rollout speed. */
const measure = (name: string, engine: HocEngine) => {
    const root = engine.load(state);
    try {
        const results = requests.map((request) => {
            const result = engine.rollouts(root, request);
            return { values: [...result.values], turns: result.turns, pairs: engine.rolloutPairs() };
        });
        const clone = root.clone();
        const played = clone.playV01(60);
        clone.free();
        let turns = 0;
        const started = performance.now();
        for (let i = 0; i < repeats; i++) for (const request of requests) turns += engine.rollouts(root, request).turns;
        const ms = performance.now() - started;
        console.log(`${name}: ${(turns / ms).toFixed(1)} rollout turns/ms (${turns} turns in ${ms.toFixed(0)} ms)`);
        return { results, played, digest: root.digest() };
    } finally {
        root.free();
    }
};

if (wasm) {
    const fromWasm = measure("wasm  ", wasm);
    try {
        wasm.rollouts(wasm.load(state), { ...requests[0]!, policies: { 1: { version: "v9.9" } } });
        failures.push("an unsupported request did not refuse");
    } catch (error) {
        if (!(error instanceof HocError)) failures.push(`an unsupported request threw ${(error as Error).message}`);
    }
    if (native) {
        const fromNative = measure("native", native);
        for (const key of ["results", "played", "digest"] as const) {
            if (JSON.stringify(fromWasm[key]) !== JSON.stringify(fromNative[key])) failures.push(`${key} differ`);
        }
        native.free();
    }
    wasm.free();
} else failures.push("the module failed its self-test");

if (failures.length) {
    console.error(`FAIL\n${failures.join("\n")}`);
    process.exit(1);
}
console.log("ok: self-test passed; values, pair records, play-out and digest identical");
