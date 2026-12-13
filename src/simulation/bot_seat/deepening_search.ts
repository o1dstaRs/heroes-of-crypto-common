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

import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import type { IDecisionContext } from "../../ai";
import type { GameAction } from "../../engine/actions";
import type { ILookaheadDeps } from "../lookahead";
import type { ISearchMatchInfo, SearchDriver } from "../search_driver";
import { createV08A19SearchDriver } from "../v0_8_a19_search";
import { V08_A19_DEEP_FIT } from "../v0_8_a19_deep_fit";
import { a19SupportReserveMs, finishA19SupportDecision } from "../a19_support";
import { NativeRolloutReuse } from "../native_rollout_reuse";
import type { Unit } from "../../units/unit";

import { nativeStatisticsOf } from "./rollout_statistics";
import {
    BOT_SEARCH_AI_VERSION,
    BOT_SEARCH_PRODUCTION_PROFILE,
    withBotSearchEnvironment,
    type BotSearchProfile,
    type IBotSearchDriverOptions,
} from "./search_profile";

/*
 * The bot seat's deepening searches: the timed ladder a host think time selects, and the turn-budget ladder of the
 * Zig deepening. Moved from the server (src/api/tournament/v1/brain_search.ts), whose majority vote stays there.
 */

/** A bot seat's search as its host drives it: one decision per turn, the fight's start and its end. */
export interface IBotSearchDriver {
    readonly searchProfileRevision?: string;
    chooseDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[];
    onFightReady(): void;
    onMatchEnd(winner?: string, endReason?: string): void;
}

export interface IBrainSearchLevel {
    readonly id: string;
    readonly budget: Readonly<Record<string, string>>;
    readonly costRatio: number;
}

export const BRAIN_SEARCH_LEVELS: readonly IBrainSearchLevel[] = Object.freeze([
    { id: "deep", budget: V08_A19_DEEP_FIT.deepBudget, costRatio: V08_A19_DEEP_FIT.predictedDeepToStockRatio },
    { id: "deeper", budget: { SEARCH_ROLLOUTS: "16", SEARCH_SHORTLIST: "14", SEARCH_MAX_MELEE: "24" }, costRatio: 2 },
    {
        id: "deepest",
        budget: { SEARCH_ROLLOUTS: "32", SEARCH_SHORTLIST: "18", SEARCH_MAX_MELEE: "32" },
        costRatio: 2,
    },
]);

export const BRAIN_SEARCH_EXTREME_LEVEL: IBrainSearchLevel = Object.freeze({
    id: "extreme",
    budget: Object.freeze({ SEARCH_ROLLOUTS: "64", SEARCH_SHORTLIST: "22", SEARCH_MAX_MELEE: "40" }),
    costRatio: 2,
});

export interface IBrainSearchReport {
    decisions: number;
    level: string;
    elapsedMs: number;
    levels: Record<string, number>;
    /**
     * Clocked decisions that stopped short of their turn budget because of the clock: the host was too slow to search as
     * deep as the budget allows (a faster host would have played a deeper level).
     */
    clockCuts: number;
}

type BudgetedDriver = Pick<SearchDriver, "chooseDecisionWithinBudget" | "onFightReady" | "onMatchEnd">;

const nativeSources = (stock: BudgetedDriver, levels: readonly { driver: BudgetedDriver }[]) => [
    ...nativeStatisticsOf(stock),
    ...levels.flatMap(({ driver }) => nativeStatisticsOf(driver)),
];

export class TimedDeepeningSearchDriver implements IBotSearchDriver {
    private readonly stock: BudgetedDriver;
    private readonly levels: ReadonlyArray<{
        readonly id: string;
        readonly costRatio: number;
        readonly driver: BudgetedDriver;
    }>;
    private readonly thinkMs: number;
    private readonly now: () => number;
    public readonly report: IBrainSearchReport = {
        decisions: 0,
        level: "none",
        elapsedMs: 0,
        levels: {},
        clockCuts: 0,
    };
    public get nativeRolloutSources() {
        return nativeSources(this.stock, this.levels);
    }
    public constructor(
        stock: BudgetedDriver,
        levels: ReadonlyArray<{ readonly id: string; readonly costRatio: number; readonly driver: BudgetedDriver }>,
        thinkMs: number,
        now: () => number = () => performance.now(),
    ) {
        this.stock = stock;
        this.levels = levels;
        this.thinkMs = thinkMs;
        this.now = now;
    }
    public chooseDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        const startedAt = this.now();
        const stock = this.stock.chooseDecisionWithinBudget(unit, version, incumbent, rootDecisionContext, {});
        let best = stock.actions;
        let level = "stock";
        let previousMs = Math.max(1, this.now() - startedAt);
        const reservedMs = a19SupportReserveMs(this.thinkMs, this.stock, unit, version, rootDecisionContext);
        for (const candidate of this.levels) {
            const remainingMs = this.thinkMs - reservedMs - (this.now() - startedAt);
            if (remainingMs <= 0 || previousMs * candidate.costRatio > remainingMs) {
                break;
            }
            const levelStartedAt = this.now();
            const result = candidate.driver.chooseDecisionWithinBudget(unit, version, incumbent, rootDecisionContext, {
                deadlineMs: remainingMs,
            });
            if (!result.withinBudget) {
                break;
            }
            best = result.actions;
            level = candidate.id;
            previousMs = Math.max(1, this.now() - levelStartedAt);
        }
        best = finishA19SupportDecision(this.stock, unit, version, best, rootDecisionContext, startedAt + this.thinkMs);
        this.report.decisions += 1;
        this.report.level = level;
        this.report.elapsedMs = this.now() - startedAt;
        this.report.levels[level] = (this.report.levels[level] ?? 0) + 1;
        return best;
    }
    public onFightReady(): void {
        this.stock.onFightReady();
        for (const level of this.levels) {
            level.driver.onFightReady();
        }
    }
    public onMatchEnd(winner?: string, endReason?: string): void {
        this.stock.onMatchEnd(winner, endReason);
        for (const level of this.levels) {
            level.driver.onMatchEnd(winner, endReason);
        }
    }
}

export const createTimedDeepeningDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options: IBotSearchDriverOptions,
    thinkMs: number,
    levels: readonly IBrainSearchLevel[] = BRAIN_SEARCH_LEVELS,
): TimedDeepeningSearchDriver => {
    if (version !== BOT_SEARCH_AI_VERSION || profile !== BOT_SEARCH_PRODUCTION_PROFILE) {
        throw new Error(`tournament_search_not_supported:${version}:${profile}`);
    }
    return withBotSearchEnvironment(profile, () => {
        const stock = createV08A19SearchDriver(deps, match, undefined, { deferSupport: true });
        const deepened = levels.map((level) => ({
            id: level.id,
            costRatio: level.costRatio,
            driver: createV08A19SearchDriver(deps, match, undefined, {
                budgetOverrides: {
                    ...level.budget,
                    SEARCH_DECISION_DEADLINE_MS: String(thinkMs),
                    SEARCH_CIRCUIT_BREAKER_MS: String(thinkMs * 30),
                },
                deferSupport: true,
            }),
        }));
        return new TimedDeepeningSearchDriver(stock, deepened, thinkMs);
    });
};

const OFFLINE_DEADLINE_MS = 600_000;

export class TurnBudgetDeepeningSearchDriver implements IBotSearchDriver {
    private readonly stock: BudgetedDriver;
    private readonly levels: ReadonlyArray<{
        readonly id: string;
        readonly costRatio: number;
        readonly driver: BudgetedDriver;
    }>;
    private readonly budgetTurns: number;
    private readonly nativeRolloutReuse: boolean | TeamType;
    private readonly clock: { readonly limitMs: number; readonly now: () => number } | undefined;
    public readonly report: IBrainSearchReport = {
        decisions: 0,
        level: "none",
        elapsedMs: 0,
        levels: {},
        clockCuts: 0,
    };
    public get nativeRolloutSources() {
        return nativeSources(this.stock, this.levels);
    }
    public constructor(
        stock: BudgetedDriver,
        levels: ReadonlyArray<{ readonly id: string; readonly costRatio: number; readonly driver: BudgetedDriver }>,
        budgetTurns: number,
        clock?: { readonly limitMs: number; readonly now: () => number },
        nativeRolloutReuse: boolean | TeamType = false,
    ) {
        this.stock = stock;
        this.levels = levels;
        this.budgetTurns = budgetTurns;
        this.clock = clock;
        this.nativeRolloutReuse = nativeRolloutReuse;
    }
    public chooseDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        const clock = this.clock;
        const startedAt = clock?.now() ?? 0;
        const elapsed = (): number => (clock ? clock.now() - startedAt : 0);
        const stock = this.stock.chooseDecisionWithinBudget(unit, version, incumbent, rootDecisionContext, {});
        let best = stock.actions;
        let level = "stock";
        let remaining = this.budgetTurns - stock.rolloutTurns;
        let previous = Math.max(1, stock.rolloutTurns);
        let elapsedMs = elapsed();
        let previousMs = Math.max(1, elapsedMs);
        const reservedMs = clock
            ? a19SupportReserveMs(clock.limitMs, this.stock, unit, version, rootDecisionContext)
            : 0;
        const reuse =
            this.nativeRolloutReuse === true ||
            (typeof this.nativeRolloutReuse === "number" && unit.getTeam() === this.nativeRolloutReuse)
                ? new NativeRolloutReuse()
                : undefined;
        let clockCut = false;
        for (const candidate of this.levels) {
            const remainingMs = clock ? clock.limitMs - reservedMs - elapsedMs : undefined;
            if (remaining <= 0 || previous * candidate.costRatio > remaining) {
                break;
            }
            if (remainingMs !== undefined && previousMs * candidate.costRatio > remainingMs) {
                clockCut = true;
                break;
            }
            const result = candidate.driver.chooseDecisionWithinBudget(unit, version, incumbent, rootDecisionContext, {
                rolloutTurns: remaining,
                ...(remainingMs === undefined ? {} : { deadlineMs: remainingMs }),
                ...(reuse ? { nativeRolloutReuse: reuse } : {}),
            });
            remaining -= result.rolloutTurns;
            const finishedAtMs = elapsed();
            if (
                clock &&
                (finishedAtMs > clock.limitMs ||
                    (!result.withinBudget && remainingMs !== undefined && finishedAtMs - elapsedMs >= remainingMs))
            ) {
                clockCut = true;
                break;
            }
            if (!result.withinBudget) {
                break;
            }
            best = result.actions;
            level = candidate.id;
            previous = Math.max(1, result.rolloutTurns);
            previousMs = Math.max(1, finishedAtMs - elapsedMs);
            elapsedMs = finishedAtMs;
        }
        best = finishA19SupportDecision(
            this.stock,
            unit,
            version,
            best,
            rootDecisionContext,
            clock ? startedAt + clock.limitMs : undefined,
        );
        this.report.decisions += 1;
        this.report.level = level;
        this.report.elapsedMs = elapsed();
        this.report.levels[level] = (this.report.levels[level] ?? 0) + 1;
        if (clockCut) this.report.clockCuts += 1;
        return best;
    }
    public onFightReady(): void {
        this.stock.onFightReady();
        for (const level of this.levels) {
            level.driver.onFightReady();
        }
    }
    public onMatchEnd(winner?: string, endReason?: string): void {
        this.stock.onMatchEnd(winner, endReason);
        for (const level of this.levels) {
            level.driver.onMatchEnd(winner, endReason);
        }
    }
}

export const createTurnBudgetDeepeningDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options: IBotSearchDriverOptions & { timeLimitMs?: number },
    budgetTurns: number,
    levels: readonly IBrainSearchLevel[] = BRAIN_SEARCH_LEVELS,
): TurnBudgetDeepeningSearchDriver => {
    if (version !== BOT_SEARCH_AI_VERSION || profile !== BOT_SEARCH_PRODUCTION_PROFILE) {
        throw new Error(`tournament_search_not_supported:${version}:${profile}`);
    }
    if (!Number.isSafeInteger(budgetTurns) || budgetTurns <= 0) {
        throw new Error(`invalid_turn_budget:${budgetTurns}`);
    }
    const timeLimitMs = options.timeLimitMs;
    if (timeLimitMs !== undefined && (!Number.isFinite(timeLimitMs) || timeLimitMs <= 0)) {
        throw new Error(`invalid_time_limit:${timeLimitMs}`);
    }
    return withBotSearchEnvironment(profile, () => {
        const clock =
            timeLimitMs === undefined || match.offlineDeterministicWork === true
                ? undefined
                : { limitMs: timeLimitMs, now: () => performance.now() };
        const stock = createV08A19SearchDriver(deps, match, undefined, {
            ...(clock ? { budgetOverrides: { ...V08_A19_DEEP_FIT.stockBudget, ...V08_A19_DEEP_FIT.waitBudget } } : {}),
            deferSupport: true,
        });
        const deadline = clock?.limitMs ?? OFFLINE_DEADLINE_MS;
        const deepened = levels.map((level) => ({
            id: level.id,
            costRatio: level.costRatio,
            driver: createV08A19SearchDriver(deps, match, undefined, {
                budgetOverrides: {
                    ...level.budget,
                    SEARCH_DECISION_DEADLINE_MS: String(deadline),
                    SEARCH_CIRCUIT_BREAKER_MS: String(deadline * 30),
                    ...(clock ? V08_A19_DEEP_FIT.waitBudget : {}),
                },
                deferSupport: true,
            }),
        }));
        return new TurnBudgetDeepeningSearchDriver(stock, deepened, budgetTurns, clock, options.nativeRolloutReuse);
    });
};
