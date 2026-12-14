import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import type { TeamType } from "../../src/generated/protobuf/v1/types_gen";
import { PremiumTurnBrain, PREMIUM_TURN_STATE_VERSION, type IPremiumTurnState } from "../../src/premium/turn_brain";
import type { IBotSeatBrainSeed } from "../../src/simulation/bot_seat/brain";
import { createTurnBudgetDeepeningDriver } from "../../src/simulation/bot_seat/deepening_search";
import type { BotSearchDriverFactory } from "../../src/simulation/bot_seat/search_session";
import { deserializeState, serializeState } from "../../src/simulation/session_state/state_codec";

/** The bot brain's recorded casual fight (test/fixtures/bot_seat): three turns' restart states. */
const fixture = JSON.parse(
    gunzipSync(readFileSync(new URL("../fixtures/bot_seat/live_turns.json.gz", import.meta.url))).toString("utf8"),
) as { seed: IBotSeatBrainSeed; turns: Array<{ team: TeamType; state: string }> };

/** A restart state cut down to what the server sends a Premium brain (PlaySession's premium turn state). */
const premiumState = (restartState: string): string => {
    const env = deserializeState(restartState) as Record<string, unknown>;
    const state: IPremiumTurnState = {
        v: PREMIUM_TURN_STATE_VERSION,
        sequence: env.latestSequence as number,
        currentActiveUnitId: env.currentActiveUnitId as string,
        unitMeta: env.unitMeta as IPremiumTurnState["unitMeta"],
        grid: env.grid as IPremiumTurnState["grid"],
        fight: env.fight as IPremiumTurnState["fight"],
        holder: env.holder as IPremiumTurnState["holder"],
        units: env.units as IPremiumTurnState["units"],
        damageStats: env.damageStats as IPremiumTurnState["damageStats"],
    };
    return serializeState(state);
};

/** An operation-bounded search, so the same state always gives the same suggestions. */
const deterministicSearch: BotSearchDriverFactory = (deps, match, version, profile, options) =>
    createTurnBudgetDeepeningDriver(
        deps,
        { ...match, offlineDeterministicWork: true },
        version,
        profile,
        options ?? {},
        240,
    );

const newBrain = () =>
    new PremiumTurnBrain(
        { gridType: fixture.seed.gridType, searchSeed: fixture.seed.searchSeed },
        { driverFactory: deterministicSearch, warn: () => undefined },
    );

describe("a Premium turn brain", () => {
    afterEach(() => FightStateManager.getInstance().reset());

    test("suggests the searched turn and its alternatives for the player's own stack, the same in every brain", () => {
        const first = newBrain();
        const second = newBrain();
        try {
            for (const turn of fixture.turns) {
                const state = premiumState(turn.state);
                const advice = first.suggest(state, turn.team);
                expect(advice.status).toBe("ready");
                expect(advice.options.length).toBeGreaterThan(0);
                expect(advice.options[0]!.reasons[0]).toContain("combat search");
                for (const option of advice.options) {
                    expect(option.id).toMatch(/^[0-9a-f]{16}$/);
                    expect(option.label.length).toBeGreaterThan(0);
                }
                expect(second.suggest(state, turn.team)).toEqual(advice);
            }
        } finally {
            first.end();
            second.end();
        }
    });

    test("waits while the active stack is the opponent's", () => {
        const brain = newBrain();
        try {
            const turn = fixture.turns[0]!;
            const other = turn.team === PBTypes.TeamVals.LEFT ? PBTypes.TeamVals.RIGHT : PBTypes.TeamVals.LEFT;
            const advice = brain.suggest(premiumState(turn.state), other);
            expect(advice.status).toBe("waiting");
            expect(advice.options).toEqual([]);
        } finally {
            brain.end();
        }
    });

    test("hands the process-wide fight binding back as it found it", () => {
        const before = FightStateManager.getInstance().getFightProperties();
        const brain = newBrain();
        try {
            brain.suggest(premiumState(fixture.turns[0]!.state), fixture.turns[0]!.team);
            expect(FightStateManager.getInstance().getFightProperties()).toBe(before);
        } finally {
            brain.end();
        }
    });

    test("refuses a state of another version", () => {
        const brain = newBrain();
        try {
            const env = deserializeState(premiumState(fixture.turns[0]!.state)) as Record<string, unknown>;
            expect(() => brain.suggest(serializeState({ ...env, v: 99 }), fixture.turns[0]!.team)).toThrow(
                "unrecognized Premium turn state",
            );
        } finally {
            brain.end();
        }
    });
});
