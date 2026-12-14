/*
 * Premium's turn brain on the WebAssembly engine, apart from wasm_brain.ts so a page's bot brain worker does not carry
 * it: only a player with Premium (or in calibration) loads this, in its own worker.
 */
import {
    PremiumTurnBrain,
    type IPremiumTurnBrainOptions,
    type IPremiumTurnBrainSeed,
} from "../../src/premium/turn_brain";
import { SERVER_NATIVE_HARNESS } from "../../src/simulation/bot_seat/search_profile";
import {
    createHostBotSeatSearchDriver,
    PRODUCTION_BOT_SEAT_SEARCH_HOST,
} from "../../src/simulation/bot_seat/seat_search";

export { startWasmBrainHost } from "./wasm_brain";

/**
 * Premium's turn brain for one player's fight, searching as the server's game process does for Premium: the same host
 * driver and native harness as the bot brain (wasm_brain.ts createWasmBotSeatBrain). Call startWasmBrainHost first.
 */
export function createWasmPremiumTurnBrain(
    seed: IPremiumTurnBrainSeed,
    options: Omit<IPremiumTurnBrainOptions, "driverFactory" | "nativeHarness"> = {},
): PremiumTurnBrain {
    return new PremiumTurnBrain(seed, {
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
