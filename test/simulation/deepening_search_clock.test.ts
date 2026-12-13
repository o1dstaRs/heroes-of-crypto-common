import { describe, expect, test } from "bun:test";

import type { GameAction } from "../../src/engine/actions";
import { TurnBudgetDeepeningSearchDriver } from "../../src/simulation/bot_seat/deepening_search";
import type { ISearchDecisionBudget } from "../../src/simulation/search_driver";
import type { Unit } from "../../src/units/unit";

const unit = { getTeam: () => 1, getId: () => "unit" } as unknown as Unit;

/** A ladder whose rungs each take a fixed time and number of rollout turns on a fake clock. */
const ladder = (rungs: ReadonlyArray<{ ms: number; turns: number; withinBudget?: boolean }>, limitMs: number) => {
    const clock = { now: 0 };
    const rung = (index: number) => ({
        chooseDecisionWithinBudget: (
            _unit: Unit,
            _version: string,
            _incumbent: GameAction[],
            _context: unknown,
            budget: ISearchDecisionBudget,
        ) => {
            const { ms, turns, withinBudget = true } = rungs[index]!;
            clock.now += ms;
            const metDeadline = budget.deadlineMs !== undefined && ms >= budget.deadlineMs;
            return {
                actions: [{ type: `rung${index}` } as unknown as GameAction],
                withinBudget: withinBudget && !metDeadline,
                rolloutTurns: turns,
            };
        },
        onFightReady: () => undefined,
        onMatchEnd: () => undefined,
    });
    const levels = rungs.slice(1).map((_, index) => ({ id: `L${index + 1}`, costRatio: 4, driver: rung(index + 1) }));
    return new TurnBudgetDeepeningSearchDriver(rung(0) as never, levels as never, 1_000, {
        limitMs,
        now: () => clock.now,
    });
};

const decide = (driver: TurnBudgetDeepeningSearchDriver) =>
    (driver.chooseDecision(unit, "v0.8", []) as unknown as Array<{ type: string }>)[0]!.type;

describe("the turn-budget deepening's clock cuts", () => {
    test("a host that reaches the turn budget first is never cut", () => {
        const driver = ladder(
            [
                { ms: 10, turns: 10 },
                { ms: 40, turns: 40 },
                { ms: 160, turns: 160 },
                { ms: 640, turns: 640 },
                { ms: 2_560, turns: 2_560 },
            ],
            1_000,
        );
        expect(decide(driver)).toBe("rung3");
        expect(driver.report.level).toBe("L3");
        expect(driver.report.clockCuts).toBe(0);
    });

    test("a host three times slower stops a level early and counts the cut", () => {
        const driver = ladder(
            [
                { ms: 30, turns: 10 },
                { ms: 120, turns: 40 },
                { ms: 480, turns: 160 },
                { ms: 1_920, turns: 640 },
            ],
            1_000,
        );
        expect(decide(driver)).toBe("rung2");
        expect(driver.report.level).toBe("L2");
        expect(driver.report.clockCuts).toBe(1);
    });

    test("a level that runs into its deadline is a cut; one that runs out of turns is not", () => {
        const deadline = ladder(
            [
                { ms: 10, turns: 10 },
                { ms: 990, turns: 30 },
            ],
            1_000,
        );
        expect(decide(deadline)).toBe("rung0");
        expect(deadline.report.clockCuts).toBe(1);

        const turns = ladder(
            [
                { ms: 10, turns: 10 },
                { ms: 20, turns: 2_000, withinBudget: false },
            ],
            1_000,
        );
        expect(decide(turns)).toBe("rung0");
        expect(turns.report.clockCuts).toBe(0);
    });
});
