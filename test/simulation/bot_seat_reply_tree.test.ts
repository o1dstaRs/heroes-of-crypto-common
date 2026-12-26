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
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { IEnumeratedCandidate } from "../../src/ai";
import type { GameAction } from "../../src/engine/actions";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { BotSeatBrain } from "../../src/simulation/bot_seat/brain";
import {
    chooseFromTree,
    openMoves,
    REPLY_TREE,
    ReplyTreeSearchDriver,
    replyTreeOf,
} from "../../src/simulation/bot_seat/reply_tree_search";
import { SERVER_NATIVE_HARNESS } from "../../src/simulation/bot_seat/search_profile";
import {
    createHostBotSeatSearchDriver,
    FIGHT_NET_SUFFIX,
    PRODUCTION_BOT_SEAT_SEARCH_HOST,
    REPLY_TREE_SUFFIX,
} from "../../src/simulation/bot_seat/seat_search";
import type { ISearchLeafNet } from "../../src/simulation/fight_net";
import type { ILookaheadDeps, INativeHarness } from "../../src/simulation/lookahead";
import {
    boardDigest,
    type INativeRolloutBackend,
    NATIVE_ROLLOUTS_ENV,
    setNativeRolloutBackendForTests,
} from "../../src/simulation/native_rollouts";
import type { ISearchFinalistRequest, ISearchFinalistScores } from "../../src/simulation/search_driver";
import type { ISearchReplyTree, ISearchReplyTreeResult } from "../../src/simulation/search_reply_tree";
import type { Unit } from "../../src/units/unit";
import { captureDeterministicRandomState } from "../../src/utils/lib";
import type { XY } from "../../src/utils/math";
import { battleDigest } from "../../zig/parity/digest";
import { atLiveTurn, LIVE_TURNS, QUIET_LOG } from "../fixtures/bot_seat/live_turn";

test("the search plays the numbers its study measured", () => {
    // The server's docs/ai_reply_tree_research.md: a changed number is a new rule and needs a new study.
    expect(REPLY_TREE).toEqual({
        moves: {
            maxMeleePairs: 16,
            maxMoveDestinations: 6,
            maxShotAims: 6,
            maxAreaThrowCells: 4,
            preserveAttackTargetCoverage: true,
            preserveMovePostureDiversity: true,
            includeArtifactBarrelAttackCoverage: true,
            includeLastFuseCounterTrades: true,
            includeLastFusePrimaryTrades: true,
            includeLightningSpinCoverage: true,
        },
        candidates: 24,
        games: 1_600,
        fewGames: 200,
        settled: 0.02,
        from: 4,
        faith: 4,
        explore: 0.15,
        depth: 6,
        optionFaith: 8,
        optionExplore: 0.05,
    });
});

describe("the tree's choice", () => {
    test("is the highest worth among the candidates it kept playing", () => {
        expect(chooseFromTree([0.5, 0.6, 0.55], [100, 400, 300])).toBe(1);
        // Under a quarter of the most rollouts, a worth is still mostly the first pass's estimate.
        expect(chooseFromTree([0.5, 0.9, 0.55], [100, 99, 400])).toBe(2);
        expect(chooseFromTree([0.5, 0.9, 0.55], [100, 100, 400])).toBe(1);
        expect(chooseFromTree([Number.NEGATIVE_INFINITY, 0.2], [0, 5])).toBe(1);
        // Ties, and a deadline before the first rollout, leave the first pass's choice.
        expect(chooseFromTree([0.6, 0.6], [10, 10])).toBe(0);
        expect(chooseFromTree([0.4, 0.6], [0, 0])).toBe(0);
    });

    test("comes from a tree in which no candidate has more than half of the rollouts", () => {
        const priors = [0.7, 0.4, 0];
        expect(replyTreeOf(priors, REPLY_TREE, 800)).toMatchObject({
            games: 800,
            most: 400,
            priors,
            from: 4,
            depth: 6,
        });
        expect(replyTreeOf(priors, REPLY_TREE, 200).most).toBe(100);
        expect(replyTreeOf(priors, REPLY_TREE, 40).most).toBe(40);
    });
});

describe("the moves the search may play", () => {
    afterEach(() => FightStateManager.getInstance().reset());

    test("a unit that could attack does not walk up to an enemy without attacking, and only the script shields or mines", () => {
        atLiveTurn(({ deps, unit }) => {
            const enemies = [...deps.unitsHolder.getAllUnits().values()].filter(
                (other) => !other.isDead() && other.getTeam() !== unit.getTeam(),
            );
            const walk = (cell: XY): IEnumeratedCandidate =>
                ({
                    kind: "move",
                    actions: [{ type: "move_unit", unitId: unit.getId(), path: [cell], targetCells: [cell] }],
                }) as unknown as IEnumeratedCandidate;
            const plain = (kind: string, type: string): IEnumeratedCandidate =>
                ({ kind, actions: [{ type }] }) as unknown as IEnumeratedCandidate;
            const beside = enemies[0]!.getCells()[0]!;
            const near = walk({ x: beside.x, y: beside.y + 1 });
            const cells = Array.from({ length: 256 }, (_, i) => ({ x: i >> 4, y: i & 15 }));
            const apart = (cell: XY): boolean =>
                enemies.every((enemy) =>
                    enemy.getCells().every(({ x, y }) => Math.max(Math.abs(x - cell.x), Math.abs(y - cell.y)) > 1),
                );
            const far = walk(cells.find(apart)!);
            const strike = plain("melee", "melee_attack");
            const wait = plain("wait", "wait_turn");
            const shield = plain("defend", "defend_turn");
            const mine = plain("mine", "obstacle_attack");
            const open = (moves: IEnumeratedCandidate[]) => openMoves(unit, moves, deps.unitsHolder);
            const fighter = unit.getAttackType();
            unit.getAttackType = () => PBTypes.AttackVals.MELEE;
            expect(open([far, near, strike, wait, shield, mine])).toEqual([far, strike, wait]);
            // Without an attack it may walk anywhere; the script's own choice always stays.
            expect(open([far, near, wait])).toEqual([far, near, wait]);
            expect(open([near, strike])).toEqual([near, strike]);
            expect(open([shield, mine, wait])).toEqual([shield, wait]);
            unit.getAttackType = () => PBTypes.AttackVals.RANGE;
            expect(open([far, near, plain("shot", "range_attack")])).toHaveLength(3);
            unit.getAttackType = () => fighter;
        });
    });
});

/**
 * The search on a fake clock. Its unit has four moves, of which the first pass gives the last to be rejected and "b" the
 * best estimate; its tree returns `grown`.
 */
const search = (
    grown: Partial<ISearchReplyTreeResult> | undefined,
    options: {
        moves?: string[];
        first?: Partial<ISearchFinalistScores>;
        firstMs?: number;
        limitMs?: number;
        waits?: boolean;
    } = {},
) => {
    const clock = { now: 0 };
    const passes: { moves: string[]; request: ISearchFinalistRequest }[] = [];
    const trees: { moves: string[]; tree: ISearchReplyTree; deadlineMs?: number }[] = [];
    const typesOf = (moves: readonly { actions: readonly GameAction[] }[]) =>
        moves.map(({ actions }) => actions[0]!.type as string);
    const driver = new ReplyTreeSearchDriver(
        {
            rootCandidates: () =>
                (options.moves ?? ["a", "b", "c", "d"]).map((type) => ({ kind: "wait", actions: [{ type }] })),
            scoreFinalists: (_u: Unit, _v: string, moves: IEnumeratedCandidate[], request: ISearchFinalistRequest) => {
                passes.push({ moves: typesOf(moves), request });
                clock.now += options.firstMs ?? 10;
                return { rolloutTurns: 10, means: [0.4, 0.6, 0.5, Number.NEGATIVE_INFINITY], ...options.first };
            },
            growReplyTree: (
                _u: Unit,
                _v: string,
                moves: IEnumeratedCandidate[],
                tree: ISearchReplyTree,
                deadlineMs?: number,
            ) => {
                trees.push({ moves: typesOf(moves), tree, ...(deadlineMs === undefined ? {} : { deadlineMs }) });
                return grown && { worths: [], visits: [], rolloutTurns: 100, cut: false, ...grown };
            },
            onFightReady: () => undefined,
            onMatchEnd: () => undefined,
        } as never,
        {} as never,
        REPLY_TREE,
        options.limitMs === undefined ? undefined : { limitMs: options.limitMs, now: () => clock.now },
        () => options.waits ?? false,
    );
    const unit = { getTeam: () => 1, getName: () => "Orc", getAttackType: () => PBTypes.AttackVals.RANGE };
    const script = [{ type: "a" }] as unknown as GameAction[];
    const decide = () =>
        driver.chooseDecision(unit as unknown as Unit, "v0.8", script)?.[0]?.type as string | undefined;
    return { driver, decide, passes, trees };
};

describe("the reply-tree search", () => {
    test("plays every move four times, grows one tree over the legal ones, the best first, and plays the tree's", () => {
        const changed = search({ worths: [0.5, 0.7, 0.4], visits: [200, 400, 150] });
        expect(changed.decide()).toBe("c");
        expect(changed.passes).toEqual([{ moves: ["a", "b", "c", "d"], request: { rollouts: 4 } }]);
        expect(changed.trees).toEqual([
            { moves: ["b", "c", "a"], tree: replyTreeOf([0.6, 0.5, 0.4], REPLY_TREE, 1_600) },
        ]);
        expect(changed.driver.report).toMatchObject({ level: "reply-tree", finalistPass: "changed", clockCuts: 0 });
        const kept = search({ worths: [0.7, 0.5, 0.4], visits: [400, 200, 150] });
        expect(kept.decide()).toBe("b");
        expect(kept.driver.finalistPass).toBe("kept");
    });

    test("leaves a board the library refuses to the ladder, in either pass", () => {
        const first = search({}, { first: { dropped: "refused", means: [] } });
        expect(first.decide()).toBeUndefined();
        expect(first.trees).toEqual([]);
        const tree = search(undefined);
        expect(tree.decide()).toBeUndefined();
        for (const { driver } of [first, tree]) expect(driver.report.decisions).toBe(0);
    });

    test("plays nothing for a single move, and no tree for a single legal one", () => {
        const single = search({}, { moves: ["a"] });
        expect(single.decide()).toBe("a");
        expect(single.passes).toEqual([]);
        expect(single.driver.report).toMatchObject({ level: "script", clockCuts: 0 });
        expect(single.driver.finalistPass).toBeUndefined();
        const rejected = Number.NEGATIVE_INFINITY;
        const legal = search({}, { first: { means: [rejected, rejected, 0.1, rejected] } });
        expect(legal.decide()).toBe("c");
        expect(legal.trees).toEqual([]);
    });

    test("gets the time the first pass left; a tree the clock cut still decides, a first pass it cut does not", () => {
        const live = search(
            { worths: [0.5, 0.7, 0], visits: [100, 90, 9], cut: true },
            { limitMs: 1_000, firstMs: 300 },
        );
        expect(live.decide()).toBe("c");
        expect(live.passes[0]!.request.deadlineMs).toBe(1_000);
        expect(live.trees[0]!.deadlineMs).toBe(700);
        expect(live.driver.report).toMatchObject({ finalistPass: "clock", clockCuts: 1, elapsedMs: 300 });
        const late = search({}, { first: { dropped: "clock", means: [0.4, 0.6] }, limitMs: 1_000 });
        expect(late.decide()).toBe("a");
        expect(late.trees).toEqual([]);
        expect(late.driver.report).toMatchObject({ level: "first-pass", clockCuts: 1 });
    });

    test("is small while another decision waits for the process, and when the fight is as good as decided", () => {
        const busy = search({ worths: [0.5, 0.7, 0], visits: [100, 90, 10] }, { waits: true });
        expect(busy.decide()).toBe("c");
        expect(busy.trees[0]!.tree).toMatchObject({ games: 200, most: 100 });
        expect(busy.driver.finalistPass).toBe("queued");
        const games = (best: number): number => {
            const open = search({ worths: [0.5, 0.7], visits: [100, 90] }, { first: { means: [0.01, best, 0, 0] } });
            expect(open.decide()).toBe("a");
            expect(open.driver.finalistPass).toBe("changed");
            return open.trees[0]!.tree.games;
        };
        expect([0.015, 0.02, 0.5, 0.98, 0.985].map(games)).toEqual([200, 1_600, 1_600, 1_600, 200]);
    });
});

/** Everything the battle holds, as the native port's parity checks compare it. */
const board = (deps: ILookaheadDeps) => boardDigest(battleDigest as never, { ...deps, attackHandler: undefined });

describe("a search driver's reply tree", () => {
    const mode = process.env[NATIVE_ROLLOUTS_ENV];
    beforeEach(() => {
        process.env[NATIVE_ROLLOUTS_ENV] = "1";
    });
    afterEach(() => {
        if (mode === undefined) delete process.env[NATIVE_ROLLOUTS_ENV];
        else process.env[NATIVE_ROLLOUTS_ENV] = mode;
        setNativeRolloutBackendForTests(undefined);
        FightStateManager.getInstance().reset();
    });
    /** A library that answers a tree's request with `values`, and refuses every other. */
    const library = (values: number[], overrides: Partial<INativeRolloutBackend> = {}) => {
        const requests: Record<string, unknown>[] = [];
        const answer = (request: Record<string, unknown>) => {
            if (!request.tree) throw new Error("unsupported request");
            requests.push(request);
            return { values, turns: 9, stop: "done", summonSequence: 0, uuidSequence: 1 };
        };
        setNativeRolloutBackendForTests({
            engine: {
                buildInfo: { commonSha: "test" },
                load: () => ({ free: () => undefined }),
                rollouts: (_board: unknown, request: never) => answer(request),
                rolloutPairs: () => [],
                scopeManifest: () => ({}),
            },
            flags: { played: 0, skippedIllegal: 1, aborted: 2, notReached: 3, skippedTail: 4 },
            isRefusal: () => true,
            nowNs: () => 0n,
            refusal: () => null,
            exportState: () => "{}",
            fightNet: "fvn-v1",
            growsReplyTrees: true,
            ...overrides,
        });
        return requests;
    };
    const tree = replyTreeOf([0.4, 0.6], REPLY_TREE, 800);
    const net = { turns: 7, every: 2 };

    test("asks the library once for the root's candidates, and leaves the battle as it was", () => {
        const requests = library([0.7, 0.6, 500, 300]);
        atLiveTurn(({ driver, deps, unit, version, scored }) => {
            const state = () => ({
                board: board(deps),
                random: captureDeterministicRandomState(),
                active: deps.getActiveUnitId(),
            });
            const before = state();
            driver.useLeafNet(net);
            const candidates = scored.candidates.slice(0, 2);
            const grown = driver.growReplyTree(unit, version, candidates, tree, 1_000);
            expect(grown).toEqual({ worths: [0.7, 0.6], visits: [500, 300], rolloutTurns: 9, cut: false });
            expect(state()).toEqual(before);
            expect(requests).toHaveLength(1);
            expect(requests[0]).toMatchObject({
                actor: unit.getId(),
                candidates: candidates.map(({ kind, actions }) => ({ kind, actions })),
                pairs: [],
                tree,
                net,
                horizon: { mode: "turns" },
            });
        }, SERVER_NATIVE_HARNESS);
    });

    test("is not there without a net, or from a library that cannot grow one or refuses the board", () => {
        const grow = (overrides?: Partial<INativeRolloutBackend>, leafNet: ISearchLeafNet | undefined = net) => {
            const requests = library([0.7, 0.6, 500, 300], overrides);
            let grown: unknown;
            atLiveTurn(({ driver, unit, version, scored }) => {
                if (leafNet) driver.useLeafNet(leafNet);
                grown = driver.growReplyTree(unit, version, scored.candidates.slice(0, 2), tree);
            }, SERVER_NATIVE_HARNESS);
            return [grown, requests.length];
        };
        expect(grow()).toEqual([expect.anything(), 1]);
        expect(grow({ growsReplyTrees: false })).toEqual([undefined, 0]);
        expect(grow({ fightNet: undefined })).toEqual([undefined, 0]);
        expect(grow({ refusal: () => "a rule the library does not play" })).toEqual([undefined, 0]);
    });

    test("lists the script's move first and every kind of move, and leaves the battle as it was", () => {
        atLiveTurn(({ driver, deps, unit, version, scored }) => {
            const state = () => ({ board: board(deps), random: captureDeterministicRandomState() });
            const before = state();
            const script = [{ type: "end_turn", unitId: unit.getId() }] as unknown as GameAction[];
            const moves = driver.rootCandidates(unit, version, script, REPLY_TREE.moves);
            expect(moves[0]!.actions).toBe(script);
            expect(new Set(moves.map(({ kind }) => kind))).toContain("wait");
            expect(moves.length).toBeGreaterThan(scored.candidates.length);
            expect(state()).toEqual(before);
        });
    });
});

describe("the bot seat's host with the reply tree", () => {
    afterEach(() => {
        setNativeRolloutBackendForTests(undefined);
        FightStateManager.getInstance().reset();
    });

    test("names it in the search profile where the library has the net and grows trees", () => {
        const revision = (
            library: Partial<INativeRolloutBackend>,
            host = {},
            options = {},
            nativeHarness: INativeHarness = SERVER_NATIVE_HARNESS,
        ) => {
            setNativeRolloutBackendForTests({ playsReplies: true, ...library } as INativeRolloutBackend);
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
                nativeHarness,
                log: QUIET_LOG,
            }).end();
            return profile;
        };
        const able = { fightNet: "fvn-v1", growsReplyTrees: true };
        const ladder = revision(able, { replyTree: false })!;
        expect(ladder.endsWith(FIGHT_NET_SUFFIX)).toBe(true);
        expect(revision(able, { replyTree: true })).toBe(ladder + REPLY_TREE_SUFFIX);
        // A study's driver may name the tree itself, or its own numbers.
        expect(revision(able, { replyTree: false }, { replyTree: { ...REPLY_TREE, games: 1_600 } })).toBe(
            ladder + REPLY_TREE_SUFFIX,
        );
        expect(revision(able, { replyTree: true }, { replyTree: false })).toBe(ladder);
        expect(revision({ fightNet: "fvn-v1" }, { replyTree: true })).toBe(ladder);
        const without = ladder.slice(0, -FIGHT_NET_SUFFIX.length);
        expect(revision({ growsReplyTrees: true }, { replyTree: true })).toBe(without);
        expect(revision(able, { replyTree: true, fightNet: false })).toBe(without);
        // A headless fight's engine names no server: only a host that asks for it searches there as live.
        const headless = { ...SERVER_NATIVE_HARNESS, engine: undefined };
        expect(revision(able, { replyTree: true }, {}, headless)).toBeUndefined();
        expect(revision(able, { replyTree: true, headlessFights: true }, {}, headless)).toBe(
            ladder + REPLY_TREE_SUFFIX,
        );
    });
});
