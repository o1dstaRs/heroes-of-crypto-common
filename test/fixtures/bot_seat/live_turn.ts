import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import type { TeamType } from "../../../src/generated/protobuf/v1/types_gen";
import { BotSeatBrain, type IBotSeatBrainSeed } from "../../../src/simulation/bot_seat/brain";
import {
    BOT_SEARCH_PRODUCTION_PROFILE,
    type SERVER_NATIVE_HARNESS,
    withBotSearchEnvironment,
} from "../../../src/simulation/bot_seat/search_profile";
import type { ILookaheadDeps } from "../../../src/simulation/lookahead";
import type { ISearchScoredCandidates, SearchDriver } from "../../../src/simulation/search_driver";
import { createV08A19SearchDriver } from "../../../src/simulation/v0_8_a19_search";
import type { Unit } from "../../../src/units/unit";

/** The recorded fight's brain seed and searched turns (README.md). */
export const LIVE_TURNS = JSON.parse(
    gunzipSync(readFileSync(new URL("live_turns.json.gz", import.meta.url))).toString("utf8"),
) as { seed: IBotSeatBrainSeed; turns: { team: TeamType; state: string }[] };

export const QUIET_LOG = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface ILiveTurnSearch {
    readonly driver: SearchDriver;
    readonly deps: ILookaheadDeps;
    readonly unit: Unit;
    readonly version: string;
    /** What the bot seat's stock search scored. */
    readonly scored: ISearchScoredCandidates;
}

/** Runs `check` inside the first recorded turn, after the bot seat's stock search of it. */
export function atLiveTurn(
    check: (search: ILiveTurnSearch) => void,
    nativeHarness?: typeof SERVER_NATIVE_HARNESS,
): void {
    let failure: unknown = new Error("the turn was not searched");
    const brain = new BotSeatBrain(LIVE_TURNS.seed, {
        driverFactory: (deps, match) => ({
            chooseDecision: (unit, version, incumbent, context) => {
                // The brain plays its incumbent when a search throws, so the failure is kept for the caller.
                try {
                    withBotSearchEnvironment(BOT_SEARCH_PRODUCTION_PROFILE, () => {
                        const driver = createV08A19SearchDriver(deps, { ...match, offlineDeterministicWork: true });
                        driver.onFightReady();
                        const budget = { rolloutTurns: 100_000, keepScored: true };
                        const { scored } = driver.chooseDecisionWithinBudget(unit, version, incumbent, context, budget);
                        check({ driver, deps, unit, version, scored: scored! });
                    });
                    failure = undefined;
                } catch (error) {
                    failure = error;
                }
                return incumbent;
            },
            onFightReady: () => undefined,
            onMatchEnd: () => undefined,
        }),
        nativeHarness,
        log: QUIET_LOG,
    });
    try {
        brain.decide(LIVE_TURNS.turns[0]!.team, LIVE_TURNS.turns[0]!.state);
    } finally {
        brain.end();
    }
    if (failure) throw failure;
}
