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

import type { GameAction } from "../../engine/actions";
import type { ISearchLeafNet } from "../fight_net";
import type { ILookaheadDeps } from "../lookahead";
import type { ISearchMatchInfo } from "../search_driver";
import { getNativeRolloutBackend, nativeRolloutLog, type INativeRolloutStatistics } from "../native_rollouts";
import type { Unit } from "../../units/unit";

import type { FinalistPassOutcome } from "./finalist_pass";
import { canWidenLavaRoute } from "./lava_route_search";
import {
    BOT_SEARCH_AI_VERSION,
    BOT_SEARCH_PRODUCTION_PROFILE,
    BOT_SEARCH_PRODUCTION_REVISION,
    createBotSeatSearchDriver,
    type BotSearchProfile,
    type IBotSearchDriverOptions,
    type BotSeatSearchDriver,
} from "./search_profile";
import { createNightmareEmpowerSupport } from "./nightmare_empower_support";
import { createReplyTreeSearchDriver, REPLY_TREE, type ReplyTreeSearchDriver } from "./reply_tree_search";
import {
    BRAIN_SEARCH_LEVELS,
    createTimedDeepeningDriver,
    createTurnBudgetDeepeningDriver,
    type IBotSearchDriver,
    type IBrainSearchLevel,
} from "./deepening_search";

/*
 * The search a bot seat's host builds (moved from the server's src/api/game/v1/bot_seat_think.ts). The host reads its
 * own switches (environment variables on the server, the page's capabilities in a browser) into IBotSeatSearchHost.
 */

export interface IThinkTimeStatistics {
    thinkMs: number;
    decisions: number;
    [level: string]: number;
}

export const ZIG_BOT_SEARCH_ROLLOUT_TURNS = 20_000;
/** Leave 100 ms of the four-second bot budget for search restoration and the play session. */
export const ZIG_BOT_SEARCH_TIME_MS = 3_900;
export const ZIG_BOT_SEARCH_ENV = "HOC_A19_ZIG_DEEPENING";
export const NIGHTMARE_READY_EMPOWER_ENV = "HOC_A19_NIGHTMARE_READY_EMPOWER";
export const NIGHTMARE_READY_EMPOWER_SUFFIX = "-nightmare-ready-empower-v1";
export const ZIG_ROLLOUT_REUSE_ENV = "HOC_A19_ZIG_ROLLOUT_REUSE";
export const ZIG_ROLLOUT_REUSE_SUFFIX = "-rollout-reuse-v1";
export const FINALIST_PASS_ENV = "HOC_A19_FINALIST_PASS";
export const FINALIST_PASS_SUFFIX = "-finalist-pass-v1";
export const FIGHT_NET_ENV = "HOC_A19_FIGHT_NET";
/** The library's own net (its build info's `fightNet`, zig/src/fight_net.zig) and the way the search asks it. */
export const FIGHT_NET_SUFFIX = "-fight-net-v1";
/**
 * The library's net judges a rollout before its first, third, fifth and seventh script turn and after the last; the
 * rollout is worth the mean (the server's docs/ai_fight_value_research.md).
 */
export const LIVE_LEAF_NET: ISearchLeafNet = Object.freeze({ turns: 7, every: 2 });
export const REPLY_TREE_ENV = "HOC_A19_REPLY_TREE";
export const REPLY_TREE_SUFFIX = "-reply-tree-v1";
export const ZIG_BOT_SEARCH_REVISION = `${BOT_SEARCH_PRODUCTION_REVISION}-zig-deepening-v1`;
export const ZIG_LAVA_ROUTE_REVISION = `${ZIG_BOT_SEARCH_REVISION}-lava-ranged-lead-v1`;
const lavaRouteLevels = (levels: readonly IBrainSearchLevel[]): IBrainSearchLevel[] =>
    levels.map((level) => ({ ...level, budget: { SEARCH_MAX_MOVES: "3", ...level.budget } }));

export const createZigBotSeatSearchDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options: IBotSearchDriverOptions & Pick<IBotSeatSearchHost, "anotherDecisionWaits">,
    levels: readonly IBrainSearchLevel[] = options.levels ?? BRAIN_SEARCH_LEVELS,
) =>
    createTurnBudgetDeepeningDriver(
        deps,
        match,
        version,
        profile,
        { ...options, timeLimitMs: ZIG_BOT_SEARCH_TIME_MS },
        ZIG_BOT_SEARCH_ROLLOUT_TURNS,
        levels,
    );

/**
 * What only the host decides about its bot seat's search. The server reads its environment (bot_seat_think.ts); a
 * browser passes its own answers (native rollouts are "on" once its WebAssembly engine is installed).
 */
export interface IBotSeatSearchHost {
    /** A host think time (ms) that selects the timed deepening instead; undefined for production. */
    readonly thinkMs?: number;
    /** The Zig deepening is allowed (HOC_A19_ZIG_DEEPENING is not "0"). */
    readonly zigDeepening: boolean;
    /** Native rollouts are switched on (HOC_NATIVE_ROLLOUTS "on"), not off or shadow. */
    readonly nativeRolloutsOn: boolean;
    /** Search natively in runMatch's headless fights as well, whose engine is not the server's: evidence collections do. */
    readonly headlessFights?: boolean;
    /** Reuse native samples within a turn unless the driver options say otherwise (HOC_A19_ZIG_ROLLOUT_REUSE not "0"). */
    readonly nativeRolloutReuse: boolean;
    /** The ready-Empower support for Nightmare decks (HOC_A19_NIGHTMARE_READY_EMPOWER not "off"). */
    readonly nightmareReadyEmpower: boolean;
    /** The finalist pass after the Zig ladder (./finalist_pass.ts; HOC_A19_FINALIST_PASS not "off"). */
    readonly finalistPass: boolean;
    /** The library's fight value net judges the Zig ladder's rollouts (LIVE_LEAF_NET; HOC_A19_FIGHT_NET). */
    readonly fightNet: boolean;
    /** The reply tree in place of the ladder (./reply_tree_search.ts; HOC_A19_REPLY_TREE). It needs the fight net. */
    readonly replyTree: boolean;
    /**
     * Whether another bot decision waits for this process, where one brain worker serves many fights. The finalist pass
     * spends idle think time only: it does not start while one waits, and is dropped when one arrives. A reply tree that
     * starts while one waits is small.
     */
    readonly anotherDecisionWaits?: () => boolean;
}

/** The production host: every switch at its default, native rollouts on. */
export const PRODUCTION_BOT_SEAT_SEARCH_HOST: IBotSeatSearchHost = Object.freeze({
    zigDeepening: true,
    nativeRolloutsOn: true,
    nativeRolloutReuse: true,
    nightmareReadyEmpower: true,
    finalistPass: true,
    fightNet: true,
    replyTree: true,
});

/**
 * Use the reply tree for A19 bot seats with a verified Zig backend, or the clocked 32-rollout ladder, which also plays the
 * boards the tree's library refuses. A host's explicit think time takes precedence. The standard factory handles Premium,
 * older profiles and the TypeScript path.
 */
export const createHostBotSeatSearchDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options: IBotSearchDriverOptions,
    host: IBotSeatSearchHost,
): BotSeatSearchDriver & {
    readonly statistics?: IThinkTimeStatistics;
    readonly searchProfileRevision?: string;
    readonly nativeRolloutSources?: readonly Readonly<INativeRolloutStatistics>[];
    /** Searches the clock stopped before the Zig ladder's turn budget (IBrainSearchReport.clockCuts). */
    readonly clockCuts?: number;
    readonly finalistPass?: FinalistPassOutcome;
} => {
    if (!options.deepFit || version !== BOT_SEARCH_AI_VERSION || profile !== BOT_SEARCH_PRODUCTION_PROFILE) {
        return createBotSeatSearchDriver(deps, match, version, profile, options);
    }
    const thinkMs = host.thinkMs;
    const { nativeHarness } = deps;
    const known = nativeHarness?.engine === "server" || (nativeHarness !== undefined && host.headlessFights === true);
    const native =
        thinkMs === undefined && known && host.zigDeepening && host.nativeRolloutsOn ? getNativeRolloutBackend() : null;
    const zigDeepening = native !== null;
    if (thinkMs === undefined && !zigDeepening) {
        return createBotSeatSearchDriver(deps, match, version, profile, options);
    }
    const timeLimit = thinkMs ?? ZIG_BOT_SEARCH_TIME_MS;
    const nativeRolloutReuse = options.nativeRolloutReuse ?? host.nativeRolloutReuse;
    let finalistPass = options.finalistPass ?? host.finalistPass;
    if (finalistPass && native && !native.playsReplies) {
        finalistPass = false;
        nativeRolloutLog(
            "finalist-pass",
            "this library plays no reply model: bot seats search without the finalist pass",
        );
    }
    let leafNet = options.leafNet ?? (host.fightNet ? LIVE_LEAF_NET : undefined);
    if (leafNet && native && !native.fightNet) {
        leafNet = undefined;
        nativeRolloutLog("fight-net", "this library holds no fight value net: bot seats search with the linear leaf");
    }
    let replyTree = options.replyTree ?? host.replyTree;
    if (replyTree && native && !native.growsReplyTrees) {
        replyTree = false;
        nativeRolloutLog("reply-tree", "this library grows no reply tree: bot seats search with the ladder");
    }
    const { anotherDecisionWaits } = host;
    const zigOptions = {
        ...options,
        nativeRolloutReuse,
        finalistPass,
        leafNet,
        ...(anotherDecisionWaits ? { anotherDecisionWaits } : {}),
    };
    const timed = zigDeepening
        ? createZigBotSeatSearchDriver(deps, match, version, profile, zigOptions)
        : createTimedDeepeningDriver(deps, match, version, profile, options, timeLimit);
    const lavaSeat = zigDeepening ? options.lavaRouteTeam : undefined;
    const lavaSearch =
        lavaSeat === undefined
            ? undefined
            : createZigBotSeatSearchDriver(
                  deps,
                  match,
                  version,
                  profile,
                  zigOptions,
                  lavaRouteLevels(options.levels ?? BRAIN_SEARCH_LEVELS),
              );
    const tree =
        zigDeepening && replyTree && leafNet
            ? createReplyTreeSearchDriver(
                  deps,
                  match,
                  profile,
                  leafNet,
                  timeLimit,
                  replyTree === true ? REPLY_TREE : replyTree,
                  anotherDecisionWaits,
              )
            : undefined;
    const searches = [...(tree ? [tree] : []), timed, ...(lavaSearch ? [lavaSearch] : [])];
    const center = lavaSearch ? deps.grid.getCenterCells() : [];
    const support = zigDeepening && host.nightmareReadyEmpower ? createNightmareEmpowerSupport(deps) : undefined;
    const revision =
        (lavaSearch ? ZIG_LAVA_ROUTE_REVISION : ZIG_BOT_SEARCH_REVISION) +
        (nativeRolloutReuse ? ZIG_ROLLOUT_REUSE_SUFFIX : "") +
        (support ? NIGHTMARE_READY_EMPOWER_SUFFIX : "") +
        (finalistPass ? FINALIST_PASS_SUFFIX : "") +
        (leafNet ? FIGHT_NET_SUFFIX : "") +
        (tree ? REPLY_TREE_SUFFIX : "");
    const ladder = (unit: Unit): IBotSearchDriver =>
        lavaSearch &&
        unit.getTeam() === lavaSeat &&
        canWidenLavaRoute(unit, deps.fightProperties.getCurrentLap(), deps.grid, center)
            ? lavaSearch
            : timed;
    let driver: IBotSearchDriver | ReplyTreeSearchDriver = tree ?? timed;
    return {
        ...(zigDeepening ? { searchProfileRevision: revision } : {}),
        chooseDecision: (unit, decisionVersion, incumbent, rootDecisionContext) => {
            const decide = (search: IBotSearchDriver | ReplyTreeSearchDriver): GameAction[] | undefined => {
                driver = search;
                return search.chooseDecision(unit, decisionVersion, incumbent, rootDecisionContext);
            };
            const chosen = (tree && decide(tree)) ?? decide(ladder(unit)) ?? incumbent;
            return support?.choose(unit, chosen, rootDecisionContext) ?? chosen;
        },
        onFightReady() {
            for (const search of searches) search.onFightReady();
            support?.ready();
        },
        onMatchEnd(winner, endReason) {
            for (const search of searches) search.onMatchEnd(winner, endReason);
        },
        get nativeRolloutSources() {
            return searches.flatMap((search) => search.nativeRolloutSources);
        },
        get clockCuts() {
            return searches.reduce((sum, { report }) => sum + report.clockCuts, 0);
        },
        get finalistPass() {
            return driver.finalistPass;
        },
        get statistics(): IThinkTimeStatistics {
            const levels: Record<string, number> = {};
            for (const { report } of searches) {
                for (const [level, count] of Object.entries(report.levels))
                    levels[level] = (levels[level] ?? 0) + count;
            }
            const decisions = searches.reduce((sum, { report }) => sum + report.decisions, 0);
            return { thinkMs: timeLimit, decisions, ...levels };
        },
    };
};
