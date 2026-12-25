/*
 * -----------------------------------------------------------------------------
 * This file is part of the common code of the Heroes of Crypto.
 *
 * Heroes of Crypto and Heroes of Crypto AI are registered trademarks.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 * -----------------------------------------------------------------------------
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import type { IEnumeratedCandidate } from "../../src/ai";
import type { GameAction } from "../../src/engine/actions";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import type { TeamType } from "../../src/generated/protobuf/v1/types_gen";
import { BotSeatBrain } from "../../src/simulation/bot_seat/brain";
import {
    TurnBudgetDeepeningSearchDriver,
    type IFinalistPassOptions,
} from "../../src/simulation/bot_seat/deepening_search";
import { chooseFinalist, FINALIST_PASS, selectFinalists } from "../../src/simulation/bot_seat/finalist_pass";
import { SERVER_NATIVE_HARNESS } from "../../src/simulation/bot_seat/search_profile";
import {
    createHostBotSeatSearchDriver,
    FIGHT_NET_SUFFIX,
    FINALIST_PASS_SUFFIX,
    PRODUCTION_BOT_SEAT_SEARCH_HOST,
} from "../../src/simulation/bot_seat/seat_search";
import type { ILookaheadDeps } from "../../src/simulation/lookahead";
import {
    boardDigest,
    type INativeRolloutBackend,
    NATIVE_ROLLOUTS_ENV,
    setNativeRolloutBackendForTests,
} from "../../src/simulation/native_rollouts";
import type {
    ISearchDecisionBudget,
    ISearchFinalistRequest,
    ISearchFinalistScores,
} from "../../src/simulation/search_driver";
import type { Unit } from "../../src/units/unit";
import { captureDeterministicRandomState } from "../../src/utils/lib";
import { battleDigest } from "../../zig/parity/digest";
import { atLiveTurn, LIVE_TURNS, QUIET_LOG } from "../fixtures/bot_seat/live_turn";

test("the pass plays the rule its studies measured", () => {
    // The server's docs/ai_finalist_pass_research.md (FN1, FN2): a changed number is a new rule and needs a new study.
    expect(FINALIST_PASS).toEqual({
        finalists: 3,
        rollouts: 16,
        rolloutTurns: 25_000,
        minLead: 0.01,
        minMaterialLead: 0.001,
        reply: { horizon: 4, first: 6 },
    });
});

describe("the finalist choice", () => {
    test("takes the ladder's move first, then the best selectable others, material breaking ties", () => {
        const candidates = ["a", "b", "c", "d", "e", "f"].map(
            (type) => ({ kind: "move", actions: [{ type }] }) as unknown as IEnumeratedCandidate,
        );
        const estimates = [0.5, 0.9, 0.7, 0.7, Number.NEGATIVE_INFINITY, 0.2];
        const materials = [0.1, 0.1, 0.2, 0.3, 0.9, 0.9];
        const finalists = (selectable: number[], known: number[] | undefined, best = candidates[1].actions) =>
            selectFinalists(best, { candidates, estimates, materials: known, selectable }).map((finalist) =>
                candidates.indexOf(finalist),
            );
        expect(finalists([0, 1, 2, 3, 4, 5], materials)).toEqual([1, 3, 2]);
        expect(finalists([0, 1, 2, 3, 4, 5], undefined)).toEqual([1, 2, 3]);
        expect(finalists([0, 1, 5], materials)).toEqual([1, 0, 5]);
        expect(finalists([1, 4], materials)).toEqual([1]);
        // A move the ladder did not score (a support rule's) has no finalists.
        expect(finalists([0, 1, 2], materials, [{ type: "z" }] as unknown as GameAction[])).toEqual([]);
    });

    test("needs a lead of 0.01, or exactly the best mean with more material", () => {
        expect(chooseFinalist([0.5, 0.505, 0.4])).toBe(0);
        expect(chooseFinalist([0.5, 0.51, 0.9])).toBe(2);
        expect(chooseFinalist([1, 1, 1], [0.4, 0.4005, 0.5])).toBe(2);
        expect(chooseFinalist([1, 1], [0.4, 0.4005])).toBe(0);
        expect(chooseFinalist([1, 1])).toBe(0);
        // An illegal finalist never wins, and an illegal choice is not replaced here.
        expect(chooseFinalist([0.5, Number.NEGATIVE_INFINITY])).toBe(0);
        expect(chooseFinalist([Number.NEGATIVE_INFINITY, 0.5])).toBe(0);
    });
});

/** A ladder on a fake clock whose every level scores four moves and plays "b"; its finalist rollouts return `scores`. */
const ladder = (
    scores: Partial<ISearchFinalistScores>,
    options: {
        pass?: IFinalistPassOptions;
        limitMs?: number;
        levels?: readonly { ms?: number; withinBudget?: boolean; estimates?: number[] }[];
        pin?: boolean;
    } = {},
) => {
    const clock = { now: 0 };
    const requests: { level: number; finalists: string[]; request: ISearchFinalistRequest }[] = [];
    const budgets: ISearchDecisionBudget[] = [];
    const candidates = ["a", "b", "c", "d"].map((type) => ({
        kind: "move",
        actions: [{ type }] as unknown as GameAction[],
    }));
    const levels = options.levels ?? [{}];
    const rung = (level: number) => ({
        chooseDecisionWithinBudget: (_u: Unit, _v: string, _i: unknown, _c: unknown, budget: ISearchDecisionBudget) => {
            const { ms = 10, withinBudget = true, estimates = [0.4, 0.6, 0.5, 0.3] } = levels[level]!;
            budgets.push(budget);
            clock.now += ms;
            return {
                actions: candidates[1]!.actions,
                withinBudget,
                rolloutTurns: 10,
                ...(budget.keepScored
                    ? { scored: { candidates, estimates, materials: undefined, selectable: [0, 1, 2, 3] } }
                    : {}),
            };
        },
        scoreFinalists: (_u: Unit, _v: string, played: typeof candidates, request: ISearchFinalistRequest) => {
            const finalists = played.map(({ actions }) => (actions[0] as unknown as { type: string }).type);
            requests.push({ level, finalists, request });
            return { rolloutTurns: 100, means: [], ...scores };
        },
        keepsShooterPin: () => options.pin ?? false,
        onFightReady: () => undefined,
        onMatchEnd: () => undefined,
    });
    const driver = new TurnBudgetDeepeningSearchDriver(
        rung(0) as never,
        levels.slice(1).map((_, index) => ({ id: `L${index + 1}`, costRatio: 1, driver: rung(index + 1) })) as never,
        1_000,
        options.limitMs === undefined ? undefined : { limitMs: options.limitMs, now: () => clock.now },
        false,
        "pass" in options ? options.pass : { seat: true },
    );
    const unit = { getTeam: () => 1, getId: () => "unit" } as unknown as Unit;
    const decide = () => (driver.chooseDecision(unit, "v0.8", []) as unknown as { type: string }[])[0]!.type;
    return { driver, decide, requests, budgets };
};

describe("the finalist pass after the ladder", () => {
    test("off, or on for the other seat, the ladder decides exactly as without it", () => {
        for (const pass of [undefined, { seat: 2 as TeamType }]) {
            const off = ladder({ means: [0, 1, 0] }, { pass });
            expect(off.decide()).toBe("b");
            expect(off.requests).toEqual([]);
            expect(off.budgets.every((budget) => !("keepScored" in budget))).toBe(true);
            expect(off.driver.report.finalistPass).toBeUndefined();
        }
        expect(ladder({ means: [0, 1, 0] }, { pass: { seat: 1 as TeamType } }).decide()).toBe("c");
    });

    test("replaces the ladder's move only when a finalist beats it", () => {
        const clear = ladder({ means: [0.5, 0.75, 0.6] });
        expect(clear.decide()).toBe("c");
        expect(clear.driver.report.finalistPass).toBe("changed");
        expect(clear.requests).toEqual([
            {
                level: 0,
                finalists: ["b", "c", "a"],
                request: { rollouts: 16, rolloutTurns: 25_000, reply: { horizon: 4, first: 6 } },
            },
        ]);
        const kept = ladder({ means: [0.75, 0.755, 0.6] });
        expect(kept.decide()).toBe("b");
        expect(kept.driver.report.finalistPass).toBe("kept");
        const tie = { means: [1, 1, 1], materials: [0.2, 0.3, 0.25] };
        expect(ladder(tie).decide()).toBe("c");
        // The search's shooter-pin rule holds on an exact tie, not against a lead.
        expect(ladder(tie, { pin: true }).decide()).toBe("b");
        expect(ladder({ means: [0.5, 0.75, 0.6] }, { pin: true }).decide()).toBe("c");
    });

    test("plays the finalists of the deepest completed level", () => {
        const levels = [{}, { estimates: [0.1, 0.6, 0.2, 0.3] }, { withinBudget: false, estimates: [0.9, 0.6, 0, 0] }];
        const deep = ladder({ means: [0.5, 0.75, 0.6] }, { levels });
        expect(deep.decide()).toBe("d");
        expect(deep.requests.map(({ level, finalists }) => ({ level, finalists }))).toEqual([
            { level: 1, finalists: ["b", "d", "c"] },
        ]);
    });

    test("a dropped pass changes nothing, whatever it had scored, and says why", () => {
        for (const dropped of ["clock", "turns", "waiting", "refused"] as const) {
            const cut = ladder({ dropped, means: [0.1, 0.9] }, { limitMs: 1_000 });
            expect(cut.decide()).toBe("b");
            expect(cut.driver.report.finalistPass).toBe(dropped);
            // clockCuts judge the ladder alone: a browser that counts them must not stop for a dropped pass.
            expect(cut.driver.report.clockCuts).toBe(0);
        }
    });

    test("gets only the time the ladder left, and does not start without any", () => {
        const live = ladder({ means: [0.5, 0.75, 0.6] }, { limitMs: 1_000, levels: [{ ms: 300 }] });
        expect(live.decide()).toBe("c");
        expect(live.requests[0]!.request.deadlineMs).toBe(700);
        const late = ladder({ means: [0.5, 0.75, 0.6] }, { limitMs: 1_000, levels: [{ ms: 1_000 }] });
        expect(late.decide()).toBe("b");
        expect(late.requests).toEqual([]);
        expect(late.driver.report.finalistPass).toBe("clock");
    });

    test("does not start while another decision waits for the process", () => {
        let waits = true;
        const anotherDecisionWaits = () => waits;
        const busy = ladder({ means: [0.5, 0.75, 0.6] }, { pass: { seat: true, anotherDecisionWaits } });
        expect(busy.decide()).toBe("b");
        expect(busy.requests).toEqual([]);
        expect(busy.driver.report.finalistPass).toBe("queued");
        waits = false;
        expect(busy.decide()).toBe("c");
        expect(busy.requests[0]!.request.anotherDecisionWaits).toBe(anotherDecisionWaits);
        expect(busy.driver.report.finalistPass).toBe("changed");
    });
});

/** Everything the battle holds, as the native port's parity checks compare it. */
const board = (deps: ILookaheadDeps) => boardDigest(battleDigest as never, { ...deps, attackHandler: undefined });

describe("a search driver's finalist rollouts", () => {
    const mode = process.env[NATIVE_ROLLOUTS_ENV];
    afterEach(() => {
        if (mode === undefined) delete process.env[NATIVE_ROLLOUTS_ENV];
        else process.env[NATIVE_ROLLOUTS_ENV] = mode;
        setNativeRolloutBackendForTests(undefined);
        FightStateManager.getInstance().reset();
    });
    const request = { rollouts: 2, rolloutTurns: 100_000, reply: { horizon: 4, first: 0 } };

    test("repeat the ladder's own samples until the enemy looks ahead, and leave the battle as it was", () => {
        process.env[NATIVE_ROLLOUTS_ENV] = "0";
        atLiveTurn(({ driver, deps, unit, version, scored }) => {
            const state = () => ({
                board: board(deps),
                random: captureDeterministicRandomState(),
                active: deps.getActiveUnitId(),
            });
            const before = state();
            const finalists = scored.candidates.slice(0, 2);
            const script = driver.scoreFinalists(unit, version, finalists, request);
            expect(script.dropped).toBeUndefined();
            expect(script.means).toEqual(scored.estimates.slice(0, 2));
            expect(script.materials).toHaveLength(2);
            // The look-ahead's nested games are paid as rollout turns.
            const reply = { horizon: 4, first: 6 };
            const looked = driver.scoreFinalists(unit, version, finalists, { ...request, reply });
            expect(looked.rolloutTurns).toBeGreaterThan(2 * script.rolloutTurns);
            expect(driver.scoreFinalists(unit, version, finalists, { ...request, reply })).toEqual(looked);
            expect(state()).toEqual(before);
        });
    });

    test("play the bank the library plays", () => {
        // zig/src/selftest/finalist (scripts/record_finalist_fixture.ts): ffi.zig's test replays the same rollouts.
        process.env[NATIVE_ROLLOUTS_ENV] = "0";
        const [bank] = JSON.parse(
            readFileSync(new URL("../../zig/src/selftest/finalist/expected.json", import.meta.url), "utf8"),
        ) as { turns: number; pairs: Record<"value" | "material", string>[] }[];
        const mean = (key: "value" | "material") =>
            bank!.pairs.reduce((sum, pair) => sum + Buffer.from(pair[key], "hex").readDoubleBE(), 0) /
            bank!.pairs.length;
        atLiveTurn(({ driver, unit, version, scored }) => {
            expect(driver.scoreFinalists(unit, version, scored.candidates.slice(0, 1), FINALIST_PASS)).toEqual({
                rolloutTurns: bank!.turns,
                means: [mean("value")],
                materials: [mean("material")],
            });
        });
    });

    test("stop on the clock, the turn budget and a waiting decision, and then leave the battle as it was", () => {
        process.env[NATIVE_ROLLOUTS_ENV] = "0";
        atLiveTurn(({ driver, deps, unit, version, scored }) => {
            const before = board(deps);
            const finalists = scored.candidates.slice(0, 3);
            const drop = (limits: Partial<ISearchFinalistRequest>) =>
                driver.scoreFinalists(unit, version, finalists, { ...request, ...limits });
            expect(drop({ deadlineMs: 0.001 })).toMatchObject({ dropped: "clock", means: [] });
            const turns = drop({ rolloutTurns: 1 });
            expect(turns.dropped).toBe("turns");
            expect(turns.rolloutTurns).toBeLessThan(10);
            const asked: number[] = [];
            const waiting = drop({ anotherDecisionWaits: () => asked.push(asked.length) === 2 });
            expect(waiting.dropped).toBe("waiting");
            expect(waiting.means).toHaveLength(1);
            expect(board(deps)).toBe(before);
            // The driver goes on searching with neither limit left behind.
            expect(drop({}).dropped).toBeUndefined();
        });
    });

    test("never play in TypeScript when native rollouts are on: a refused bank drops the pass", () => {
        process.env[NATIVE_ROLLOUTS_ENV] = "1";
        setNativeRolloutBackendForTests(null);
        atLiveTurn(({ driver, unit, version, scored }) => {
            const { tsBanks } = driver.nativeRolloutStatistics;
            const refused = driver.scoreFinalists(unit, version, scored.candidates.slice(0, 2), request);
            expect(refused).toMatchObject({ dropped: "refused", rolloutTurns: 0, means: [] });
            expect(driver.nativeRolloutStatistics.tsBanks).toBe(tsBanks);
        }, SERVER_NATIVE_HARNESS);
    });

    test("a library without the reply model refuses the bank instead of ignoring it", () => {
        process.env[NATIVE_ROLLOUTS_ENV] = "1";
        const library = {
            engine: { buildInfo: { commonSha: "old" }, load: () => ({ free: () => undefined }) },
            refusal: () => "the test's ladder stays in TypeScript",
            isRefusal: () => true,
        } as unknown as INativeRolloutBackend;
        setNativeRolloutBackendForTests(library);
        atLiveTurn(({ driver, unit, version, scored }) => {
            const refused = driver.scoreFinalists(unit, version, scored.candidates.slice(0, 2), request);
            expect(refused.dropped).toBe("refused");
            expect(driver.nativeRolloutStatistics.fallback.reply_model).toBe(1);
        }, SERVER_NATIVE_HARNESS);
    });
});

describe("the bot seat's search host", () => {
    afterEach(() => {
        setNativeRolloutBackendForTests(undefined);
        FightStateManager.getInstance().reset();
    });

    test("plays the pass by default and the fight net where it is on, and says so in the search profile", () => {
        const revision = (library: Partial<INativeRolloutBackend>, host = {}, options = {}) => {
            setNativeRolloutBackendForTests(library as INativeRolloutBackend);
            let profile: string | undefined;
            new BotSeatBrain(LIVE_TURNS.seed, {
                driverFactory: (deps, match, version, search, seat) => {
                    const driver = createHostBotSeatSearchDriver(
                        deps,
                        match,
                        version,
                        search,
                        { ...seat, ...options },
                        { ...PRODUCTION_BOT_SEAT_SEARCH_HOST, ...host },
                    );
                    profile = driver.searchProfileRevision;
                    return driver;
                },
                nativeHarness: SERVER_NATIVE_HARNESS,
                log: QUIET_LOG,
            }).end();
            return profile!;
        };
        const library = { playsReplies: true, fightNet: "fvn-v1" };
        const on = revision(library, { fightNet: false });
        expect(on.endsWith(FINALIST_PASS_SUFFIX)).toBe(true);
        const off = on.slice(0, -FINALIST_PASS_SUFFIX.length);
        expect(revision(library, { finalistPass: false, fightNet: false })).toBe(off);
        expect(revision(library, { fightNet: false }, { finalistPass: false })).toBe(off);
        expect(revision(library, { finalistPass: false, fightNet: false }, { finalistPass: 2 })).toBe(on);
        expect(revision(library, { fightNet: true })).toBe(on + FIGHT_NET_SUFFIX);
        expect(revision(library, { fightNet: false }, { leafNet: { id: 3, turns: 9 } })).toBe(on + FIGHT_NET_SUFFIX);
        // A library that cannot play the look-ahead or has no net leaves the ladder alone.
        expect(revision({ fightNet: "fvn-v1" }, { fightNet: false })).toBe(off);
        expect(revision({ playsReplies: true }, { fightNet: true })).toBe(on);
    });

    test("a brain reports the last turn's pass, and none for a turn without a search", () => {
        let outcome: "changed" | undefined = "changed";
        const brain = new BotSeatBrain(LIVE_TURNS.seed, {
            driverFactory: () => ({
                chooseDecision: (_unit, _version, incumbent) => incumbent,
                onFightReady: () => undefined,
                onMatchEnd: () => undefined,
                get finalistPass() {
                    return outcome;
                },
            }),
            log: QUIET_LOG,
        });
        const [turn] = LIVE_TURNS.turns;
        try {
            expect(brain.finalistPass).toBeUndefined();
            brain.decide(turn!.team, turn!.state);
            expect(brain.finalistPass).toBe("changed");
            outcome = undefined;
            brain.decide(turn!.team, turn!.state);
            expect(brain.finalistPass).toBeUndefined();
        } finally {
            brain.end();
        }
    });
});
