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

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
    AI_VERSIONS,
    DEFAULT_AI_VERSION,
    getAIStrategy,
    LATEST_AI_VERSION,
    type IAIStrategy,
    type IDecisionContext,
} from "../../src/ai";
import { createV08A19Strategy } from "../../src/ai/versions/v0_8_a19_profile";
import {
    armyProfileOwner,
    isAuraSaturatedArmy,
    isDenseMeleeMagicArmy,
    isMeleeMagicAnchorArmy,
    shouldUseArchetypePlacementAnchor,
    StrategyV0_7,
    v07WaitWeightsV2SupportsInitialRangedCount,
} from "../../src/ai/versions/v0_7";
import {
    applyWaitScorerWeights,
    canWaitOnHourglassMirror,
    DISTILLED_WAIT_WEIGHTS_2026_07_10,
    extractWaitFeatures,
    SIDE_2X1_WAIT_WEIGHTS_2026_08_26,
    v07BakedWaitWeights,
    WAIT_FEATURE_NAMES_V3,
    waitScore,
} from "../../src/ai/versions/wait_scorer";
import { GameActionEngine } from "../../src/engine/action_engine";
import type { GameAction } from "../../src/engine/actions";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { PathHelper } from "../../src/grid/path_helper";
import { PlacementPositionType } from "../../src/grid/placement_properties";
import { RectanglePlacement } from "../../src/grid/rectangle_placement";
import { MoveHandler } from "../../src/handlers/move_handler";
import { SceneLogMock } from "../../src/scene/scene_log_mock";
import type { Unit } from "../../src/units/unit";
import { createCombatTestContext, createTestUnit, placeUnit, testGridSettings } from "../helpers/combat";

const LEFT = PBTypes.TeamVals.LEFT;
const RIGHT = PBTypes.TeamVals.RIGHT;
const ENV_KEYS = [
    "V07_WAIT_SCORER",
    "V07_WAIT_WEIGHTS",
    "V07_WAIT_WEIGHTS_V2",
    "V07_WAIT_WEIGHTS_V2_MAX_INITIAL_RANGED",
    "V07_WAIT_WEIGHTS_V3",
    "V07_WAIT_WEIGHTS_B",
    "V07_WAIT_VERSIONS",
    "V07_WAIT_GUARD",
    "V07_DENSE_MM_SALVAGE_ISOLATION",
    "V07_AURA_CASTER_ROUTER",
    "V07_AURA_CASTER_SPELLS",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
    for (const key of ENV_KEYS) {
        delete process.env[key];
    }
});

afterEach(() => {
    for (const key of ENV_KEYS) {
        const value = savedEnv[key];
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
});

const zeroWeights = (): number[] => DISTILLED_WAIT_WEIGHTS_2026_07_10.w.map(() => 0);

function anyAdjacent(cells: readonly { x: number; y: number }[]): boolean {
    return cells.some((cell, index) =>
        cells.slice(index + 1).some((other) => Math.max(Math.abs(cell.x - other.x), Math.abs(cell.y - other.y)) === 1),
    );
}

class TestStrategyV0_7 extends StrategyV0_7 {
    public finalizeForTest(unit: Unit, context: IDecisionContext, decision: GameAction[]): GameAction[] {
        return this.finalizeDecision(unit, context, decision);
    }
}

interface Board {
    actor: Unit;
    context: IDecisionContext;
    incumbent: GameAction[];
}

function buildBoard(
    enemyAmountAlive = 1,
    actorOptions: Parameters<typeof createTestUnit>[0] = {},
    allyOptions: Parameters<typeof createTestUnit>[0] = {},
): Board {
    const combat = createCombatTestContext();
    const fightProperties = FightStateManager.getInstance().getFightProperties();
    const actor = createTestUnit({ name: "Actor", team: LEFT, initiative: 4, ...actorOptions });
    const ally = createTestUnit({ name: "Ally", team: LEFT, initiative: 2, ...allyOptions });
    const enemyA = createTestUnit({ name: "Enemy A", team: RIGHT, initiative: 3, amountAlive: enemyAmountAlive });
    const enemyB = createTestUnit({ name: "Enemy B", team: RIGHT, initiative: 5, amountAlive: enemyAmountAlive });
    placeUnit(combat.grid, combat.unitsHolder, actor, { x: 3, y: 3 });
    placeUnit(combat.grid, combat.unitsHolder, ally, { x: 5, y: 3 });
    placeUnit(combat.grid, combat.unitsHolder, enemyA, { x: 3, y: 10 });
    placeUnit(combat.grid, combat.unitsHolder, enemyB, { x: 5, y: 10 });
    fightProperties.setTeamUnitsAlive(LEFT, 2);
    fightProperties.setTeamUnitsAlive(RIGHT, 2);

    return {
        actor,
        context: {
            grid: combat.grid,
            matrix: combat.grid.getMatrix(),
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            attackHandler: combat.attackHandler,
            fightProperties,
        },
        incumbent: [
            {
                type: "melee_attack",
                attackerId: actor.getId(),
                targetId: enemyA.getId(),
                attackFrom: { x: 3, y: 9 },
                path: [
                    { x: 3, y: 4 },
                    { x: 3, y: 5 },
                ],
            },
        ],
    };
}

function primeArmyProfile(strategy: Pick<IAIStrategy, "placeArmy">, context: IDecisionContext): void {
    strategy.placeArmy(context.unitsHolder.getAllAllies(LEFT), {
        team: LEFT,
        grid: context.grid,
        unitsHolder: context.unitsHolder,
        pathHelper: context.pathHelper,
        placement: new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5),
    });
}

describe("v0.7 registry", () => {
    it("keeps v0.7 registered after v0.8 is promoted", () => {
        expect(AI_VERSIONS).toContain("v0.7");
        expect(getAIStrategy("v0.7").version).toBe("v0.7");
        expect(LATEST_AI_VERSION).toBe("v0.8");
        expect(DEFAULT_AI_VERSION).toBe("v0.8");
    });
});

describe("v0.7 baked weight resolution", () => {
    it("scopes V2 by initial ranged count and fails closed on malformed limits", () => {
        expect(v07WaitWeightsV2SupportsInitialRangedCount(6)).toBe(true);
        process.env.V07_WAIT_WEIGHTS_V2_MAX_INITIAL_RANGED = "1";
        expect(v07WaitWeightsV2SupportsInitialRangedCount(1)).toBe(true);
        expect(v07WaitWeightsV2SupportsInitialRangedCount(2)).toBe(false);
        process.env.V07_WAIT_WEIGHTS_V2_MAX_INITIAL_RANGED = "";
        expect(v07WaitWeightsV2SupportsInitialRangedCount(0)).toBe(false);
        process.env.V07_WAIT_WEIGHTS_V2_MAX_INITIAL_RANGED = "bad";
        expect(v07WaitWeightsV2SupportsInitialRangedCount(0)).toBe(false);
    });

    it("defaults to the DEPLOYED side-2x1 refit with no env and no gate", () => {
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        // The env-gated pattern's gate is NOT consulted — v0.7's scorer is always armed.
        process.env.V07_WAIT_SCORER = "off";
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
    });

    it("the 2x1-world refit IS the baked default, with V08_SIDE_WAIT_2X1=0 as the kill switch", () => {
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        // Only the exact "0" reverts; any other value keeps the deployed default.
        process.env.V08_SIDE_WAIT_2X1 = "0";
        expect(v07BakedWaitWeights()).toEqual(DISTILLED_WAIT_WEIGHTS_2026_07_10);
        process.env.V08_SIDE_WAIT_2X1 = "off";
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        delete process.env.V08_SIDE_WAIT_2X1;
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        // An explicit raw override still beats the default, and all-zero still disables the stage.
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 3, w: zeroWeights() });
        expect(v07BakedWaitWeights()).toEqual({ b: 3, w: zeroWeights() });
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 0, w: zeroWeights() });
        expect(v07BakedWaitWeights()).toBeNull();
        delete process.env.V07_WAIT_WEIGHTS;
    });

    it("the 2x1 candidate itself is a well-formed, distinct 41-dim vector", () => {
        expect(SIDE_2X1_WAIT_WEIGHTS_2026_08_26.w).toHaveLength(DISTILLED_WAIT_WEIGHTS_2026_07_10.w.length);
        expect(SIDE_2X1_WAIT_WEIGHTS_2026_08_26.w.every((x) => Number.isFinite(x))).toBe(true);
        expect(SIDE_2X1_WAIT_WEIGHTS_2026_08_26).not.toEqual(DISTILLED_WAIT_WEIGHTS_2026_07_10);
    });

    it("honors a valid V07_WAIT_WEIGHTS override", () => {
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 7, w: zeroWeights() });
        expect(v07BakedWaitWeights()).toEqual({ b: 7, w: zeroWeights() });
    });

    it("treats an ALL-ZERO override as the anchor (null: scorer never fires)", () => {
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 0, w: zeroWeights() });
        expect(v07BakedWaitWeights()).toBeNull();
    });

    it("falls back to the DEPLOYED defaults on malformed env — a bad env never de-bakes live play", () => {
        process.env.V07_WAIT_WEIGHTS = "{not json";
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1, w: [1, 2, 3] });
        expect(v07BakedWaitWeights()).toEqual(SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
    });
});

describe("v0.7 strategy — baked wait scorer", () => {
    it("recognizes the fixed aura, melee-magic, and Area Throw policy domains", () => {
        const auraArmy = Array.from({ length: 3 }, () =>
            createTestUnit({ auraEffects: ["Luck"], auraRanges: [2], auraIsBuff: [true] }),
        );
        const brawlerArmy = [
            ...Array.from({ length: 4 }, () => createTestUnit({ attackType: PBTypes.AttackVals.MELEE_MAGIC })),
            createTestUnit(),
            createTestUnit(),
        ];
        const salvageArmy = [
            ...brawlerArmy.slice(0, 3),
            createTestUnit({ attackType: PBTypes.AttackVals.MELEE_MAGIC, spells: ["System:Resurrection"] }),
            ...brawlerArmy.slice(4),
        ];
        const rangedArmy = Array.from({ length: 6 }, () =>
            createTestUnit({ attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 }),
        );
        const areaThrow = createTestUnit({ abilities: ["Area Throw"] });
        const largeCaliber = createTestUnit({ abilities: ["Large Caliber"] });

        expect(isAuraSaturatedArmy(auraArmy)).toBe(true);
        expect(isAuraSaturatedArmy([...auraArmy, createTestUnit()])).toBe(false);
        expect(isDenseMeleeMagicArmy(brawlerArmy.slice(0, 1))).toBe(false);
        expect(isMeleeMagicAnchorArmy(brawlerArmy.slice(0, 1))).toBe(false);
        for (let density = 2; density <= brawlerArmy.length; density += 1) {
            expect(isDenseMeleeMagicArmy(brawlerArmy.slice(0, density))).toBe(true);
            expect(isMeleeMagicAnchorArmy(brawlerArmy.slice(0, density))).toBe(true);
        }
        expect(isDenseMeleeMagicArmy(salvageArmy)).toBe(true);
        expect(isMeleeMagicAnchorArmy(salvageArmy)).toBe(false);
        expect(shouldUseArchetypePlacementAnchor(rangedArmy, [areaThrow])).toBe(true);
        expect(shouldUseArchetypePlacementAnchor(rangedArmy, [largeCaliber])).toBe(false);
        expect(shouldUseArchetypePlacementAnchor([...rangedArmy.slice(0, 5), createTestUnit()], [areaThrow])).toBe(
            false,
        );
    });

    it("classifies partial placement requests from the complete team in the holder", () => {
        const combat = createCombatTestContext();
        const enemy = createTestUnit({ team: RIGHT, abilities: ["Area Throw"] });
        const ranged = Array.from({ length: 3 }, (_, index) =>
            createTestUnit({ name: `Ranged ${index}`, team: LEFT, attackType: PBTypes.AttackVals.RANGE }),
        );
        const melee = createTestUnit({ name: "Melee ally", team: LEFT });
        combat.unitsHolder.addUnit(enemy);
        for (const unit of [...ranged, melee]) combat.unitsHolder.addUnit(unit);
        const zone = new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5);

        const placed = new StrategyV0_7().placeArmy(ranged, {
            team: LEFT,
            grid: combat.grid,
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            placement: zone,
        });

        expect(placed.size).toBe(ranged.length);
        // The full team is mixed, so v0.6's Area Throw dispersion remains active. Classifying only the
        // ranged subset would incorrectly choose the packed v0.4 pure-range anchor.
        expect(anyAdjacent([...placed.values()])).toBe(false);
    });

    it("uses exact v0.4 placement only for a pure ranged army facing Area Throw", () => {
        const placeAgainst = (ability: string, version: "v0.4" | "v0.6" | "v0.7") => {
            const combat = createCombatTestContext();
            const enemy = createTestUnit({ team: RIGHT, abilities: [ability] });
            const ranged = Array.from({ length: 4 }, (_, index) =>
                createTestUnit({ name: `Ranged ${index}`, team: LEFT, attackType: PBTypes.AttackVals.RANGE }),
            );
            combat.unitsHolder.addUnit(enemy);
            for (const unit of ranged) combat.unitsHolder.addUnit(unit);
            return [
                ...getAIStrategy(version)
                    .placeArmy(ranged, {
                        team: LEFT,
                        grid: combat.grid,
                        unitsHolder: combat.unitsHolder,
                        pathHelper: new PathHelper(testGridSettings),
                        placement: new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5),
                    })
                    .values(),
            ];
        };

        expect(placeAgainst("Area Throw", "v0.7")).toEqual(placeAgainst("Area Throw", "v0.4"));
        expect(placeAgainst("Large Caliber", "v0.7")).toEqual(placeAgainst("Large Caliber", "v0.6"));
    });

    it("fails closed before profile priming and classifies a partial request from the complete army", () => {
        const { actor, context, incumbent } = buildBoard(10, {
            attackType: PBTypes.AttackVals.MELEE_MAGIC,
        });
        const secondMeleeMage = createTestUnit({
            name: "Second Melee Mage",
            team: LEFT,
            attackType: PBTypes.AttackVals.MELEE_MAGIC,
        });
        const excludedSalvageUnit = createTestUnit({
            name: "Excluded Salvage Unit",
            team: LEFT,
            spells: ["System:Resurrection"],
        });
        placeUnit(context.grid, context.unitsHolder, secondMeleeMage, { x: 7, y: 3 });
        placeUnit(context.grid, context.unitsHolder, excludedSalvageUnit, { x: 9, y: 3 });
        context.fightProperties!.setTeamUnitsAlive(LEFT, 4);
        const strategy = new TestStrategyV0_7();
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });

        // Without placement, a late takeover does not infer a profile from survivors or run the scorer.
        expect(strategy.finalizeForTest(actor, context, incumbent)).toBe(incumbent);
        strategy.placeArmy([actor, secondMeleeMage], {
            team: LEFT,
            grid: context.grid,
            unitsHolder: context.unitsHolder,
            pathHelper: context.pathHelper,
            placement: new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5),
        });

        // The omitted holder unit has Resurrection, so the complete army is salvage-supported and must not
        // be anchored. Classifying only the two-unit placement subset would incorrectly preserve incumbent.
        expect(strategy.finalizeForTest(actor, context, incumbent)).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);

        process.env.V07_DENSE_MM_SALVAGE_ISOLATION = "1";
        expect(strategy.finalizeForTest(actor, context, incumbent)).toBe(incumbent);
        const cast: GameAction[] = [
            {
                type: "cast_spell",
                casterId: actor.getId(),
                spellName: "Resurrection",
                targetId: actor.getId(),
            },
        ];
        expect(strategy.finalizeForTest(actor, context, cast)).toBe(cast);

        // Only the exact experiment value is behavior-changing.
        process.env.V07_DENSE_MM_SALVAGE_ISOLATION = "on";
        expect(strategy.finalizeForTest(actor, context, incumbent)).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
    });

    it("keeps a single melee-magic stack scorer-eligible under dense salvage isolation", () => {
        const { actor, context, incumbent } = buildBoard(10, {
            attackType: PBTypes.AttackVals.MELEE_MAGIC,
            spells: ["System:Wind Flow"],
        });
        const strategy = new TestStrategyV0_7();
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        process.env.V07_DENSE_MM_SALVAGE_ISOLATION = "1";
        primeArmyProfile(strategy, context);

        expect(strategy.finalizeForTest(actor, context, incumbent)).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
    });

    it("keeps the incumbent when fight state is unavailable", () => {
        const { actor, context, incumbent } = buildBoard(10);
        const contextWithoutFight: IDecisionContext = { ...context, fightProperties: undefined };

        expect(applyWaitScorerWeights(actor, contextWithoutFight, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("keeps an incumbent wait untouched", () => {
        const { actor, context } = buildBoard(10);
        const incumbent: GameAction[] = [{ type: "wait_turn", unitId: actor.getId() }];

        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("keeps the incumbent for a team's lone living stack", () => {
        const { actor, context, incumbent } = buildBoard(10);
        context.fightProperties!.setTeamUnitsAlive(LEFT, 1);

        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("keeps the incumbent when the actor is already queued on the hourglass", () => {
        const { actor, context, incumbent } = buildBoard(10);
        const fightProperties = context.fightProperties!;
        fightProperties.enqueueHourglass(actor.getId());
        fightProperties.restoreAlreadyHourglass([]);

        expect(fightProperties.hourglassIncludes(actor.getId())).toBe(true);
        expect(fightProperties.hasAlreadyHourglass(actor.getId())).toBe(false);
        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("keeps the incumbent after the actor has made its turn", () => {
        const { actor, context, incumbent } = buildBoard(10);
        context.fightProperties!.addAlreadyMadeTurn(LEFT, actor.getId());

        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("keeps the incumbent after the actor has already used its hourglass", () => {
        const { actor, context, incumbent } = buildBoard(10);
        const fightProperties = context.fightProperties!;
        fightProperties.restoreAlreadyHourglass([actor.getId()]);

        expect(fightProperties.hourglassIncludes(actor.getId())).toBe(false);
        expect(fightProperties.hasAlreadyHourglass(actor.getId())).toBe(true);
        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("fails closed when malformed state produces a non-finite score", () => {
        const { actor, context, incumbent } = buildBoard(10);
        Object.defineProperty(actor, "getInitiative", { value: () => Number.NaN });

        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
    });

    it("matches the exact committed linear scorer at an eligible decision point", () => {
        const { actor, context, incumbent } = buildBoard();
        const fightProperties = context.fightProperties!;
        expect(canWaitOnHourglassMirror(actor, fightProperties, context.unitsHolder.getAllUnits())).toBe(true);
        const score = waitScore(
            SIDE_2X1_WAIT_WEIGHTS_2026_08_26,
            extractWaitFeatures(actor, context.unitsHolder, fightProperties, incumbent),
        );
        const actual = applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights());
        expect(actual).toEqual(score > 0 ? [{ type: "wait_turn", unitId: actor.getId() }] : incumbent);
        expect(score).not.toBe(0);
    });

    it("replaces an eligible action when the committed scorer is positive", () => {
        const { actor, context, incumbent } = buildBoard(10);
        const fightProperties = context.fightProperties!;
        const score = waitScore(
            DISTILLED_WAIT_WEIGHTS_2026_07_10,
            extractWaitFeatures(actor, context.unitsHolder, fightProperties, incumbent),
        );

        expect(score).toBeGreaterThan(0);
        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
    });

    it("emits a wait that the action engine accepts at a positive-score decision point", () => {
        const { actor, context } = buildBoard(10);
        const fightProperties = context.fightProperties!;
        fightProperties.startFight();
        fightProperties.startTurn(LEFT, 1_000);

        expect(
            getAIStrategy("v0.6")
                .decideTurn(actor, context)
                .some((action) => action.type === "wait_turn"),
        ).toBe(false);
        const strategy = getAIStrategy("v0.7");
        primeArmyProfile(strategy, context);
        const actions = strategy.decideTurn(actor, context);
        expect(actions).toEqual([{ type: "wait_turn", unitId: actor.getId() }]);

        const engine = new GameActionEngine({
            fightProperties,
            grid: context.grid,
            unitsHolder: context.unitsHolder,
            moveHandler: new MoveHandler(testGridSettings, context.grid, context.unitsHolder),
            sceneLog: new SceneLogMock(),
            attackHandler: context.attackHandler,
            getCurrentActiveUnitId: () => actor.getId(),
        });
        const result = engine.apply(actions[0]);

        expect(result.completed).toBe(true);
        expect(result.rejectionReason).toBeUndefined();
        expect(result.events).toContainEqual({ type: "unit_waited", unitId: actor.getId(), team: LEFT });
        expect(fightProperties.hourglassIncludes(actor.getId())).toBe(true);
        expect(fightProperties.hasAlreadyMadeTurn(actor.getId())).toBe(false);
    });

    it("applies the baked scorer after the full inherited v0.6 decision chain", () => {
        const { actor, context } = buildBoard();
        const incumbent = getAIStrategy("v0.6").decideTurn(actor, context);
        const expected = applyWaitScorerWeights(actor, context, incumbent, SIDE_2X1_WAIT_WEIGHTS_2026_08_26);
        const strategy = getAIStrategy("v0.7");
        primeArmyProfile(strategy, context);
        expect(strategy.decideTurn(actor, context)).toEqual(expected);
    });

    it("the baked scorer never converts a RANGE unit — the training-support guard (ranged-collapse fix)", () => {
        const combat = createCombatTestContext();
        const fightProperties = FightStateManager.getInstance().getFightProperties();
        const actor = createTestUnit({
            name: "Shooter",
            team: LEFT,
            initiative: 4,
            attackType: PBTypes.AttackVals.RANGE,
            rangeShots: 5,
        });
        const ally = createTestUnit({
            name: "Shooter Ally",
            team: LEFT,
            initiative: 2,
            attackType: PBTypes.AttackVals.RANGE,
            rangeShots: 5,
        });
        const enemy = createTestUnit({ name: "Enemy", team: RIGHT, initiative: 3, amountAlive: 10 });
        placeUnit(combat.grid, combat.unitsHolder, actor, { x: 3, y: 3 });
        placeUnit(combat.grid, combat.unitsHolder, ally, { x: 5, y: 3 });
        placeUnit(combat.grid, combat.unitsHolder, enemy, { x: 3, y: 10 });
        fightProperties.setTeamUnitsAlive(LEFT, 2);
        fightProperties.setTeamUnitsAlive(RIGHT, 1);
        const context: IDecisionContext = {
            grid: combat.grid,
            matrix: combat.grid.getMatrix(),
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            attackHandler: combat.attackHandler,
            fightProperties,
        };
        const incumbent: GameAction[] = [{ type: "range_attack", attackerId: actor.getId(), targetId: enemy.getId() }];
        expect(canWaitOnHourglassMirror(actor, fightProperties, context.unitsHolder.getAllUnits())).toBe(true);
        // even a z=+1000-everywhere override cannot make the baked stage wait a ranged unit...
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toBe(incumbent);
        // ...unless the guard is explicitly lifted (the pre-fix behavior, kept for experiments)
        process.env.V07_WAIT_GUARD = "off";
        expect(applyWaitScorerWeights(actor, context, incumbent, v07BakedWaitWeights())).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
    });

    it("a V07_WAIT_WEIGHTS override steers v0.7's act-vs-wait decision", () => {
        const { actor, context } = buildBoard();
        expect(canWaitOnHourglassMirror(actor, context.fightProperties!, context.unitsHolder.getAllUnits())).toBe(true);
        const plainV06 = getAIStrategy("v0.6").decideTurn(actor, context);
        const strategy = getAIStrategy("v0.7");
        primeArmyProfile(strategy, context);
        // z = +1000 everywhere: every eligible non-wait decision becomes a wait (a policy wait stays a wait).
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        expect(strategy.decideTurn(actor, context).some((a) => a.type === "wait_turn")).toBe(true);
        // z = -1000 everywhere: the scorer never fires; v0.7 returns exactly v0.6's decision.
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: -1_000, w: zeroWeights() });
        expect(strategy.decideTurn(actor, context)).toEqual(plainV06);
    });

    it("anchors ranged actors by default but lets V07_WAIT_GUARD=off reproduce the scorer experiment", () => {
        const { actor, context } = buildBoard(10, {
            attackType: PBTypes.AttackVals.RANGE,
            rangeShots: 5,
        });
        const plainV06 = getAIStrategy("v0.6").decideTurn(actor, context);
        expect(plainV06.some((action) => action.type === "wait_turn")).toBe(false);

        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        const strategy = getAIStrategy("v0.7");
        primeArmyProfile(strategy, context);

        expect(strategy.decideTurn(actor, context)).toEqual(plainV06);
        process.env.V07_WAIT_GUARD = "off";
        expect(strategy.decideTurn(actor, context)).toEqual([{ type: "wait_turn", unitId: actor.getId() }]);
    });

    it("preserves a committed cast while leaving non-cast mage turns scorer-eligible", () => {
        const { actor, context, incumbent } = buildBoard(10, {
            attackType: PBTypes.AttackVals.MELEE_MAGIC,
        });
        const strategy = new TestStrategyV0_7();
        const cast: GameAction[] = [
            {
                type: "cast_spell",
                casterId: actor.getId(),
                spellName: "Wind Flow",
                targetId: actor.getId(),
            },
        ];
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        primeArmyProfile(strategy, context);

        expect(strategy.finalizeForTest(actor, context, cast)).toBe(cast);
        expect(strategy.finalizeForTest(actor, context, incumbent)).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
    });

    it("keeps V3 default-off and limits an armed candidate to unprotected RANGE actions", () => {
        const ranged = buildBoard(10, { attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 });
        const strategy = new TestStrategyV0_7();
        primeArmyProfile(strategy, ranged.context);
        const shot: GameAction[] = [
            {
                type: "range_attack",
                attackerId: ranged.actor.getId(),
                targetId: ranged.context.unitsHolder.getAllEnemyUnits(LEFT)[0].getId(),
            },
        ];
        const positiveV3 = JSON.stringify({ b: 5, w: new Array(WAIT_FEATURE_NAMES_V3.length).fill(0) });
        const zeroV3 = JSON.stringify({ b: 0, w: new Array(WAIT_FEATURE_NAMES_V3.length).fill(0) });

        expect(strategy.finalizeForTest(ranged.actor, ranged.context, shot)).toBe(shot);
        process.env.V07_WAIT_WEIGHTS_V3 = "malformed";
        expect(strategy.finalizeForTest(ranged.actor, ranged.context, shot)).toBe(shot);
        process.env.V07_WAIT_WEIGHTS_V3 = zeroV3;
        expect(strategy.finalizeForTest(ranged.actor, ranged.context, shot)).toBe(shot);
        process.env.V07_WAIT_WEIGHTS_V3 = positiveV3;
        expect(strategy.finalizeForTest(ranged.actor, ranged.context, shot)).toEqual([
            { type: "wait_turn", unitId: ranged.actor.getId() },
        ]);

        const protectedActions: GameAction[][] = [
            ranged.incumbent,
            [{ type: "cast_spell", casterId: ranged.actor.getId(), spellName: "Wind Flow" }],
            [
                {
                    type: "area_throw_attack",
                    attackerId: ranged.actor.getId(),
                    targetCell: { x: 3, y: 10 },
                },
            ],
        ];
        for (const incumbent of protectedActions) {
            expect(strategy.finalizeForTest(ranged.actor, ranged.context, incumbent)).toBe(incumbent);
        }
    });

    it("an armed V3 leaves melee, mage, and aura policy paths unchanged", () => {
        const positiveV3 = JSON.stringify({ b: 5, w: new Array(WAIT_FEATURE_NAMES_V3.length).fill(0) });
        const compareFinalized = (actorOptions: Parameters<typeof createTestUnit>[0]) => {
            const board = buildBoard(10, actorOptions);
            const strategy = new TestStrategyV0_7();
            primeArmyProfile(strategy, board.context);
            const baseline = strategy.finalizeForTest(board.actor, board.context, board.incumbent);
            process.env.V07_WAIT_WEIGHTS_V3 = positiveV3;
            expect(strategy.finalizeForTest(board.actor, board.context, board.incumbent)).toEqual(baseline);
            delete process.env.V07_WAIT_WEIGHTS_V3;
        };
        compareFinalized({});
        compareFinalized({ attackType: PBTypes.AttackVals.MAGIC });
        compareFinalized({ attackType: PBTypes.AttackVals.MELEE_MAGIC });

        const auraOptions = { auraEffects: ["Luck"], auraRanges: [2], auraIsBuff: [true] };
        const aura = buildBoard(10, auraOptions, auraOptions);
        const auraStrategy = new StrategyV0_7();
        primeArmyProfile(auraStrategy, aura.context);
        const baseline = auraStrategy.decideTurn(aura.actor, aura.context);
        process.env.V07_WAIT_WEIGHTS_V3 = positiveV3;
        expect(auraStrategy.decideTurn(aura.actor, aura.context)).toEqual(baseline);
    });

    it("ALL-ZERO weights reproduce v0.6 on a non-caster board", () => {
        const { actor, context } = buildBoard(10);
        const plainV06 = getAIStrategy("v0.6").decideTurn(actor, context);
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 0, w: zeroWeights() });
        expect(getAIStrategy("v0.7").decideTurn(actor, context)).toEqual(plainV06);
    });

    it("leaves v0.6 byte-identical: baked weights never leak into the env-gated stage", () => {
        const { actor, context } = buildBoard(10);
        const plain = getAIStrategy("v0.6").decideTurn(actor, context);
        // Even with override weights present in the env, v0.6's scorer stays behind its own gate + scope.
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        expect(getAIStrategy("v0.6").decideTurn(actor, context)).toEqual(plain);
        expect(plain.some((action) => action.type === "wait_turn")).toBe(false);
    });
});

describe("v0.7 army profile restore", () => {
    const meleeMage = { attackType: PBTypes.AttackVals.MELEE_MAGIC, spells: ["System:Wind Flow"] };

    it("re-primes a fresh instance, which then decides like the one placement primed", () => {
        const { actor, context, incumbent } = buildBoard(10, meleeMage);
        process.env.V07_WAIT_WEIGHTS = JSON.stringify({ b: 1_000, w: zeroWeights() });
        process.env.V07_DENSE_MM_SALVAGE_ISOLATION = "1";
        const placed = new TestStrategyV0_7();
        primeArmyProfile(placed, context);
        const profile = placed.getArmyProfile(context.unitsHolder, LEFT);
        expect(profile).toBeDefined();

        const restored = new TestStrategyV0_7();
        // Without a profile the scorer keeps the incumbent, as for a late takeover.
        expect(restored.finalizeForTest(actor, context, incumbent)).toBe(incumbent);
        restored.restoreArmyProfile(context.unitsHolder, LEFT, profile!);

        expect(restored.getArmyProfile(context.unitsHolder, LEFT)).toEqual(profile!);
        expect(restored.getArmyProfile(context.unitsHolder, RIGHT)).toBeUndefined();
        expect(restored.finalizeForTest(actor, context, incumbent)).toEqual([
            { type: "wait_turn", unitId: actor.getId() },
        ]);
        expect(restored.finalizeForTest(actor, context, incumbent)).toEqual(
            placed.finalizeForTest(actor, context, incumbent),
        );
    });

    it("keeps the profile placement already primed", () => {
        const { context } = buildBoard(10, meleeMage);
        const strategy = new StrategyV0_7();
        primeArmyProfile(strategy, context);
        const primed = { ...strategy.getArmyProfile(context.unitsHolder, LEFT)! };
        strategy.restoreArmyProfile(context.unitsHolder, LEFT, {
            auraSaturated: !primed.auraSaturated,
            denseMeleeMagic: !primed.denseMeleeMagic,
            meleeMagicAnchor: !primed.meleeMagicAnchor,
            initialRanged: primed.initialRanged + 3,
        });

        expect(strategy.getArmyProfile(context.unitsHolder, LEFT)).toEqual(primed);
    });

    it("finds the profile owner under the A19 placement layers", () => {
        const a19 = createV08A19Strategy();
        const owner = armyProfileOwner(a19);

        expect(owner).toBeInstanceOf(StrategyV0_7);
        expect(owner?.version).toBe("v0.8");
        expect(armyProfileOwner(new StrategyV0_7())).toBeInstanceOf(StrategyV0_7);
        expect(armyProfileOwner(getAIStrategy("v0.1"))).toBeUndefined();
        expect(armyProfileOwner(undefined)).toBeUndefined();
    });
});
