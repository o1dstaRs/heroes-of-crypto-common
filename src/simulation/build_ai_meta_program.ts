/**
 * Compiles the cohort collector for the machine this runs on. The program plays the same records as the source with
 * less CPU time (9% less for ranked-current-live-work on December 26, 2026) and needs the same Bun and checkout:
 *
 *   bun src/simulation/build_ai_meta_program.ts FILE       HOC_SERVER_LOC names the server the ranked profiles import
 *   bun --aot-program-file FILE GAMES SEED DIRECTORY ...   the arguments of measure_ai_meta_cohorts.ts
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AI_META_SERVER_MODULES, aiMetaServerRoot } from "./ai_meta_authoritative_source";
import { aiMetaProgramSources } from "./measure_ai_meta_cohorts";

/** What the collector loads by a path it computes, which a compiled program finds only among its entry points. */
const LOADED_BY_PATH = [
    "src/simulation/ai_meta_cohorts_worker.ts",
    "src/utils/lib.ts",
    "src/fights/fight_state_manager.ts",
    "zig/ffi/bridge.ts",
    "zig/ffi/precheck.ts",
    "zig/ffi/fight_net.ts",
    "zig/ffi/setup_net.ts",
    "zig/parity/state_export.ts",
    "zig/parity/digest.ts",
];

if (import.meta.main) {
    const [file] = process.argv.slice(2);
    if (!file) throw new Error("Usage: bun src/simulation/build_ai_meta_program.ts FILE");
    const server = aiMetaServerRoot();
    const ranked = existsSync(resolve(server, "tsconfig.json"));
    const { exitCode } = Bun.spawnSync(
        [
            process.execPath,
            "compile",
            // Bun itself runs the program, and its modules keep their paths: the run fingerprints the tree they are in.
            "--no-compile-runtime",
            "--compile-in-place",
            "--no-compile-autoload-dotenv",
            "--no-compile-autoload-bunfig",
            // One tsconfig for the whole program: common's own has an older `lib`, which would cost the server its types.
            `--tsconfig-override=${ranked ? resolve(server, "tsconfig.json") : "tsconfig.json"}`,
            `--define=AI_META_PROGRAM_SOURCES=${JSON.stringify(aiMetaProgramSources(ranked))}`,
            `--outfile=${resolve(file)}`,
            "src/simulation/measure_ai_meta_cohorts.ts",
            ...LOADED_BY_PATH,
            ...(ranked ? AI_META_SERVER_MODULES.map((path) => resolve(server, path)) : []),
        ],
        { cwd: resolve(import.meta.dir, "../.."), stdout: "inherit", stderr: "inherit" },
    );
    process.exit(exitCode);
}
