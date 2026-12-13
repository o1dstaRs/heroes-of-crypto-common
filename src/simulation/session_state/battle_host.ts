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

import * as HoCConfig from "../../configuration/config_provider";
import type { GameAction } from "../../engine/actions";
import { GameActionEngine } from "../../engine/action_engine";
import type { IGameRuntime } from "../../engine/runtime";
import { TurnEngine } from "../../engine/turn_engine";
import { ToFactionName } from "../../factions/faction_type";
import { FightStateManager } from "../../fights/fight_state_manager";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { FactionType, TeamType } from "../../generated/protobuf/v1/types_gen";
import { getCellsAroundFootprint } from "../../grid/grid_math";
import type { IWeightedRoute } from "../../grid/path_definitions";
import type { PathHelper } from "../../grid/path_helper";
import type { AttackHandler } from "../../handlers/attack_handler";
import type { MoveHandler } from "../../handlers/move_handler";
import type { ISceneLog } from "../../scene/scene_log_interface";
import type { Spell } from "../../spells/spell";
import { CASTLING_RANGE_BONUS_CELLS, firstSummonableAnchor, hasSwappableFootprint } from "../../spells/spell_helper";
import { Unit } from "../../units/unit";
import type { XY } from "../../utils/math";

import type { IRestoredBattle } from "./battle_restore";
import { buildUnitProperties } from "./creature_lookup";

/*
 * What a live game supplies the common engine about its battle (moved from the server's PlaySession, so a browser
 * replaying a server battle validates and resolves actions the same way): reachable routes, Castling targets, summons,
 * splits and the two engines. Every function reads the battle it is handed; the game owns that state.
 */

/** Per-stack bookkeeping a live game keeps beside the engine: the creature a stack was built from. */
export interface IUnitMetadata {
    creatureId: number;
}

/** A live game's battle with the handlers the engines use and its per-stack creature ids. */
export interface IBattleHost extends IRestoredBattle {
    readonly pathHelper: PathHelper;
    readonly attackHandler: AttackHandler;
    readonly moveHandler: MoveHandler;
    readonly sceneLog: ISceneLog;
    readonly unitMetadata: Map<string, IUnitMetadata>;
    /** The stack whose turn it is, or "" between turns. */
    getActiveUnitId(): string;
    /**
     * The game's own stat and aggro refreshes, when it observes them (the server's offline audits wrap its methods);
     * otherwise the reachable-route computation calls refreshAuthoritativeStats and refreshAggrBoards here.
     */
    refreshStats?(): void;
    refreshAggr?(): void;
}

/** What only the game decides when an engine applies an action: placement rules and its runtime. */
export interface IBattleHostEngineHooks {
    readonly runtime: IGameRuntime;
    readonly canPlaceBarrel?: (team: TeamType, cell: XY) => boolean;
    readonly canPlaceUnit?: (unit: Unit, cells: XY[], action: Extract<GameAction, { type: "place_unit" }>) => boolean;
}

/** A scene log that only remembers its last line: a live game shows its log through events, not a scene. */
export class MemorySceneLog implements ISceneLog {
    private value = "";
    private updated = false;
    public getLog(): string {
        return this.value;
    }
    public updateLog(newLog = ""): void {
        this.value = newLog;
        this.updated = true;
    }
    public hasBeenUpdated(): boolean {
        return this.updated;
    }
    public snapshot(): { value: string; updated: boolean } {
        return { value: this.value, updated: this.updated };
    }
    public restore(snapshot: { value: string; updated: boolean }): void {
        this.value = snapshot.value;
        this.updated = snapshot.updated;
    }
}

/** The creature id a summoned stack's name stands for (0 when unknown). */
export const creatureIdForSummonedUnitName = (unitName: string): number => {
    const creatureId = (PBTypes.CreatureVals as unknown as Record<string, number>)[
        unitName.toUpperCase().replace(/ /g, "_")
    ];
    if (typeof creatureId === "number" && creatureId > 0) {
        return creatureId;
    }
    if (unitName === "Arachna Queen") {
        return PBTypes.CreatureVals.ARACHNA_QUEEN;
    }
    return unitName === "Arachna Spider" ? PBTypes.CreatureVals.ARACHNA_SPIDER : 0;
};

const activeUnit = (battle: IBattleHost): Unit | undefined => {
    const unitId = battle.getActiveUnitId();
    return unitId ? battle.unitsHolder.getAllUnits().get(unitId) : undefined;
};

/**
 * Rebuild both teams' aggro boards from the current grid occupancy. The grid maintains aggro incrementally, which drifts
 * over a fight (a collision-vacate removes with the new occupant's team and range; a death, summon, stack merge or
 * attack-range change can miss its matching -1), leaving phantom threat that wrongly refuses a legitimate move-attack.
 */
export const refreshAggrBoards = (battle: IBattleHost): void => {
    const ranges = new Map<string, number>();
    for (const unit of battle.unitsHolder.getAllUnits().values()) {
        if (!unit.isDead()) {
            ranges.set(unit.getId(), unit.getAttackRange());
        }
    }
    battle.grid.rebuildAggrBoards(ranges);
};

/**
 * Recompute every unit's stats (synergies, auras, artifacts, augments, morale) so getSteps() and getAttackRange() are
 * current before a reachable-set computation.
 */
export const refreshAuthoritativeStats = (battle: IBattleHost): void => {
    FightStateManager.getInstance().setFightProperties(battle.fightProperties);
    battle.unitsHolder.refreshStackPowerForAllUnits();
};

export const canLandRangeAttack = (battle: IBattleHost, unit: Unit): boolean =>
    battle.attackHandler.canLandRangeAttack(unit, battle.grid.getEnemyAggrMatrixByUnitId(unit.getId()));

/**
 * The routes the active stack can legally take this turn. The engine matches a move or attack path against them and
 * rejects anything else. A defined map (empty for an immobilized stack) is returned for every live active stack.
 */
export const activeKnownPaths = (battle: IBattleHost): Map<number, IWeightedRoute[]> | undefined => {
    const unit = activeUnit(battle);
    if (!unit) {
        return undefined;
    }
    if (!unit.canMove()) {
        return new Map<number, IWeightedRoute[]>();
    }
    if (battle.refreshStats) battle.refreshStats();
    else refreshAuthoritativeStats(battle);
    if (battle.refreshAggr) battle.refreshAggr();
    else refreshAggrBoards(battle);
    const enemyTeam = unit.getTeam() === PBTypes.TeamVals.LEFT ? PBTypes.TeamVals.RIGHT : PBTypes.TeamVals.LEFT;
    return battle.pathHelper.getMovePath(
        unit.getBaseCell(),
        battle.grid.getMatrix(),
        unit.getSteps(),
        battle.grid.getAggrMatrixByTeam(enemyTeam),
        unit.canFly(),
        unit.isSmallSize(),
        unit.canTraverseLava(),
        unit.hasAbilityActive("In Its Own World"),
        unit.getFootprintWidth(),
        unit.getFootprintHeight(),
    ).knownPaths;
};

/**
 * Castling (ENEMY_WITHIN_MOVEMENT_RANGE) is validated against the anchor cells of the same-footprint enemies the active
 * caster could reach. The swap exchanges anchors, so a target qualifies only when its footprint matches the caster's
 * and the reachable cell is its own anchor.
 */
export const castlingTargetsForActive = (battle: IBattleHost): XY[] | undefined => {
    const caster = activeUnit(battle);
    if (!caster || !caster.canMove()) {
        return undefined;
    }
    const moveCells = battle.pathHelper.getMovePath(
        caster.getBaseCell(),
        battle.grid.getMatrixNoUnits(),
        caster.getSteps() + CASTLING_RANGE_BONUS_CELLS,
        undefined,
        caster.canFly(),
        caster.isSmallSize(),
        caster.canTraverseLava(),
        caster.hasAbilityActive("In Its Own World"),
        caster.getFootprintWidth(),
        caster.getFootprintHeight(),
    ).cells;
    const enemies: XY[] = [];
    for (const cell of moveCells) {
        const enemyId = battle.grid.getOccupantUnitId(cell);
        if (!enemyId) {
            continue;
        }
        const enemy = battle.unitsHolder.getAllUnits().get(enemyId);
        if (!enemy || enemy.isDead() || enemy.getTeam() === caster.getTeam()) {
            continue;
        }
        const anchor = enemy.getBaseCell();
        if (anchor.x !== cell.x || anchor.y !== cell.y || !hasSwappableFootprint(caster, enemy)) {
            continue;
        }
        enemies.push(anchor);
    }
    return enemies.length ? enemies : undefined;
};

/**
 * The summon cell when a cast carries none (or an invalid one): the first anchor around the caster's whole footprint
 * where the summoned creature fits, exactly like the AI's deterministic choice.
 */
export const summonTargetCell = (battle: IBattleHost, caster: Unit, spell: Spell): XY | undefined => {
    const footprint = HoCConfig.getCreatureFootprint(
        ToFactionName[spell.getSummonUnitRace()],
        spell.getSummonUnitName(),
    );
    return firstSummonableAnchor(
        spell,
        battle.grid.getMatrix(),
        getCellsAroundFootprint(battle.gridSettings, caster.getCells()),
        footprint.width,
        footprint.height,
    );
};

/**
 * A summoned stack, not yet added to the holder (the summon spell adds it after reserving its cells). Its creature id
 * is recorded from its name: a snapshot without one cannot be drawn.
 */
export const createSummonedUnit = (
    battle: IBattleHost,
    team: TeamType,
    faction: FactionType,
    unitName: string,
    amount: number,
): Unit | undefined => {
    const textureName = `${unitName.toLowerCase().replace(/ /g, "_")}_512`;
    const unitProperties = HoCConfig.getCreatureConfig(team, ToFactionName[faction], unitName, textureName, amount);
    if (!unitProperties) {
        return undefined;
    }
    const unit = Unit.createUnit(
        unitProperties,
        battle.gridSettings,
        team,
        PBTypes.UnitVals.CREATURE,
        battle.abilityFactory,
        battle.effectFactory,
        true,
    );
    battle.unitMetadata.set(unit.getId(), { creatureId: creatureIdForSummonedUnitName(unitName) });
    return unit;
};

export const canSplitUnit = (battle: IBattleHost, unit: Unit): boolean => {
    const maxUnits = battle.fightProperties.getNumberOfUnitsAvailableForPlacement(unit.getTeam());
    const currentUnits = battle.unitsHolder.getAllAllies(unit.getTeam()).filter((ally) => !ally.isDead()).length;
    return currentUnits < maxUnits;
};

/** The split-off stack, not yet added to the holder; it keeps its source's creature id. */
export const createSplitUnit = (battle: IBattleHost, sourceUnit: Unit, amount: number): Unit | undefined => {
    const creatureId = battle.unitMetadata.get(sourceUnit.getId())?.creatureId;
    if (!creatureId) {
        return undefined;
    }
    const unitProperties = buildUnitProperties(creatureId, sourceUnit.getTeam(), amount);
    if (!unitProperties) {
        return undefined;
    }
    const unit = Unit.createUnit(
        unitProperties,
        battle.gridSettings,
        sourceUnit.getTeam(),
        PBTypes.UnitVals.CREATURE,
        battle.abilityFactory,
        battle.effectFactory,
        false,
    );
    battle.unitMetadata.set(unit.getId(), { creatureId });
    return unit;
};

/**
 * The action engine over this battle. It binds the process-wide FightStateManager to the battle's fight first: the
 * combat and ability handlers read synergy data (break-on-attack and others) from that singleton, not from the engine
 * context. Safe while apply() runs synchronously.
 */
export const createBattleActionEngine = (battle: IBattleHost, hooks: IBattleHostEngineHooks): GameActionEngine => {
    FightStateManager.getInstance().setFightProperties(battle.fightProperties);
    return new GameActionEngine({
        fightProperties: battle.fightProperties,
        grid: battle.grid,
        unitsHolder: battle.unitsHolder,
        moveHandler: battle.moveHandler,
        sceneLog: battle.sceneLog,
        attackHandler: battle.attackHandler,
        canLandRangeAttack: (unit: Unit) => canLandRangeAttack(battle, unit),
        getCurrentActiveUnitId: () => battle.getActiveUnitId() || undefined,
        getCurrentActiveKnownPaths: () => activeKnownPaths(battle),
        getCurrentEnemiesCellsWithinMovementRange: () => castlingTargetsForActive(battle),
        getSummonTargetCell: (caster: Unit, spell: Spell) => summonTargetCell(battle, caster, spell),
        createSummonedUnit: ({ team, faction, unitName, amount }) =>
            createSummonedUnit(battle, team, faction, unitName, amount),
        canPlaceBarrel: hooks.canPlaceBarrel ?? (() => false),
        canPlaceUnit: hooks.canPlaceUnit ?? (() => false),
        canSplitUnit: (unit) => canSplitUnit(battle, unit),
        createSplitUnit: (unit, amount) => createSplitUnit(battle, unit, amount),
        runtime: hooks.runtime,
    });
};

export const createBattleTurnEngine = (battle: IBattleHost, runtime: IGameRuntime): TurnEngine =>
    new TurnEngine({
        fightProperties: battle.fightProperties,
        grid: battle.grid,
        unitsHolder: battle.unitsHolder,
        moveHandler: battle.moveHandler,
        sceneLog: battle.sceneLog,
        canLandRangeAttack: (unit: Unit) => canLandRangeAttack(battle, unit),
        runtime,
    });
