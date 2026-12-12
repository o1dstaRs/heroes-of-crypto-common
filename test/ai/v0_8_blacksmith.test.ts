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

import { afterEach, describe, expect, it } from "bun:test";

import type { IDecisionContext, IPlacementContext } from "../../src/ai";
import { StrategyV0_8, V08_BLACKSMITH_ROLE_VERSIONS_ENV } from "../../src/ai/versions/v0_8";
import { StrategyV0_8S } from "../../src/ai/versions/v0_8s";
import {
    prioritizeV08BlacksmithCraft,
    v08BlacksmithCraftPlacement,
    v08BlacksmithCraftRecipientValue,
    v08BlacksmithCraftRecipientsAt,
    v08PublicRosterPunishesCraftCluster,
} from "../../src/ai/versions/v0_8_blacksmith";
import {
    isV08BacklineProtectionBeneficiary,
    v08BacklineProtectorKind,
    V08_ANGEL_SCREEN_RANGE,
} from "../../src/ai/versions/v0_8_backline_protector";
import { V08_URGENT_FINISH_START_LAP } from "../../src/ai/versions/v0_8_dominant_finish";
import type { GameAction } from "../../src/engine/actions";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { PathHelper } from "../../src/grid/path_helper";
import { PlacementPositionType } from "../../src/grid/placement_properties";
import { RectanglePlacement } from "../../src/grid/rectangle_placement";
import { footprintCellsForAnchor } from "../../src/simulation/footprint";
import type { Unit } from "../../src/units/unit";
import type { XY } from "../../src/utils/math";
import { createCombatTestContext, createTestUnit, placeUnit, testGridSettings } from "../helpers/combat";

const LEFT = PBTypes.TeamVals.LEFT;
const RIGHT = PBTypes.TeamVals.RIGHT;
const MELEE = PBTypes.AttackVals.MELEE;
const RANGE = PBTypes.AttackVals.RANGE;
const savedBlacksmithScope = process.env[V08_BLACKSMITH_ROLE_VERSIONS_ENV];

afterEach(() => {
    if (savedBlacksmithScope === undefined) delete process.env[V08_BLACKSMITH_ROLE_VERSIONS_ENV];
    else process.env[V08_BLACKSMITH_ROLE_VERSIONS_ENV] = savedBlacksmithScope;
});

const decisionContext = (combat: ReturnType<typeof createCombatTestContext>): IDecisionContext => ({
    grid: combat.grid,
    matrix: combat.grid.getMatrix(),
    unitsHolder: combat.unitsHolder,
    pathHelper: new PathHelper(testGridSettings),
    attackHandler: combat.attackHandler,
    fightProperties: FightStateManager.getInstance().getFightProperties(),
});

const blacksmith = (): Unit =>
    createTestUnit({
        team: LEFT,
        name: "Blacksmith",
        attackType: MELEE,
        attack: 9,
        damageMin: 2,
        damageMax: 3,
        amountAlive: 100,
        maxHp: 9,
        stackPower: 4,
        spells: ["System:Craft", "System:Armor Rune", "System:Weapon Rune"],
    });

const cast = (actions: readonly GameAction[]): Extract<GameAction, { type: "cast_spell" }> | undefined =>
    actions.find((action): action is Extract<GameAction, { type: "cast_spell" }> => action.type === "cast_spell");

describe("v0.8 Blacksmith Craft router", () => {
    it("makes the legal max-recipient, max-combat-value Craft the native incumbent", () => {
        const combat = createCombatTestContext();
        const smith = blacksmith();
        const highRanged = createTestUnit({
            team: LEFT,
            name: "High ranged",
            attackType: RANGE,
            damageMax: 20,
            amountAlive: 10,
            rangeShots: 8,
        });
        const highMelee = createTestUnit({
            team: LEFT,
            name: "High melee",
            attackType: MELEE,
            damageMax: 20,
            amountAlive: 10,
        });
        const lowFirst = createTestUnit({
            team: LEFT,
            name: "Low first",
            attackType: MELEE,
            damageMax: 1,
        });
        const lowSecond = createTestUnit({
            team: LEFT,
            name: "Low second",
            attackType: MELEE,
            damageMax: 1,
        });
        const enemy = createTestUnit({ team: RIGHT, name: "Enemy" });
        placeUnit(combat.grid, combat.unitsHolder, smith, { x: 2, y: 2 });
        placeUnit(combat.grid, combat.unitsHolder, highRanged, { x: 5, y: 5 });
        placeUnit(combat.grid, combat.unitsHolder, highMelee, { x: 6, y: 5 });
        placeUnit(combat.grid, combat.unitsHolder, lowFirst, { x: 9, y: 9 });
        placeUnit(combat.grid, combat.unitsHolder, lowSecond, { x: 10, y: 9 });
        placeUnit(combat.grid, combat.unitsHolder, enemy, { x: 13, y: 13 });
        const context = decisionContext(combat);
        const incumbent: GameAction[] = [{ type: "defend_turn", unitId: smith.getId() }];

        const selected = prioritizeV08BlacksmithCraft(smith, context, incumbent);
        const action = cast(selected);
        expect(action?.spellName).toBe("Craft");
        expect(action?.targetCell).toBeDefined();
        expect(v08BlacksmithCraftRecipientsAt(smith, context, action!.targetCell!).map((unit) => unit.getId())).toEqual(
            [highMelee.getId(), highRanged.getId()].sort(),
        );
    });

    it("does not spend Craft on one recipient and preserves only a stationary guaranteed kill", () => {
        const singleCombat = createCombatTestContext();
        const singleSmith = blacksmith();
        const loneAlly = createTestUnit({ team: LEFT, name: "Lone ally" });
        const distantEnemy = createTestUnit({ team: RIGHT, name: "Distant enemy" });
        placeUnit(singleCombat.grid, singleCombat.unitsHolder, singleSmith, { x: 2, y: 2 });
        placeUnit(singleCombat.grid, singleCombat.unitsHolder, loneAlly, { x: 8, y: 8 });
        placeUnit(singleCombat.grid, singleCombat.unitsHolder, distantEnemy, { x: 13, y: 13 });
        const hold: GameAction[] = [{ type: "defend_turn", unitId: singleSmith.getId() }];
        expect(prioritizeV08BlacksmithCraft(singleSmith, decisionContext(singleCombat), hold)).toBe(hold);

        const killCombat = createCombatTestContext();
        const killSmith = blacksmith();
        const first = createTestUnit({ team: LEFT, name: "Craft first", damageMax: 10, amountAlive: 10 });
        const second = createTestUnit({ team: LEFT, name: "Craft second", damageMax: 10, amountAlive: 10 });
        const victim = createTestUnit({ team: RIGHT, name: "Certain victim", maxHp: 1, armor: 0 });
        placeUnit(killCombat.grid, killCombat.unitsHolder, killSmith, { x: 2, y: 2 });
        placeUnit(killCombat.grid, killCombat.unitsHolder, victim, { x: 3, y: 2 });
        placeUnit(killCombat.grid, killCombat.unitsHolder, first, { x: 7, y: 7 });
        placeUnit(killCombat.grid, killCombat.unitsHolder, second, { x: 8, y: 7 });
        const guaranteed: GameAction[] = [
            {
                type: "melee_attack",
                attackerId: killSmith.getId(),
                targetId: victim.getId(),
                attackFrom: { ...killSmith.getBaseCell() },
            },
        ];
        expect(prioritizeV08BlacksmithCraft(killSmith, decisionContext(killCombat), guaranteed)).toBe(guaranteed);
    });

    it("releases Craft during the universal dominant-finish sprint", () => {
        const combat = createCombatTestContext();
        const smith = blacksmith();
        const first = createTestUnit({ team: LEFT, name: "Craft first" });
        const second = createTestUnit({ team: LEFT, name: "Craft second" });
        const enemy = createTestUnit({ team: RIGHT, name: "Live enemy" });
        placeUnit(combat.grid, combat.unitsHolder, smith, { x: 2, y: 2 });
        placeUnit(combat.grid, combat.unitsHolder, first, { x: 7, y: 7 });
        placeUnit(combat.grid, combat.unitsHolder, second, { x: 8, y: 7 });
        placeUnit(combat.grid, combat.unitsHolder, enemy, { x: 13, y: 13 });
        const fightProperties = FightStateManager.getInstance().getFightProperties();
        while (fightProperties.getCurrentLap() < V08_URGENT_FINISH_START_LAP) fightProperties.flipLap();
        const finish: GameAction[] = [{ type: "defend_turn", unitId: smith.getId() }];

        expect(prioritizeV08BlacksmithCraft(smith, decisionContext(combat), finish)).toBe(finish);
    });

    it("is wired into the shipped strategy and can isolate one exact alias for paired a13 trials", () => {
        const combat = createCombatTestContext();
        const smith = blacksmith();
        const first = createTestUnit({ team: LEFT, name: "Craft first", damageMax: 10, amountAlive: 10 });
        const second = createTestUnit({ team: LEFT, name: "Craft second", damageMax: 10, amountAlive: 10 });
        const enemy = createTestUnit({ team: RIGHT, name: "Distant enemy" });
        placeUnit(combat.grid, combat.unitsHolder, smith, { x: 2, y: 2 });
        placeUnit(combat.grid, combat.unitsHolder, first, { x: 7, y: 7 });
        placeUnit(combat.grid, combat.unitsHolder, second, { x: 8, y: 7 });
        placeUnit(combat.grid, combat.unitsHolder, enemy, { x: 13, y: 13 });
        const context = decisionContext(combat);

        process.env[V08_BLACKSMITH_ROLE_VERSIONS_ENV] = "v0.8";
        expect(cast(new StrategyV0_8().decideTurn(smith, context))?.spellName).toBe("Craft");
        expect(cast(new StrategyV0_8S().decideTurn(smith, context))?.spellName).not.toBe("Craft");
    });
});

interface IPlacementFixture {
    readonly units: Unit[];
    readonly context: IPlacementContext;
    readonly inherited: Map<string, XY>;
}

const placementFixture = (publicOpponentCreatureIds: readonly number[]): IPlacementFixture => {
    const combat = createCombatTestContext();
    const units = [
        blacksmith(),
        createTestUnit({
            team: LEFT,
            name: "Artillery",
            attackType: RANGE,
            damageMax: 20,
            amountAlive: 10,
            rangeShots: 8,
        }),
        createTestUnit({
            team: LEFT,
            name: "Archer",
            attackType: RANGE,
            damageMax: 12,
            amountAlive: 10,
            rangeShots: 6,
        }),
        createTestUnit({ team: LEFT, name: "Bruiser", damageMax: 20, amountAlive: 20 }),
        createTestUnit({ team: LEFT, name: "Guard", damageMax: 10, amountAlive: 20 }),
        createTestUnit({ team: LEFT, name: "Filler", damageMax: 1, amountAlive: 1 }),
    ];
    for (const unit of units) combat.unitsHolder.addUnit(unit);
    const initialCells: XY[] = [
        { x: 0, y: 1 },
        { x: 3, y: 1 },
        { x: 6, y: 1 },
        { x: 9, y: 1 },
        { x: 12, y: 1 },
        { x: 14, y: 1 },
    ];
    const inherited = new Map(units.map((unit, index) => [unit.getId(), initialCells[index]]));
    return {
        units,
        inherited,
        context: {
            team: LEFT,
            grid: combat.grid,
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            placement: new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5),
            publicOpponentCreatureIds,
            setupPlacementPolicy: "public-roster",
        },
    };
};

const inOneTwoByTwo = (cells: readonly XY[]): boolean => {
    const xs = cells.map((cell) => cell.x);
    const ys = cells.map((cell) => cell.y);
    return Math.max(...xs) - Math.min(...xs) <= 1 && Math.max(...ys) - Math.min(...ys) <= 1;
};

const placementFootprint = (unit: Unit, placements: ReadonlyMap<string, XY>): XY[] => {
    const base = placements.get(unit.getId())!;
    return unit.isSmallSize()
        ? [base]
        : [base, { x: base.x - 1, y: base.y }, { x: base.x, y: base.y - 1 }, { x: base.x - 1, y: base.y - 1 }];
};

const sharedCraftAnchors = (
    units: readonly Unit[],
    context: IPlacementContext,
    placements: ReadonlyMap<string, XY>,
): XY[] => {
    const legal = context.placement.possibleCellHashes();
    return [...legal]
        .map((cellKey) => ({ x: cellKey >> 4, y: cellKey & 0xf }))
        .filter((anchor) => {
            const targetKeys = new Set([
                (anchor.x << 4) | anchor.y,
                ((anchor.x + 1) << 4) | anchor.y,
                (anchor.x << 4) | (anchor.y + 1),
                ((anchor.x + 1) << 4) | (anchor.y + 1),
            ]);
            return (
                [...targetKeys].every((cellKey) => legal.has(cellKey)) &&
                units.every((unit) =>
                    placementFootprint(unit, placements).some((cell) => targetKeys.has((cell.x << 4) | cell.y)),
                )
            );
        });
};

describe("v0.8 Blacksmith Craft placement", () => {
    it("clusters four distinct highest-value small allies without moving the rest", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.SQUIRE]);
        const selected = [...fixture.units]
            .sort(
                (left, right) =>
                    v08BlacksmithCraftRecipientValue(right) - v08BlacksmithCraftRecipientValue(left) ||
                    left.getId().localeCompare(right.getId()),
            )
            .slice(0, 4);
        const selectedIds = new Set(selected.map((unit) => unit.getId()));
        const result = v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited);

        expect(result).not.toBe(fixture.inherited);
        expect(inOneTwoByTwo(selected.map((unit) => result.get(unit.getId())!))).toBe(true);
        expect(new Set(selected.map((unit) => JSON.stringify(result.get(unit.getId())))).size).toBe(4);
        for (const unit of fixture.units.filter((candidate) => !selectedIds.has(candidate.getId()))) {
            expect(result.get(unit.getId())).toEqual(fixture.inherited.get(unit.getId()));
        }
        for (const cell of result.values()) {
            expect(fixture.context.placement.possibleCellHashes().has((cell.x << 4) | cell.y)).toBe(true);
        }
        expect(new Set([...result.values()].map((cell) => (cell.x << 4) | cell.y)).size).toBe(fixture.units.length);
    });

    it("packs a high-value large recipient by footprint and preserves its inherited ward edge", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.SQUIRE]);
        const largeProtector = createTestUnit({
            team: LEFT,
            name: "Abomination",
            size: PBTypes.UnitSizeVals.LARGE,
            damageMax: 50,
            amountAlive: 100,
            auraEffects: ["Flesh Shield"],
            auraRanges: [1],
            auraIsBuff: [true],
        });
        fixture.units.push(largeProtector);
        fixture.context.unitsHolder.addUnit(largeProtector);
        fixture.inherited.set(largeProtector.getId(), { x: 4, y: 3 });
        const ward = fixture.units.find((unit) => unit.getName() === "Artillery")!;

        const selected = [...fixture.units]
            .sort(
                (left, right) =>
                    v08BlacksmithCraftRecipientValue(right) - v08BlacksmithCraftRecipientValue(left) ||
                    left.getId().localeCompare(right.getId()),
            )
            .slice(0, 4);
        expect(selected.map((unit) => unit.getId())).toContain(largeProtector.getId());

        const result = v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited);
        expect(result).not.toBe(fixture.inherited);
        expect(sharedCraftAnchors(selected, fixture.context, result).length).toBeGreaterThan(0);

        const protectorFootprint = placementFootprint(largeProtector, result);
        const wardFootprint = placementFootprint(ward, result);
        expect(
            Math.min(
                ...protectorFootprint.flatMap((protectorCell) =>
                    wardFootprint.map((wardCell) =>
                        Math.max(Math.abs(protectorCell.x - wardCell.x), Math.abs(protectorCell.y - wardCell.y)),
                    ),
                ),
            ),
        ).toBeLessThanOrEqual(1);

        const occupied = new Set<number>();
        const legal = fixture.context.placement.possibleCellHashes();
        for (const unit of fixture.units) {
            for (const cell of placementFootprint(unit, result)) {
                const cellKey = (cell.x << 4) | cell.y;
                expect(legal.has(cellKey)).toBe(true);
                expect(occupied.has(cellKey)).toBe(false);
                occupied.add(cellKey);
            }
        }
    });

    it("breaks an equal-count placement tie for a recipient whose 40% double outcome is still useful", () => {
        const combat = createCombatTestContext();
        const smith = blacksmith();
        const highFirst = createTestUnit({
            team: LEFT,
            name: "High first",
            damageMax: 30,
            amountAlive: 20,
        });
        const highSecond = createTestUnit({
            team: LEFT,
            name: "High second",
            damageMax: 25,
            amountAlive: 20,
        });
        const plain = createTestUnit({
            team: LEFT,
            name: "Plain",
            damageMax: 20,
            amountAlive: 10,
        });
        const doubled = createTestUnit({
            team: LEFT,
            name: "Already doubled",
            damageMax: 20,
            amountAlive: 10,
            abilities: ["Double Punch"],
        });
        const units = [smith, highFirst, highSecond, plain, doubled];
        units.forEach((unit) => combat.unitsHolder.addUnit(unit));
        const initialCells: XY[] = [
            { x: 0, y: 1 },
            { x: 3, y: 1 },
            { x: 6, y: 1 },
            { x: 9, y: 1 },
            { x: 12, y: 1 },
        ];
        const inherited = new Map(units.map((unit, index) => [unit.getId(), initialCells[index]]));
        const context: IPlacementContext = {
            team: LEFT,
            grid: combat.grid,
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            placement: new RectanglePlacement(testGridSettings, PlacementPositionType.LEFT_BOTTOM, 5),
            publicOpponentCreatureIds: [PBTypes.CreatureVals.SQUIRE],
            setupPlacementPolicy: "public-roster",
        };

        expect(v08BlacksmithCraftRecipientValue(plain)).toBeGreaterThan(v08BlacksmithCraftRecipientValue(doubled));
        for (const ability of ["Crafted Double Punch", "Double Shot", "Crafted Double Shot"]) {
            const attackType = ability.includes("Shot") ? RANGE : MELEE;
            const alreadyDoubled = createTestUnit({
                team: LEFT,
                attackType,
                rangeShots: attackType === RANGE ? 1 : 0,
                damageMax: 20,
                amountAlive: 10,
                abilities: [ability],
            });
            const comparable = createTestUnit({
                team: LEFT,
                attackType,
                rangeShots: attackType === RANGE ? 1 : 0,
                damageMax: 20,
                amountAlive: 10,
            });
            expect(v08BlacksmithCraftRecipientValue(comparable)).toBeGreaterThan(
                v08BlacksmithCraftRecipientValue(alreadyDoubled),
            );
        }

        const result = v08BlacksmithCraftPlacement(units, context, inherited);
        expect(sharedCraftAnchors([smith, highFirst, highSecond, plain], context, result).length).toBeGreaterThan(0);
        expect(result.get(doubled.getId())).toEqual(inherited.get(doubled.getId()));
    });

    it("returns the exact inherited layout against every public ranged/magic AOE class", () => {
        const threats = [
            PBTypes.CreatureVals.GARGANTUAN,
            PBTypes.CreatureVals.TSAR_CANNON,
            PBTypes.CreatureVals.CYCLOPS,
            PBTypes.CreatureVals.ZENA,
            PBTypes.CreatureVals.BATTLE_MAGE,
            PBTypes.CreatureVals.MAGIC_DRAGON,
            PBTypes.CreatureVals.NIGHTMARE,
            PBTypes.CreatureVals.BLACK_DRAGON,
            PBTypes.CreatureVals.THUNDERBIRD,
        ];
        expect(threats.every((creatureId) => v08PublicRosterPunishesCraftCluster([creatureId]))).toBe(true);
        for (const creatureId of threats) {
            const fixture = placementFixture([creatureId]);
            expect(v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited)).toBe(
                fixture.inherited,
            );
        }
    });

    it("uses the public roster rather than hidden opponent runtime state", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.SQUIRE]);
        const hiddenSplash = createTestUnit({
            team: RIGHT,
            name: "Gargantuan",
            attackType: RANGE,
            abilities: ["Area Throw"],
        });
        fixture.context.unitsHolder.addUnit(hiddenSplash);

        expect(v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited)).not.toBe(
            fixture.inherited,
        );
    });

    it("fails closed when only a partial reveal is available instead of treating it as the full roster", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.SQUIRE]);
        const partialContext: IPlacementContext = {
            ...fixture.context,
            publicOpponentCreatureIds: undefined,
            revealedOpponentCreatures: [PBTypes.CreatureVals.SQUIRE],
            setupPlacementPolicy: "legitimate-reveal",
        };

        expect(v08BlacksmithCraftPlacement(fixture.units, partialContext, fixture.inherited)).toBe(fixture.inherited);
    });

    it("composes after protector placement without breaking an inherited ward screen", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.SQUIRE]);
        const protector = createTestUnit({
            team: LEFT,
            name: "Abomination",
            size: PBTypes.UnitSizeVals.LARGE,
        });
        fixture.units.push(protector);
        fixture.context.unitsHolder.addUnit(protector);
        const ward = fixture.units.find((unit) => unit.getName() === "Artillery")!;
        fixture.inherited.set(ward.getId(), { x: 4, y: 3 });
        fixture.inherited.set(protector.getId(), { x: 3, y: 4 });

        const result = v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited);
        const wardCell = result.get(ward.getId())!;
        const protectorCell = result.get(protector.getId())!;
        const protectorFootprint = [
            protectorCell,
            { x: protectorCell.x - 1, y: protectorCell.y },
            { x: protectorCell.x, y: protectorCell.y - 1 },
            { x: protectorCell.x - 1, y: protectorCell.y - 1 },
        ];
        expect(
            Math.min(
                ...protectorFootprint.map((cell) =>
                    Math.max(Math.abs(cell.x - wardCell.x), Math.abs(cell.y - wardCell.y)),
                ),
            ),
        ).toBeLessThanOrEqual(1);

        const occupied = new Set<number>();
        for (const unit of fixture.units) {
            const base = result.get(unit.getId())!;
            const footprint = unit.isSmallSize()
                ? [base]
                : [base, { x: base.x - 1, y: base.y }, { x: base.x, y: base.y - 1 }, { x: base.x - 1, y: base.y - 1 }];
            for (const cell of footprint) {
                const cellKey = (cell.x << 4) | cell.y;
                expect(occupied.has(cellKey)).toBe(false);
                occupied.add(cellKey);
            }
        }
    });

    it("preserves both range-2 Angel ward edges while clustering for Craft", () => {
        const fixture = placementFixture([PBTypes.CreatureVals.CENTAUR]);
        const angel = createTestUnit({
            team: LEFT,
            name: "Angel",
            size: PBTypes.UnitSizeVals.LARGE,
        });
        fixture.units.push(angel);
        fixture.context.unitsHolder.addUnit(angel);
        const primary = fixture.units.find((unit) => unit.getName() === "Artillery")!;
        const secondary = fixture.units.find((unit) => unit.getName() === "Archer")!;
        fixture.inherited.set(angel.getId(), { x: 3, y: 4 });
        fixture.inherited.set(primary.getId(), { x: 5, y: 4 });
        fixture.inherited.set(secondary.getId(), { x: 5, y: 2 });

        const result = v08BlacksmithCraftPlacement(fixture.units, fixture.context, fixture.inherited);
        const angelBase = result.get(angel.getId())!;
        const angelFootprint = [
            angelBase,
            { x: angelBase.x - 1, y: angelBase.y },
            { x: angelBase.x, y: angelBase.y - 1 },
            { x: angelBase.x - 1, y: angelBase.y - 1 },
        ];
        for (const ward of [primary, secondary]) {
            const wardCell = result.get(ward.getId())!;
            expect(
                Math.min(
                    ...angelFootprint.map((cell) =>
                        Math.max(Math.abs(cell.x - wardCell.x), Math.abs(cell.y - wardCell.y)),
                    ),
                ),
            ).toBeLessThanOrEqual(2);
        }
    });
});

/**
 * The exhaustive Craft placement search as it stood before 2026-12-12 (every selection, every anchor, every
 * assignment, each footprint re-expanded per base), kept as the oracle for the pruned search.
 */
const exhaustiveCraftPlacement = (
    units: Unit[],
    context: IPlacementContext,
    inherited: Map<string, XY>,
): Map<string, XY> => {
    const key = (cell: XY): number => (cell.x << 4) | cell.y;
    const onBoard = (cell: XY): boolean => cell.x >= 0 && cell.y >= 0 && cell.x < 16 && cell.y < 16;
    const craftCells = (anchor: XY): XY[] => [
        { x: anchor.x, y: anchor.y },
        { x: anchor.x + 1, y: anchor.y },
        { x: anchor.x, y: anchor.y + 1 },
        { x: anchor.x + 1, y: anchor.y + 1 },
    ];
    const footprintDistance = (left: readonly XY[], right: readonly XY[]): number => {
        let closest = Infinity;
        for (const l of left)
            for (const r of right) closest = Math.min(closest, Math.max(Math.abs(l.x - r.x), Math.abs(l.y - r.y)));
        return closest;
    };
    const range = (protector: Unit): number => {
        const kind = v08BacklineProtectorKind(protector);
        if (kind === "angel") return V08_ANGEL_SCREEN_RANGE;
        const auraName = kind === "abomination" ? "Flesh Shield" : kind === "arachna_queen" ? "Web" : undefined;
        return Math.max(0, Math.floor((auraName ? protector.getAuraEffect(auraName)?.getRange() : undefined) ?? 1));
    };
    const edges: { protector: Unit; beneficiary: Unit; range: number }[] = [];
    for (const protector of units.filter((unit) => v08BacklineProtectorKind(unit) !== undefined)) {
        const protectorBase = inherited.get(protector.getId());
        if (!protectorBase) continue;
        for (const beneficiary of units.filter(isV08BacklineProtectionBeneficiary)) {
            if (beneficiary.getId() === protector.getId()) continue;
            const beneficiaryBase = inherited.get(beneficiary.getId());
            if (
                beneficiaryBase &&
                footprintDistance(
                    footprintCellsForAnchor(protector, protectorBase),
                    footprintCellsForAnchor(beneficiary, beneficiaryBase),
                ) <= range(protector)
            ) {
                edges.push({ protector, beneficiary, range: range(protector) });
            }
        }
    }
    const combinations = <T>(values: readonly T[], count: number): T[][] => {
        const out: T[][] = [];
        const visit = (start: number, selected: T[]): void => {
            if (selected.length === count) return void out.push([...selected]);
            for (let index = start; index <= values.length - (count - selected.length); index += 1) {
                selected.push(values[index]);
                visit(index + 1, selected);
                selected.pop();
            }
        };
        visit(0, []);
        return out;
    };
    const legal = context.placement.possibleCellHashes();
    const bestAssignment = (selected: readonly Unit[], anchor: XY, fixedCells: ReadonlySet<number>) => {
        const targetKeys = new Set(craftCells(anchor).filter(onBoard).map(key));
        const legalBases = [...legal]
            .map((cellKey) => ({ x: cellKey >> 4, y: cellKey & 0xf }))
            .sort((left, right) => left.y - right.y || left.x - right.x);
        const availableBases = selected.map((unit) =>
            legalBases.filter((base) => {
                const footprint = footprintCellsForAnchor(unit, base);
                return (
                    footprint.every((cell) => legal.has(key(cell)) && !fixedCells.has(key(cell))) &&
                    footprint.some((cell) => targetKeys.has(key(cell)))
                );
            }),
        );
        if (availableBases.some((bases) => !bases.length)) return undefined;
        let best: { cells: XY[]; displacement: number; signature: string } | undefined;
        const used = new Set<number>();
        const assigned: XY[] = [];
        const visit = (index: number, displacement: number): void => {
            if (index === selected.length) {
                const byUnit = new Map(selected.map((unit, unitIndex) => [unit.getId(), assigned[unitIndex]]));
                const preserved = edges.every(({ protector, beneficiary, range: edgeRange }) => {
                    const p = byUnit.get(protector.getId()) ?? inherited.get(protector.getId())!;
                    const b = byUnit.get(beneficiary.getId()) ?? inherited.get(beneficiary.getId())!;
                    return (
                        footprintDistance(
                            footprintCellsForAnchor(protector, p),
                            footprintCellsForAnchor(beneficiary, b),
                        ) <= edgeRange
                    );
                });
                if (!preserved) return;
                const signature = assigned.map((cell) => `${cell.x},${cell.y}`).join("|");
                if (
                    !best ||
                    displacement < best.displacement ||
                    (displacement === best.displacement && signature < best.signature)
                ) {
                    best = { cells: assigned.map((cell) => ({ ...cell })), displacement, signature };
                }
                return;
            }
            const unit = selected[index];
            const original = inherited.get(unit.getId())!;
            for (const base of availableBases[index]) {
                const footprintKeys = footprintCellsForAnchor(unit, base).map(key);
                if (footprintKeys.some((cellKey) => used.has(cellKey))) continue;
                footprintKeys.forEach((cellKey) => used.add(cellKey));
                assigned.push(base);
                visit(index + 1, displacement + Math.abs(original.x - base.x) + Math.abs(original.y - base.y));
                assigned.pop();
                footprintKeys.forEach((cellKey) => used.delete(cellKey));
            }
        };
        visit(0, 0);
        return best;
    };
    const anchors = [...legal]
        .map((cellKey) => ({ x: cellKey >> 4, y: cellKey & 0xf }))
        .filter((anchor) => craftCells(anchor).every((cell) => onBoard(cell) && legal.has(key(cell))))
        .sort((left, right) => left.y - right.y || left.x - right.x);
    const recipients = units
        .filter((unit) => !unit.isDead())
        .sort(
            (left, right) =>
                v08BlacksmithCraftRecipientValue(right) - v08BlacksmithCraftRecipientValue(left) ||
                left.getId().localeCompare(right.getId()),
        );
    if (recipients.length < 2 || !anchors.length) return inherited;
    type Candidate = {
        selected: Unit[];
        cells: XY[];
        value: number;
        displacement: number;
        anchor: XY;
        signature: string;
    };
    const better = (c: Candidate, i: Candidate | undefined): boolean =>
        !i ||
        c.value > i.value ||
        (c.value === i.value &&
            (c.displacement < i.displacement ||
                (c.displacement === i.displacement &&
                    (c.anchor.y < i.anchor.y ||
                        (c.anchor.y === i.anchor.y &&
                            (c.anchor.x < i.anchor.x || (c.anchor.x === i.anchor.x && c.signature < i.signature)))))));
    for (let count = Math.min(4, recipients.length); count >= 2; count -= 1) {
        let best: Candidate | undefined;
        for (const selected of combinations(recipients, count)) {
            const selectedIds = new Set(selected.map((unit) => unit.getId()));
            const fixedCells = new Set<number>();
            for (const unit of units) {
                if (selectedIds.has(unit.getId())) continue;
                for (const cell of footprintCellsForAnchor(unit, inherited.get(unit.getId())!))
                    fixedCells.add(key(cell));
            }
            const value = selected.reduce(
                (total, unit) => Math.min(Number.MAX_SAFE_INTEGER, total + v08BlacksmithCraftRecipientValue(unit)),
                0,
            );
            for (const anchor of anchors) {
                if (craftCells(anchor).some((cell) => fixedCells.has(key(cell)))) continue;
                const assignment = bestAssignment(selected, anchor, fixedCells);
                if (!assignment) continue;
                const candidate = {
                    selected,
                    cells: assignment.cells,
                    value,
                    displacement: assignment.displacement,
                    anchor,
                    signature: `${selected.map((unit) => unit.getId()).join("|")}@${assignment.signature}`,
                };
                if (better(candidate, best)) best = candidate;
            }
        }
        if (best) {
            const composed = new Map([...inherited].map(([unitId, cell]) => [unitId, { x: cell.x, y: cell.y }]));
            best.selected.forEach((unit, index) => composed.set(unit.getId(), { ...best!.cells[index] }));
            return composed;
        }
    }
    return inherited;
};

const seededRandom = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

describe("v0.8 Blacksmith Craft placement search", () => {
    it("chooses the exhaustive search's layout on random boards", () => {
        let moved = 0;
        let protectedBoards = 0;
        for (let seed = 1; seed <= 160; seed += 1) {
            const random = seededRandom(seed);
            const combat = createCombatTestContext();
            const placement = new RectanglePlacement(
                testGridSettings,
                PlacementPositionType.LEFT_BOTTOM,
                3 + (seed % 3),
            );
            const legal = placement.possibleCellHashes();
            const units: Unit[] = [blacksmith()];
            const extra = 2 + Math.floor(random() * 5);
            for (let index = 0; index < extra; index += 1) {
                const roll = random();
                const large = roll < 0.3;
                const ranged = !large && random() < 0.4;
                const protector = large && random() < 0.5 ? (random() < 0.5 ? "Abomination" : "Angel") : undefined;
                units.push(
                    createTestUnit({
                        team: LEFT,
                        name: protector ?? `Ally ${index}`,
                        size: large ? PBTypes.UnitSizeVals.LARGE : PBTypes.UnitSizeVals.SMALL,
                        attackType: ranged ? RANGE : MELEE,
                        rangeShots: ranged ? 1 + Math.floor(random() * 8) : 0,
                        damageMax: 1 + Math.floor(random() * 4) * 5,
                        amountAlive: 1 + Math.floor(random() * 3) * 10,
                        ...(protector === "Abomination"
                            ? {
                                  auraEffects: ["Flesh Shield"],
                                  auraRanges: [1 + Math.floor(random() * 2)],
                                  auraIsBuff: [true],
                              }
                            : {}),
                    }),
                );
            }
            const occupied = new Set<number>();
            const inherited = new Map<string, XY>();
            const cells = [...legal].map((cellKey) => ({ x: cellKey >> 4, y: cellKey & 0xf }));
            const placed: Unit[] = [];
            for (const unit of units) {
                for (let attempt = 0; attempt < 40; attempt += 1) {
                    const base = cells[Math.floor(random() * cells.length)];
                    const footprint = footprintCellsForAnchor(unit, base).map((cell) => (cell.x << 4) | cell.y);
                    if (!footprint.every((cellKey) => legal.has(cellKey) && !occupied.has(cellKey))) continue;
                    footprint.forEach((cellKey) => occupied.add(cellKey));
                    inherited.set(unit.getId(), base);
                    placed.push(unit);
                    combat.unitsHolder.addUnit(unit);
                    break;
                }
            }
            const context: IPlacementContext = {
                team: LEFT,
                grid: combat.grid,
                unitsHolder: combat.unitsHolder,
                pathHelper: new PathHelper(testGridSettings),
                placement,
                publicOpponentCreatureIds: [PBTypes.CreatureVals.SQUIRE],
                setupPlacementPolicy: "public-roster",
            };
            const expected = exhaustiveCraftPlacement(placed, context, inherited);
            const actual = v08BlacksmithCraftPlacement(placed, context, inherited);
            expect(actual === inherited).toBe(expected === inherited);
            expect([...actual].sort()).toEqual([...expected].sort());
            if (expected !== inherited) moved += 1;
            if (placed.some((unit) => v08BacklineProtectorKind(unit) !== undefined)) protectedBoards += 1;
        }
        expect(moved).toBeGreaterThan(80);
        expect(protectedBoards).toBeGreaterThan(30);
    });
});
