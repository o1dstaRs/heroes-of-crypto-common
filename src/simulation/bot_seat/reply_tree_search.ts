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

import type { IDecisionContext, IEnumeratedCandidate, IEnumerateOptions } from "../../ai";
import { battleMageTargetsEnabled } from "../../ai/battle_mage_targets";
import { a19Attacks, a19IsPlainContactMove } from "../../ai/keep_attack";
import { throughShotLineEnabled } from "../../ai/through_shot_line";
import type { GameAction } from "../../engine/actions";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { Unit } from "../../units/unit";
import type { UnitsHolder } from "../../units/units_holder";
import { a19SupportReserveMs, finishA19SupportDecision } from "../a19_support";
import type { ISearchLeafNet } from "../fight_net";
import type { ILookaheadDeps } from "../lookahead";
import type { ISearchMatchInfo, SearchDriver } from "../search_driver";
import type { ISearchReplyTree } from "../search_reply_tree";
import { createV08A19SearchDriver } from "../v0_8_a19_search";

import type { IBrainSearchReport } from "./deepening_search";
import type { FinalistPassOutcome } from "./finalist_pass";
import { nativeStatisticsOf } from "./rollout_statistics";
import { withBotSearchEnvironment, type BotSearchProfile } from "./search_profile";

/** The numbers of a reply-tree search; the tree's own are ISearchReplyTree's. */
export interface IReplyTreeSearch extends Pick<
    ISearchReplyTree,
    "games" | "faith" | "from" | "explore" | "depth" | "optionFaith" | "optionExplore"
> {
    /** How many moves of each kind the enumerator lists. */
    readonly moves: IEnumerateOptions;
    /** How many of them share the tree: the best of a first pass, which plays every move `from` times. */
    readonly candidates: number;
    /**
     * The rollouts they share instead of `games` when the fight is as good as decided, the first pass's best move within
     * `settled` of a certain win or loss, and while another decision waits for this process.
     */
    readonly fewGames: number;
    readonly settled: number;
}

/**
 * The reply-tree search of a bot seat, in place of the deepening ladder and its finalist pass: a first pass plays every
 * move a few times, and one tree over the best of them (../search_reply_tree.ts) then spends its rollouts where they
 * matter, with both sides choosing their next moves in it.
 *
 * The numbers are those the server's docs/ai_reply_tree_research.md measured: change them only with a new study.
 */
export const REPLY_TREE: IReplyTreeSearch = Object.freeze({
    moves: Object.freeze({
        maxMeleePairs: 16,
        maxMoveDestinations: 6,
        maxShotAims: 6,
        maxAreaThrowCells: 4,
        // The caps keep a strike on every target, a step back beside the steps ahead, and the strikes whose worth is not
        // in their damage.
        preserveAttackTargetCoverage: true,
        preserveMovePostureDiversity: true,
        includeArtifactBarrelAttackCoverage: true,
        includeLastFuseCounterTrades: true,
        includeLastFusePrimaryTrades: true,
        includeLightningSpinCoverage: true,
    }),
    candidates: 24,
    games: 1600,
    fewGames: 200,
    settled: 0.02,
    from: 4,
    faith: 4,
    explore: 0.15,
    depth: 6,
    optionFaith: 8,
    optionExplore: 0.05,
});

/**
 * What the search may play: every move the enumerator lists, the script's first, with two exceptions. Only the script
 * strikes a mountain or raises the Luck Shield. And a unit that could attack does not walk up to an enemy without
 * attacking (the owner's rule of November 21, 2026, src/ai/keep_attack.ts).
 */
export function openMoves(
    unit: Unit,
    moves: readonly IEnumeratedCandidate[],
    unitsHolder: UnitsHolder,
): IEnumeratedCandidate[] {
    const attacks =
        unit.getAttackType() !== PBTypes.AttackVals.RANGE && moves.some(({ actions }) => a19Attacks(actions));
    return moves.filter(
        ({ kind, actions }, index) =>
            index === 0 ||
            (kind !== "mine" && kind !== "defend" && !(attacks && a19IsPlainContactMove(unit, actions, unitsHolder))),
    );
}

/** The tree over candidates the first pass gave `priors`, with `games` rollouts. */
export function replyTreeOf(
    priors: readonly number[],
    { faith, from, explore, depth, optionFaith, optionExplore }: IReplyTreeSearch,
    games: number,
): ISearchReplyTree {
    return {
        games,
        most: Math.min(games, Math.max(64, Math.ceil(games / 2))),
        priors,
        faith,
        from,
        explore,
        depth,
        optionFaith,
        optionExplore,
    };
}

/**
 * The tree's choice, by place in it: the highest worth among the candidates with at least a quarter of the most
 * rollouts. The first one, the first pass's choice, stands when nothing was played, and on ties.
 */
export function chooseFromTree(worths: readonly number[], visits: readonly number[]): number {
    const most = Math.max(...visits);
    if (!(most > 0)) return 0;
    let best = -1;
    for (let index = 0; index < worths.length; index += 1) {
        if (visits[index] >= most / 4 && (best < 0 || worths[index] > worths[best])) best = index;
    }
    return best;
}

type TreeDriver = Pick<
    SearchDriver,
    "rootCandidates" | "scoreFinalists" | "growReplyTree" | "onFightReady" | "onMatchEnd"
>;

export class ReplyTreeSearchDriver {
    public readonly report: IBrainSearchReport = {
        decisions: 0,
        level: "none",
        elapsedMs: 0,
        levels: {},
        clockCuts: 0,
    };
    public constructor(
        private readonly driver: TreeDriver,
        private readonly unitsHolder: UnitsHolder,
        private readonly settings: IReplyTreeSearch = REPLY_TREE,
        private readonly clock?: { readonly limitMs: number; readonly now: () => number },
        private readonly anotherDecisionWaits?: () => boolean,
    ) {}
    public get nativeRolloutSources() {
        return nativeStatisticsOf(this.driver);
    }
    /** How the last decision's tree ended, in the finalist pass's terms; "queued": it was small, as another decision waited. */
    public get finalistPass(): FinalistPassOutcome | undefined {
        return this.report.finalistPass;
    }
    /** Undefined when the native library cannot play this board: the ladder has to. */
    public chooseDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        context?: IDecisionContext,
    ): GameAction[] | undefined {
        const { driver, settings, clock, report } = this;
        const startedAt = clock?.now() ?? 0;
        const elapsed = (): number => (clock ? clock.now() - startedAt : 0);
        const limitMs = clock && clock.limitMs - a19SupportReserveMs(clock.limitMs, driver, unit, version, context);
        const left = (): number | undefined => limitMs && Math.max(1, limitMs - elapsed());
        const options = {
            ...settings.moves,
            preserveMeteoriteTargetCoverage: battleMageTargetsEnabled(unit),
            throughShotFreeAim: throughShotLineEnabled(unit),
        };
        const moves = openMoves(
            unit,
            driver.rootCandidates(unit, version, incumbent, options, context),
            this.unitsHolder,
        );
        let best = incumbent;
        let level = "script";
        let cut = false;
        let outcome: FinalistPassOutcome | undefined;
        if (moves.length > 1) {
            const first = driver.scoreFinalists(unit, version, moves, { rollouts: settings.from, deadlineMs: left() });
            if (first.dropped === "refused") return undefined;
            level = "first-pass";
            cut = first.dropped !== undefined;
            const { means } = first;
            const ranked = means
                .map((_, index) => index)
                .filter((index) => means[index] !== Number.NEGATIVE_INFINITY)
                .sort((a, b) => means[b] - means[a] || a - b)
                .slice(0, settings.candidates);
            if (!cut && ranked.length) best = moves[ranked[0]].actions;
            if (!cut && ranked.length > 1) {
                const busy = this.anotherDecisionWaits?.() === true;
                const chance = means[ranked[0]];
                const settled = Math.min(chance, 1 - chance) < settings.settled;
                const games = busy || settled ? settings.fewGames : settings.games;
                const tree = driver.growReplyTree(
                    unit,
                    version,
                    ranked.map((index) => moves[index]),
                    replyTreeOf(
                        ranked.map((index) => means[index]),
                        settings,
                        games,
                    ),
                    left(),
                );
                if (!tree) return undefined;
                level = "reply-tree";
                cut = tree.cut;
                const pick = chooseFromTree(tree.worths, tree.visits);
                best = moves[ranked[pick]].actions;
                outcome = cut ? "clock" : busy ? "queued" : pick > 0 ? "changed" : "kept";
            }
        }
        best = finishA19SupportDecision(driver, unit, version, best, context, clock && startedAt + clock.limitMs);
        report.finalistPass = outcome;
        report.decisions += 1;
        report.level = level;
        report.elapsedMs = elapsed();
        report.levels[level] = (report.levels[level] ?? 0) + 1;
        if (cut) report.clockCuts += 1;
        return best;
    }
    public onFightReady(): void {
        this.driver.onFightReady();
    }
    public onMatchEnd(winner?: string, endReason?: string): void {
        this.driver.onMatchEnd(winner, endReason);
    }
}

export const createReplyTreeSearchDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    profile: BotSearchProfile,
    leafNet: ISearchLeafNet,
    limitMs: number,
    settings: IReplyTreeSearch = REPLY_TREE,
    anotherDecisionWaits?: () => boolean,
): ReplyTreeSearchDriver =>
    withBotSearchEnvironment(profile, () => {
        const clock = match.offlineDeterministicWork === true ? undefined : { limitMs, now: () => performance.now() };
        const driver = createV08A19SearchDriver(deps, match, undefined, { deferSupport: true, leafNet });
        return new ReplyTreeSearchDriver(driver, deps.unitsHolder, settings, clock, anotherDecisionWaits);
    });
