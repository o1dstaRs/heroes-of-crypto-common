import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import type { TeamType } from "../../src/generated/protobuf/v1/types_gen";
import { BotSeatBrain, type IBotSeatBrainSeed } from "../../src/simulation/bot_seat/brain";
import { createTurnBudgetDeepeningDriver } from "../../src/simulation/bot_seat/deepening_search";
import type { BotSearchDriverFactory } from "../../src/simulation/bot_seat/search_session";

interface ILiveTurn {
    readonly team: TeamType;
    readonly state: string;
    readonly live: { actions: unknown[]; journalVersion: string; targetMemory: Array<[string, string]> };
}

/** One casual bot fight from the game server: its brain seed and three searched turns (test/fixtures/bot_seat). */
const fixture = JSON.parse(
    gunzipSync(readFileSync(new URL("../fixtures/bot_seat/live_turns.json.gz", import.meta.url))).toString("utf8"),
) as { seed: IBotSeatBrainSeed; turns: ILiveTurn[] };

/** The server parity test's operation-bounded search: the same state always gives the same decision. */
const deterministicSearch: BotSearchDriverFactory = (deps, match, version, profile, options) =>
    createTurnBudgetDeepeningDriver(
        deps,
        { ...match, offlineDeterministicWork: true },
        version,
        profile,
        options ?? {},
        240,
    );

const quietLog = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("a bot seat brain", () => {
    afterEach(() => FightStateManager.getInstance().reset());

    test("decides each recorded turn exactly as the live game server did", () => {
        const brain = new BotSeatBrain(fixture.seed, { driverFactory: deterministicSearch, log: quietLog });
        try {
            expect(fixture.turns.length).toBe(3);
            for (const turn of fixture.turns) {
                expect(brain.decide(turn.team, turn.state)).toEqual(turn.live as never);
            }
            expect(brain.searchCircuit).toBe("closed");
        } finally {
            brain.end();
        }
    });

    test("decides the same while the search keeps its scores for a finalist pass that may not start", () => {
        const brain = new BotSeatBrain(fixture.seed, {
            driverFactory: (deps, match, version, profile, options) =>
                createTurnBudgetDeepeningDriver(
                    deps,
                    { ...match, offlineDeterministicWork: true },
                    version,
                    profile,
                    { ...options, finalistPass: true, anotherDecisionWaits: () => true },
                    240,
                ),
            log: quietLog,
        });
        try {
            for (const turn of fixture.turns) {
                expect(brain.decide(turn.team, turn.state)).toEqual(turn.live as never);
                expect(brain.finalistPass).toBe("queued");
            }
        } finally {
            brain.end();
        }
    });

    test("hands the process-wide fight binding back as it found it", () => {
        const before = FightStateManager.getInstance().getFightProperties();
        const brain = new BotSeatBrain(fixture.seed, { driverFactory: deterministicSearch, log: quietLog });
        try {
            expect(FightStateManager.getInstance().getFightProperties()).toBe(before);
            brain.decide(fixture.turns[0]!.team, fixture.turns[0]!.state);
            expect(FightStateManager.getInstance().getFightProperties()).toBe(before);
        } finally {
            brain.end();
        }
    });

    test("refuses a turn that is not its seat's", () => {
        const brain = new BotSeatBrain(fixture.seed, { driverFactory: deterministicSearch, log: quietLog });
        try {
            const turn = fixture.turns[0]!;
            const other = turn.team === PBTypes.TeamVals.LEFT ? PBTypes.TeamVals.RIGHT : PBTypes.TeamVals.LEFT;
            expect(() => brain.decide(other, turn.state)).toThrow("not_this_team_turn");
        } finally {
            brain.end();
        }
    });
});
