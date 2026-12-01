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

import { describe, expect, it } from "bun:test";

import { ArtifactTier, Tier1Artifact, Tier2Artifact } from "../../src/artifacts/artifact_properties";
import { LUCK_MAX_VALUE_TOTAL } from "../../src/constants";
import { getSpellConfig } from "../../src/configuration/config_provider";
import { GameActionEngine } from "../../src/engine/action_engine";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { MoveHandler } from "../../src/handlers/move_handler";
import { SceneLogMock } from "../../src/scene/scene_log_mock";
import { Spell } from "../../src/spells/spell";
import type { Unit } from "../../src/units/unit";
import { createCombatTestContext, createTestUnit, placeUnit } from "../helpers/combat";

const spell = (faction: string, name: string): Spell =>
    new Spell({ spellProperties: getSpellConfig(faction, name), amount: 1 });

const misfortune = (): Spell => spell("Chaos", "Misfortune");
const cloverOfFortune = (): Spell => spell("System", "Clover of Fortune");

/** One refresh of the live stat derivation, the way UnitsHolder runs it every turn. */
const refresh = (unit: Unit, lap = 1): void => unit.adjustBaseStats(true, lap, 0, 0, 0, 0, 0);

/**
 * Misfortune pins luck for as long as the debuff lasts. Luck Blessing and Clover of Fortune settle it
 * at zero. The lap roll and Luck Shield respect the pinned value.
 */
describe("Misfortune pins luck", () => {
    it("drops a plain unit to the floor, whatever luck it started with", () => {
        const unit = createTestUnit({ name: "Squire", luck: 5 });
        unit.applyDebuff(misfortune());
        refresh(unit);

        expect(unit.getLuck()).toBe(-LUCK_MAX_VALUE_TOTAL);
    });

    it.each([
        ["Clover of Fortune", Tier1Artifact.NO_ARTIFACT, Tier2Artifact.CLOVER_OF_FORTUNE, -5, 5, 0],
        ["Cursed Ward", Tier1Artifact.CURSED_WARD, Tier2Artifact.NO_ARTIFACT, 7, 10, -10],
        ["both artifacts", Tier1Artifact.CURSED_WARD, Tier2Artifact.CLOVER_OF_FORTUNE, -5, 8, 0],
    ] as const)("sets the target's luck with %s", (_name, tier1, tier2, baseLuck, initialLuck, cursedLuck) => {
        const { grid, unitsHolder, attackHandler } = createCombatTestContext();
        const fightProperties = FightStateManager.getInstance().getFightProperties();
        const { LEFT, RIGHT } = PBTypes.TeamVals;
        const target = createTestUnit({ name: "Squire", team: LEFT, exp: 1, luck: baseLuck });
        const caster = createTestUnit({ name: "Wandering Mage", team: RIGHT, exp: 1, spells: ["Chaos:Misfortune"] });
        placeUnit(grid, unitsHolder, target, { x: 5, y: 3 });
        placeUnit(grid, unitsHolder, caster, { x: 12, y: 8 });
        fightProperties.setArtifactPerTeam(LEFT, ArtifactTier.TIER_1, tier1);
        fightProperties.setArtifactPerTeam(LEFT, ArtifactTier.TIER_2, tier2);
        unitsHolder.applyArtifacts(fightProperties);
        unitsHolder.refreshStackPowerForAllUnits();
        expect(target.getLuck()).toBe(initialLuck);

        fightProperties.startFight();
        const engine = new GameActionEngine({
            grid,
            fightProperties,
            unitsHolder,
            attackHandler,
            moveHandler: new MoveHandler(grid.getSettings(), grid, unitsHolder),
            sceneLog: new SceneLogMock(),
            getCurrentActiveUnitId: () => caster.getId(),
        });
        expect(
            engine.apply({
                type: "cast_spell",
                casterId: caster.getId(),
                targetId: target.getId(),
                spellName: "Misfortune",
            }).completed,
        ).toBe(true);
        expect(target.hasDebuffActive("Misfortune")).toBe(true);
        expect(target.getLuck()).toBe(cursedLuck);
        expect(target.applyLuckShield()).toBe(false);
        expect(target.getLuck()).toBe(cursedLuck);
    });

    it("is not lifted by the Luck Shield a defending unit raises", () => {
        const unit = createTestUnit({ name: "Squire", luck: 5 });
        unit.applyDebuff(misfortune());
        refresh(unit);
        unit.applyLuckShield();

        expect(unit.getLuck()).toBe(-LUCK_MAX_VALUE_TOTAL);

        const buffed = createTestUnit({ name: "Squire", luck: 5 });
        buffed.applyBuff(cloverOfFortune(), 10);
        buffed.applyDebuff(misfortune());
        refresh(buffed);
        buffed.applyLuckShield();

        expect(buffed.getLuck()).toBe(0);
    });

    it("is not lifted by the per-turn luck roll", () => {
        const unit = createTestUnit({ name: "Squire", luck: 5 });
        unit.applyDebuff(misfortune());
        refresh(unit);
        for (let roll = 0; roll < 20; roll += 1) {
            unit.randomizeLuckPerTurn();
            expect(unit.getLuck()).toBe(-LUCK_MAX_VALUE_TOTAL);
        }
    });

    it("gives the luck back once the debuff is gone", () => {
        const unit = createTestUnit({ name: "Squire", luck: 5 });
        unit.applyDebuff(misfortune());
        refresh(unit);
        expect(unit.getLuck()).toBe(-LUCK_MAX_VALUE_TOTAL);

        unit.deleteDebuff("Misfortune");
        refresh(unit, 2);

        expect(unit.getLuck()).toBeGreaterThan(-LUCK_MAX_VALUE_TOTAL);
    });
});
