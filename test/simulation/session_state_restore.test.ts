import { afterEach, describe, expect, test } from "bun:test";

import { EMBER_COVENANT_BLESSING } from "../../src/abilities/ember_covenant";
import { AbilityFactory } from "../../src/abilities/ability_factory";
import { EffectFactory } from "../../src/effects/effect_factory";
import { GameActionEngine } from "../../src/engine/action_engine";
import { FightProperties } from "../../src/fights/fight_properties";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import type { TeamType } from "../../src/generated/protobuf/v1/types_gen";
import { Grid } from "../../src/grid/grid";
import { MoveHandler } from "../../src/handlers/move_handler";
import { SceneLogMock } from "../../src/scene/scene_log_mock";
import { snapshotBattle } from "../../src/simulation/battle_snapshot";
import {
    captureBattleBags,
    restoreBattleBags,
    type IRestartBattleBags,
    type IRestoredBattle,
} from "../../src/simulation/session_state/battle_restore";
import { buildUnitProperties } from "../../src/simulation/session_state/creature_lookup";
import { DamageStatisticHolder } from "../../src/simulation/session_state/damage_statistic_holder";
import { deserializeState, serializeState } from "../../src/simulation/session_state/state_codec";
import { Unit } from "../../src/units/unit";
import { UnitsHolder } from "../../src/units/units_holder";
import { placeUnit, testGridSettings } from "../helpers/combat";

const { LEFT, RIGHT } = PBTypes.TeamVals;
const { HYDRA, TROGLODYTE, PEASANT } = PBTypes.CreatureVals;

const newBattle = (): IRestoredBattle => {
    const fightProperties = new FightProperties();
    fightProperties.setSideOrientedPlacement(true);
    const effectFactory = new EffectFactory();
    const grid = new Grid(testGridSettings, PBTypes.GridVals.NORMAL);
    return {
        gridSettings: testGridSettings,
        grid,
        unitsHolder: new UnitsHolder(grid),
        fightProperties,
        damageStatisticHolder: new DamageStatisticHolder(),
        abilityFactory: new AbilityFactory(effectFactory),
        effectFactory,
    };
};

/** A started fight: Hydra (Ember Covenant) and Troglodytes on the left, Peasants on the right. */
const startedFight = () => {
    const battle = newBattle();
    FightStateManager.getInstance().setFightProperties(battle.fightProperties);
    const creatureIds = new Map<string, number>();
    const add = (creatureId: number, team: TeamType, cell: { x: number; y: number }): Unit => {
        const unit = Unit.createUnit(
            buildUnitProperties(creatureId, team, 5)!,
            battle.gridSettings,
            team,
            PBTypes.UnitVals.CREATURE,
            battle.abilityFactory,
            battle.effectFactory,
            false,
        );
        placeUnit(battle.grid, battle.unitsHolder, unit, cell);
        creatureIds.set(unit.getId(), creatureId);
        return unit;
    };
    add(HYDRA, LEFT, { x: 3, y: 4 });
    const troglodytes = add(TROGLODYTE, LEFT, { x: 3, y: 8 });
    add(PEASANT, RIGHT, { x: 12, y: 6 });
    const engine = new GameActionEngine({
        ...battle,
        attackHandler: undefined as never,
        moveHandler: new MoveHandler(battle.gridSettings, battle.grid, battle.unitsHolder),
        sceneLog: new SceneLogMock(),
    });
    expect(engine.apply({ type: "start_fight" }).completed).toBe(true);
    const capture = (): IRestartBattleBags =>
        // Through the wire format, as a restart save or a brain request carries it.
        deserializeState(serializeState(captureBattleBags(battle, (id) => creatureIds.get(id)))) as IRestartBattleBags;
    return { battle, troglodytes, capture };
};

const restoreInto = (battle: IRestoredBattle, bags: IRestartBattleBags): IRestoredBattle => {
    FightStateManager.getInstance().setFightProperties(battle.fightProperties);
    // The aura cache comes back as the fight left it: the restore recomputes nothing.
    expect(restoreBattleBags(battle, bags)).toBe(true);
    return battle;
};

const fingerprint = (battle: IRestoredBattle): string => {
    const snapshot = snapshotBattle(battle.unitsHolder, battle.grid, battle.fightProperties);
    return serializeState({
        units: snapshot.units,
        unitOrder: snapshot.unitOrder,
        grid: snapshot.grid,
        fight: snapshot.fight,
        holder: snapshot.holder,
    });
};

describe("restoring a battle from its restart state", () => {
    afterEach(() => FightStateManager.getInstance().reset());

    test("a battle that held an earlier turn restores exactly as a fresh one", () => {
        const { battle, troglodytes, capture } = startedFight();
        const sealed = capture();
        expect(troglodytes.hasBuffActive(EMBER_COVENANT_BLESSING)).toBe(true);

        battle.unitsHolder.breakEmberCovenant(LEFT, troglodytes, new SceneLogMock());
        battle.unitsHolder.haveDistancesToClosestEnemiesDecreased();
        const broken = capture();

        const reused = restoreInto(restoreInto(newBattle(), sealed), broken);
        const fresh = restoreInto(newBattle(), broken);
        // Adding a stack re-applies the covenant to a team the holder still lists: the reused battle must not revive
        // the covenant the later turn broke.
        for (const unit of reused.unitsHolder.getAllAllies(LEFT)) {
            expect(unit.hasBuffActive(EMBER_COVENANT_BLESSING)).toBe(false);
        }
        expect(reused.unitsHolder.hasEmberCovenant(LEFT)).toBe(false);
        expect(fingerprint(reused)).toBe(fingerprint(fresh));
        expect(fingerprint(fresh)).toBe(fingerprint(battle));
    });

    test("an older save without the aura cache asks the caller to recompute the auras", () => {
        const { capture } = startedFight();
        const older: IRestartBattleBags = { ...capture(), holder: undefined };
        const battle = newBattle();
        FightStateManager.getInstance().setFightProperties(battle.fightProperties);
        expect(restoreBattleBags(battle, older)).toBe(false);
        expect(battle.unitsHolder.refreshAuraEffectsIfNeeded()).toBe(true);
    });

    test("the covenant and each stack's closest-enemy distance survive a restore", () => {
        const { battle, troglodytes, capture } = startedFight();
        battle.unitsHolder.haveDistancesToClosestEnemiesDecreased();
        const restored = restoreInto(newBattle(), capture());
        expect(restored.unitsHolder.hasEmberCovenant(LEFT)).toBe(true);
        expect(
            restored.unitsHolder.getAllUnits().get(troglodytes.getId())!.hasBuffActive(EMBER_COVENANT_BLESSING),
        ).toBe(true);
        // Nothing moved since the last check, so the restored history reports no narrowing.
        expect(restored.unitsHolder.haveDistancesToClosestEnemiesDecreased()).toBe(false);
        expect(fingerprint(restored)).toBe(fingerprint(battle));
    });
});
