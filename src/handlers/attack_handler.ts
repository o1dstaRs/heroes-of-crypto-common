/*
 * -----------------------------------------------------------------------------
 * This file is part of the browser implementation of the Heroes of Crypto game client.
 *
 * Heroes of Crypto and Heroes of Crypto AI are registered trademarks.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 * -----------------------------------------------------------------------------
 */

import * as AllAbilities from "../abilities";
import * as HoCLib from "../utils/lib";
import * as HoCMath from "../utils/math";
import * as GridMath from "../grid/grid_math";
import { GridSettings } from "../grid/grid_settings";
import { Grid } from "../grid/grid";
import { traceGridRayCells } from "../grid/ray_traversal";
import { amplifyCastBuffForTarget } from "../spells/castable_buff";
import { getSpellMoraleMultiplier } from "../spells/spell_damage";
import * as SpellHelper from "../spells/spell_helper";
import { SpellPowerType } from "../spells/spell_properties";
import type { IWeightedRoute } from "../grid/path_definitions";
import { Spell } from "../spells/spell";
import { dispelSmokeOnOccupiedCells, SmokeClouds } from "../spells/smoke_clouds";
import * as HoCConstants from "../constants";
import * as AbilityHelper from "../abilities/ability_helper";
import type { ISceneLog } from "../scene/scene_log_interface";
import type { IAbilityTransfer } from "../engine/events";
import {
    burnUnitOnFireWallCells,
    fireWallCellsForTraversal,
    travelledMovePath,
} from "../engine/post_move_actor_availability";
import { Unit } from "../units/unit";
import type { IFireforgedSwordResult } from "../abilities/fireforged_sword_ability";
import { recordEffectApplication } from "../units/effect_application_capture";
import { FightStateManager } from "../fights/fight_state_manager";
import { UnitsHolder } from "../units/units_holder";
import * as EffectHelper from "../effects/effect_helper";
import { MoveHandler } from "./move_handler";
import type { IAnimationData, ISecondaryDamage, SecondaryDamageSource } from "../scene/animations";
import type { IBoardObj } from "../units/unit";
import type { IVisibleDamage } from "../scene/animations";
import type { IStatisticHolder } from "../scene/statistic_holder_interface";
import type { IDamageStatistic } from "../scene/scene_stats";
import { PBTypes } from "../generated/protobuf/v1/types";
import { canUnitRespondToMelee } from "./melee_response";
import type { IFootprintShaped } from "../simulation/footprint";

export interface IRangeAttackEvaluation {
    rangeAttackDivisors: number[];
    affectedUnits: Array<Unit[]>;
    affectedCells: Array<HoCMath.XY[]>;
    attackObstacle?: IAttackObstacle;
}

/**
 * Immutable trajectory/interception geometry for repeatedly evaluating one unchanged ranged shot.
 *
 * The object deliberately exposes only the resolved geometry. Smoke-prefix indexes and uncapped base
 * divisors live in module-private metadata, so callers cannot accidentally invalidate a prepared ray. This
 * API intentionally does not hash mutable Unit/Grid state: it is valid only inside a synchronous, mutation-
 * free planning scope. Live Smoke is the one supported mutable overlay and is re-read by
 * evaluatePreparedRangeAttack.
 *
 * @internal
 */
export interface IPreparedRangeAttackEvaluation {
    readonly affectedUnits: ReadonlyArray<ReadonlyArray<Unit>>;
    readonly affectedCells: ReadonlyArray<ReadonlyArray<Readonly<HoCMath.XY>>>;
    readonly attackObstacle?: Readonly<{
        position: Readonly<HoCMath.XY>;
        size: number;
        distance: number;
    }>;
}

interface IPreparedRangeAttackMetadata {
    readonly owner: AttackHandler;
    readonly rayCells: ReadonlyArray<Readonly<HoCMath.XY>>;
    readonly firstRayIndexBySmokeKey: ReadonlyMap<number, number>;
    readonly hitRayIndices: readonly number[];
    readonly baseRangeAttackDivisors: readonly number[];
    readonly liveSmokeClouds: SmokeClouds;
    readonly liveSmokeRevision: number;
    readonly liveSmokeByHit: readonly boolean[];
}

interface IRangeAttackPreparationCapture {
    readonly hitRayIndices: number[];
    readonly baseRangeAttackDivisors: number[];
    readonly liveSmokeByHit: boolean[];
}

const preparedRangeAttackMetadata = new WeakMap<IPreparedRangeAttackEvaluation, IPreparedRangeAttackMetadata>();

/**
 * Multiplier on a Resurrection cast's hit-point budget (the caster's cumulative max hp). 1.5 = the raise is
 * 50% stronger than the Angel stack's own health, so a single Angel is worth casting with. Applied before
 * Holy Cross, which scales the already-boosted budget like it does healing.
 */
export const RESURRECTION_POWER_FACTOR = 1.5;

export interface IAttackResult {
    completed: boolean;
    unitIdsDied: string[];
    animationData?: IAnimationData[];
    abilityStolen?: AllAbilities.IAbilityStolen[];
    /** Healing actually restored by this cast, so the caller can put it on the spell_cast event. */
    healed?: { unitId: string; amount: number }[];
    /** Stacks and health a RESURRECT cast brought back, for the spell_cast event. Same contract as `healed`. */
    resurrected?: { unitId: string; amount: number; hp: number; position: HoCMath.XY }[];
    /** Ability cards a giftable cast actually delivered, for authoritative replay/log/VFX. */
    abilityTransfers?: IAbilityTransfer[];
    /** Cemetery barrels a Lightning Spin knocked down in this strike, beyond the one a blow was aimed at. */
    spunObstacleCells?: HoCMath.XY[];
    /** Cemetery barrels a unit strike's piercing passive ran on into behind its target, tagged with that passive. */
    piercedObstacles?: IPiercedObstacle[];
    /** Fire Wall damage the attacker took walking into the flames on its way in, before it could strike. */
    fireWallBurn?: IFireWallBurnReport;
    /** The attacker died in those flames on arrival, so its blow never landed. */
    strikeSkipped?: boolean;
    /** Smoke cleared by a successfully occupied arrival footprint, before its burn or strike. */
    dispelledSmokeCells?: HoCMath.XY[];
}

/** One attacker's Fire Wall burn, in the shape the action engine puts on a `fire_wall_burned` event. */
export interface IFireWallBurnReport {
    unitId: string;
    cells: HoCMath.XY[];
    position: HoCMath.XY;
    amount: number;
    unitsDied: number;
}

export interface IPiercedObstacle {
    cell: HoCMath.XY;
    source: "fire_breath" | "skewer_strike";
}

export interface IAttackObstacle {
    position: HoCMath.XY;
    size: number;
    distance: number;
}

export class AttackTarget implements IBoardObj {
    private readonly position: HoCMath.XY;
    private readonly size: number;
    private renderPosition: HoCMath.XY;
    public constructor(position: HoCMath.XY, size: number) {
        this.position = position;
        this.size = size;
        this.renderPosition = structuredClone(position);
    }
    public getPosition(): HoCMath.XY {
        return this.position;
    }
    public getRenderPosition(): HoCMath.XY {
        return this.renderPosition;
    }
    public isSmallSize(): boolean {
        return this.size === 1;
    }
    public getFootprintWidth(): number {
        return this.size;
    }
    public getFootprintHeight(): number {
        return this.size;
    }
    public setRenderPosition(x: number, y: number): void {
        this.renderPosition.x = x;
        this.renderPosition.y = y;
    }
}

export class AttackHandler {
    public readonly gridSettings: GridSettings;
    public readonly grid: Grid;
    public readonly sceneLog: ISceneLog;
    public readonly damageStatisticHolder: IStatisticHolder<IDamageStatistic>;
    public constructor(
        gridSettings: GridSettings,
        grid: Grid,
        sceneLog: ISceneLog,
        damageStatisticHolder: IStatisticHolder<IDamageStatistic>,
    ) {
        this.gridSettings = gridSettings;
        this.grid = grid;
        this.sceneLog = sceneLog;
        this.damageStatisticHolder = damageStatisticHolder;
    }
    public getDamageStatisticHolder(): IStatisticHolder<IDamageStatistic> {
        return this.damageStatisticHolder;
    }
    public getRangeAttackDivisor(
        attackerUnit: Unit,
        attackPosition: HoCMath.XY,
        attackerPosition: HoCMath.XY = attackerUnit.getPosition(),
    ): number {
        let rangeAttackDivisor = 1;

        // Range falloff: damage halves for every full shot-distance band of range. The bands are SQUARES of
        // whole cells, not circles — the board floors the fractional shot_distance stat (which the unit card
        // and the left sidebar keep showing unrounded) and measures in king moves, so a 6.5 archer deals a
        // full 1/1 to every cell inside the 6-cell square around it, 1/2 out to 12 cells, and so on.
        // Sniper and Farsight Quiver both skip these bands, so the shot stays 1/1 at any distance.
        // Smoke is applied later, on the ray, and still doubles this divisor once.
        if (!attackerUnit.hasAbilityActive("Sniper") && !attackerUnit.hasBuffActive("Farsight Quiver")) {
            const bandCells = GridMath.getWholeCellShotDistance(attackerUnit.getRangeShotDistance());
            if (bandCells > 0) {
                let cellsAway = GridMath.getShotCellDistance(
                    this.gridSettings,
                    attackerPosition,
                    attackerUnit.getFootprintWidth(),
                    attackerUnit.getFootprintHeight(),
                    attackPosition,
                );
                // The band's LAST cell is still full strength — it is the edge of the square the player sees.
                while (cellsAway > bandCells) {
                    cellsAway -= bandCells;
                    rangeAttackDivisor *= 2;
                }
            }
        }
        if (rangeAttackDivisor < 1) {
            rangeAttackDivisor = 1;
        }
        if (rangeAttackDivisor > 8) {
            rangeAttackDivisor = 8;
        }

        return Math.floor(rangeAttackDivisor);
    }
    public evaluateRangeAttack(
        allUnits: ReadonlyMap<string, Unit>,
        fromUnit: Unit,
        fromPosition: HoCMath.XY,
        toPosition: HoCMath.XY,
        isThroughShot = false,
        isSelection = false,
        isAOEShot = false,
        hypotheticalSmokeCells?: readonly HoCMath.XY[],
        preparedHypotheticalSmokeKeys?: ReadonlySet<number>,
    ): IRangeAttackEvaluation {
        // Through Shot keeps travelling past the aimed target to the edge of the field, so it can
        // hit every unit standing on that line - not just the ones up to the hovered target.
        const lineEndPosition = isThroughShot
            ? GridMath.projectLineToFieldEdge(
                  this.gridSettings,
                  fromPosition.x,
                  fromPosition.y,
                  toPosition.x,
                  toPosition.y,
              )
            : toPosition;
        const intersectedCellsToPositions = traceGridRayCells(this.gridSettings, fromPosition, lineEndPosition);

        return this.getAffectedUnitsAndObstacles(
            allUnits,
            intersectedCellsToPositions,
            fromUnit,
            fromPosition,
            isThroughShot,
            isSelection,
            isAOEShot,
            hypotheticalSmokeCells,
            preparedHypotheticalSmokeKeys,
        );
    }
    /**
     * Resolve an unchanged shot's ray, unit groups, terrain interception and base falloff once. This is useful
     * for pure look-ahead overlays such as comparing many hypothetical Smoke placements. Normal one-off combat
     * should continue to call evaluateRangeAttack.
     *
     * @internal
     */
    public prepareRangeAttack(
        allUnits: ReadonlyMap<string, Unit>,
        fromUnit: Unit,
        fromPosition: HoCMath.XY,
        toPosition: HoCMath.XY,
        isThroughShot = false,
        isSelection = false,
        isAOEShot = false,
    ): IPreparedRangeAttackEvaluation {
        const lineEndPosition = isThroughShot
            ? GridMath.projectLineToFieldEdge(
                  this.gridSettings,
                  fromPosition.x,
                  fromPosition.y,
                  toPosition.x,
                  toPosition.y,
              )
            : toPosition;
        const cellsToPositions = traceGridRayCells(this.gridSettings, fromPosition, lineEndPosition);
        const smokeClouds = FightStateManager.getInstance().getFightProperties().getSmokeClouds();
        const liveSmokeRevision = smokeClouds.getRevision();
        const capture: IRangeAttackPreparationCapture = {
            hitRayIndices: [],
            baseRangeAttackDivisors: [],
            liveSmokeByHit: [],
        };
        const evaluation = this.getAffectedUnitsAndObstacles(
            allUnits,
            cellsToPositions,
            fromUnit,
            fromPosition,
            isThroughShot,
            isSelection,
            isAOEShot,
            undefined,
            undefined,
            capture,
        );
        const affectedUnits = Object.freeze(
            evaluation.affectedUnits.map((group) => Object.freeze([...group]) as readonly Unit[]),
        );
        const affectedCells = Object.freeze(
            evaluation.affectedCells.map((group) =>
                Object.freeze(group.map((cell) => Object.freeze({ x: cell.x, y: cell.y }))),
            ),
        );
        const attackObstacle = evaluation.attackObstacle
            ? Object.freeze({
                  position: Object.freeze({
                      x: evaluation.attackObstacle.position.x,
                      y: evaluation.attackObstacle.position.y,
                  }),
                  size: evaluation.attackObstacle.size,
                  distance: evaluation.attackObstacle.distance,
              })
            : undefined;
        const prepared = Object.freeze({ affectedUnits, affectedCells, attackObstacle });
        const rayCells = Object.freeze(cellsToPositions.map(([cell]) => Object.freeze({ x: cell.x, y: cell.y })));
        const firstRayIndexBySmokeKey = new Map<number, number>();
        for (let index = 0; index < rayCells.length; index += 1) {
            const key = SmokeClouds.key(rayCells[index]);
            if (!firstRayIndexBySmokeKey.has(key)) {
                firstRayIndexBySmokeKey.set(key, index);
            }
        }
        preparedRangeAttackMetadata.set(prepared, {
            owner: this,
            rayCells,
            firstRayIndexBySmokeKey,
            hitRayIndices: Object.freeze(capture.hitRayIndices),
            baseRangeAttackDivisors: Object.freeze(capture.baseRangeAttackDivisors),
            liveSmokeClouds: smokeClouds,
            liveSmokeRevision,
            liveSmokeByHit: Object.freeze(capture.liveSmokeByHit),
        });
        return prepared;
    }
    /**
     * Apply current live Smoke plus an optional hypothetical footprint to prepared immutable geometry. Each
     * call returns caller-owned arrays, matching evaluateRangeAttack's mutation/ownership contract.
     *
     * @internal
     */
    public evaluatePreparedRangeAttack(
        prepared: IPreparedRangeAttackEvaluation,
        hypotheticalSmokeCells?: readonly HoCMath.XY[],
        preparedHypotheticalSmokeKeys?: ReadonlySet<number>,
    ): IRangeAttackEvaluation {
        const metadata = preparedRangeAttackMetadata.get(prepared);
        if (!metadata || metadata.owner !== this) {
            throw new TypeError("Prepared range attack was not created by this AttackHandler instance");
        }
        const hypotheticalSmokeKeys =
            preparedHypotheticalSmokeKeys ??
            (hypotheticalSmokeCells?.length
                ? new Set(hypotheticalSmokeCells.map((cell) => SmokeClouds.key(cell)))
                : undefined);
        const smokeClouds = FightStateManager.getInstance().getFightProperties().getSmokeClouds();
        let liveSmokeByHit = metadata.liveSmokeByHit;
        if (smokeClouds !== metadata.liveSmokeClouds || smokeClouds.getRevision() !== metadata.liveSmokeRevision) {
            const recomputed: boolean[] = [];
            let pathCrossedSmoke = false;
            let nextHit = 0;
            for (
                let rayIndex = 0;
                rayIndex < metadata.rayCells.length && nextHit < metadata.hitRayIndices.length;
                rayIndex += 1
            ) {
                if (!pathCrossedSmoke && smokeClouds.has(metadata.rayCells[rayIndex])) {
                    pathCrossedSmoke = true;
                }
                while (metadata.hitRayIndices[nextHit] === rayIndex) {
                    recomputed.push(pathCrossedSmoke);
                    nextHit += 1;
                }
            }
            liveSmokeByHit = recomputed;
        }
        const rangeAttackDivisors = metadata.baseRangeAttackDivisors.map((baseDivisor, hitIndex) => {
            let pathCrossedSmoke = liveSmokeByHit[hitIndex] ?? false;
            if (!pathCrossedSmoke && hypotheticalSmokeKeys?.size) {
                const hitRayIndex = metadata.hitRayIndices[hitIndex];
                for (const smokeKey of hypotheticalSmokeKeys) {
                    const smokeRayIndex = metadata.firstRayIndexBySmokeKey.get(smokeKey);
                    if (smokeRayIndex !== undefined && smokeRayIndex <= hitRayIndex) {
                        pathCrossedSmoke = true;
                        break;
                    }
                }
            }
            return pathCrossedSmoke ? Math.min(8, baseDivisor * 2) : baseDivisor;
        });
        return {
            rangeAttackDivisors,
            affectedUnits: prepared.affectedUnits.map((group) => [...group]),
            affectedCells: prepared.affectedCells.map((group) => group.map((cell) => ({ x: cell.x, y: cell.y }))),
            attackObstacle: prepared.attackObstacle
                ? {
                      position: {
                          x: prepared.attackObstacle.position.x,
                          y: prepared.attackObstacle.position.y,
                      },
                      size: prepared.attackObstacle.size,
                      distance: prepared.attackObstacle.distance,
                  }
                : undefined,
        };
    }
    /** Ordered, de-duplicated obstacle cells crossed before the supplied aim point. */
    public getObstacleIntersections(fromPosition: HoCMath.XY, toPosition: HoCMath.XY): IAttackObstacle[] {
        const seen = new Set<string>();
        const obstacles: IAttackObstacle[] = [];
        for (const [cell, position] of traceGridRayCells(this.gridSettings, fromPosition, toPosition)) {
            if (this.grid.getOccupantUnitId(cell) !== "B") {
                continue;
            }
            const key = `${cell.x}:${cell.y}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            obstacles.push({
                position: { ...position },
                size: 1,
                distance: HoCMath.getDistance(fromPosition, position),
            });
        }
        return obstacles;
    }
    /**
     * Area Throw projection (e.g. Gargantuan): a thrown AOE shot is intercepted by the first enemy
     * unit standing on the straight line between the attacker and the aimed cell. The splash is
     * centered on the footprint cell the ray first hits, just like an occupied-target ranged shot.
     * A rectangle's base can lie behind that contact and must not pull the blast through its body.
     * When the path is clear, the aimed cell is returned unchanged.
     */
    public projectAreaThrowTargetCell(
        allUnits: ReadonlyMap<string, Unit>,
        attackerUnit: Unit,
        targetCell: HoCMath.XY,
    ): HoCMath.XY {
        const targetPosition = GridMath.getPositionForCell(
            targetCell,
            this.gridSettings.getMinX(),
            this.gridSettings.getStep(),
            this.gridSettings.getHalfStep(),
        );
        const evaluation = this.evaluateRangeAttack(
            allUnits,
            attackerUnit,
            attackerUnit.getPosition(),
            targetPosition,
            false, // isThroughShot
            false, // isSelection
            true, // isAOEShot (Area Throw splash semantics)
        );
        const interceptingId = evaluation.affectedUnits[0]?.[0]?.getId();
        // Lava/water entries can precede the unit groups. Match the center of the hit group by its
        // occupant instead of assuming affectedCells[0] belongs to affectedUnits[0].
        const interceptedCell = interceptingId
            ? evaluation.affectedCells
                  .find((cells) => {
                      const center = cells.at(-1);
                      return center && this.grid.getOccupantUnitId(center) === interceptingId;
                  })
                  ?.at(-1)
            : undefined;
        if (interceptedCell) {
            return { x: interceptedCell.x, y: interceptedCell.y };
        }
        return { x: targetCell.x, y: targetCell.y };
    }
    public canLandRangeAttack(unit: Unit, aggrMatrix?: number[][]): boolean {
        return (
            // isRangeCapable, not attack_type === RANGE: a melee unit holding a stolen Endless Quiver
            // (Predatory Assimilation) is a legitimate shooter too.
            unit.isRangeCapable() &&
            !this.canBeAttackedByMelee(unit.getPosition(), unit, aggrMatrix) &&
            unit.getRangeShots() > 0 &&
            !unit.hasDebuffActive("Range Null Field Aura") &&
            // hasStatusApplied for Rangebane: it is applied in COMBAT (Spit Ball), so a ranked client — which
            // leaves the debuff OBJECT arrays empty by design — answered "no Rangebane" forever and kept
            // offering a shot the server refuses. The aura above needs no bridge; auras are reconciled from
            // the snapshot. This method is called straight from the client, so the rule has to hold here too.
            !unit.hasStatusApplied("Rangebane")
        );
    }
    /**
     * Whether an enemy melee body already threatens any cell of the unit standing at `unitPosition` — the pin
     * that stops a shooter from firing, and the "you will be attacked if you stand here" preview.
     *
     * Pass the unit itself (anything reporting its own shape). The `boolean` form is the LEGACY signature and
     * means exactly what it always did — true = one cell, false = a 2x2 block — so callers that have not been
     * converted yet keep their present answers; it is deprecated because it cannot describe a rectangle. A
     * 1x2 squeezed through it is tested on two cells it does not stand on and, on the axis it really extends
     * along, on none of the cells it does: it reads as pinned where it is safe and shoots where it is pinned.
     *
     * @param footprint the threatened unit, or the legacy `isSmallUnit` boolean.
     */
    public canBeAttackedByMelee(
        unitPosition: HoCMath.XY,
        footprint: boolean | IFootprintShaped,
        enemyAggrMatrix?: number[][],
    ): boolean {
        const isLegacyBoolean = typeof footprint === "boolean";
        const width = isLegacyBoolean ? (footprint ? 1 : 2) : footprint.getFootprintWidth();
        const height = isLegacyBoolean ? (footprint ? 1 : 2) : footprint.getFootprintHeight();
        // One expansion for every shape. It reproduces both shipped branches verbatim — the single
        // getCellForPosition cell for a 1x1, and getCellsAroundPosition's four cells (in that order) for a
        // 2x2 — because those are the fast paths inside it.
        const cells = GridMath.getFootprintCellsForPosition(this.gridSettings, unitPosition, width, height);

        for (const cell of cells) {
            // Footprint cells are deliberately UNCLIPPED (a body is W*H cells or it is not a footprint) while
            // the aggro board is only gridSize x gridSize, so an off-board cell would index `undefined` and
            // throw instead of answering. Ground nobody can stand on threatens nobody.
            const aggrColumn = enemyAggrMatrix?.[cell.x];
            if (aggrColumn && aggrColumn[cell.y] > 1) {
                return true;
            }
        }

        return false;
    }
    public handleMagicAttack(
        gridMatrix: number[][],
        unitsHolder: UnitsHolder,
        currentActiveSpell?: Spell,
        attackerUnit?: Unit,
        targetUnit?: Unit,
        currentEnemiesCellsWithinMovementRange?: HoCMath.XY[],
    ): IAttackResult {
        const animationData: IAnimationData[] = [];
        const unitIdsDied: string[] = [];
        // Healing restored by this cast, reported on the result so the spell_cast event can carry it
        // (ranked's scene log is rebuilt from events, not from this handler's own log text).
        const healedUnits: { unitId: string; amount: number }[] = [];
        // Stacks the cast raised, reported on the result so the spell_cast event can carry them (ranked's
        // scene log and resurrection VFX are both rebuilt from events, not from this handler's log text).
        const resurrectedUnits: { unitId: string; amount: number; hp: number; position: HoCMath.XY }[] = [];
        // Ability cards this cast moved. A snapshot can show the resulting card lists, but it cannot say
        // WHEN the transfer happened (or distinguish Holy Cross copy from a pre-existing caster card), so
        // ranked needs the exact outcome on the spell event just like heals and resurrection do.
        const abilityTransfers: IAbilityTransfer[] = [];
        const dispelledSmokeCells: HoCMath.XY[] = [];
        if (!currentActiveSpell || !attackerUnit) {
            return { completed: false, unitIdsDied, animationData };
        }

        if (targetUnit && targetUnit.getTeam() !== attackerUnit.getTeam() && targetUnit.hasBuffActive("Hidden")) {
            return { completed: false, unitIdsDied, animationData };
        }

        if (
            targetUnit &&
            SpellHelper.canCastSpell(
                false,
                this.gridSettings,
                gridMatrix,
                attackerUnit,
                targetUnit,
                currentActiveSpell,
                targetUnit.getBaseCell(),
                targetUnit.getMagicResist(),
                targetUnit.hasMindAttackResistance(),
                targetUnit.canBeHealed(),
                currentEnemiesCellsWithinMovementRange,
            )
        ) {
            let applied = true;
            let mirroredStr = "";
            const laps = currentActiveSpell.getLapsTotal();
            let clarifyingStr = `for ${HoCLib.getLapString(laps)}`;
            // ARTIFACT Holy Cross: +50% healing & resurrection, and the caster keeps a giftable ability
            // (e.g. the Troll's Wild Regeneration) instead of consuming it on cast.
            const holyCrossBuff = attackerUnit.getBuff("Holy Cross");
            const holyCrossFactor = holyCrossBuff ? 1 + holyCrossBuff.getPower() / 100 : 1;
            const moraleFactor = getSpellMoraleMultiplier(
                currentActiveSpell.getName(),
                attackerUnit.getAttackMultiplier(),
            );
            if (currentActiveSpell.isBuff()) {
                if (currentActiveSpell.getPowerType() === SpellPowerType.HEAL) {
                    if (currentActiveSpell.isGiftable()) {
                        const deletedAbility = holyCrossBuff
                            ? attackerUnit.getAbility(currentActiveSpell.getName())
                            : attackerUnit.deleteAbility(currentActiveSpell.getName());
                        // Break disables `hasAbilityActive`, but does not remove the durable card. Use the
                        // stored lists here so a broken ally can genuinely receive a new gift (and an ally
                        // that already owns the disabled card is not mistaken for an empty recipient).
                        const targetProperties = targetUnit.getUnitProperties();
                        const targetAlreadyOwnsAbility =
                            targetProperties.abilities.includes(currentActiveSpell.getName()) &&
                            !targetProperties.stolen_abilities?.includes(currentActiveSpell.getName());
                        if (!targetAlreadyOwnsAbility && deletedAbility) {
                            targetUnit.addAbility(deletedAbility);
                            const recipientProperties = targetUnit.getUnitProperties();
                            const delivered =
                                recipientProperties.abilities.includes(deletedAbility.getName()) &&
                                !recipientProperties.stolen_abilities?.includes(deletedAbility.getName());
                            if (delivered) {
                                abilityTransfers.push({
                                    abilityName: deletedAbility.getName(),
                                    fromUnitId: attackerUnit.getId(),
                                    toUnitId: targetUnit.getId(),
                                    mode: holyCrossBuff ? "copied" : "gifted",
                                });
                            }
                        }
                        clarifyingStr = holyCrossBuff ? `=> copied` : `=> gifted`;
                    } else {
                        const healPower = targetUnit.applyHeal(
                            Math.floor(
                                currentActiveSpell.getPower() *
                                    attackerUnit.getAmountAlive() *
                                    holyCrossFactor *
                                    moraleFactor,
                            ),
                        );
                        clarifyingStr = `for ${healPower} hp`;
                        if (healPower) {
                            healedUnits.push({ unitId: targetUnit.getId(), amount: healPower });
                        }
                    }
                } else if (currentActiveSpell.getPowerType() === SpellPowerType.RESURRECT) {
                    const wasHp = targetUnit.getHp();
                    const resurrectedAmount = targetUnit.applyResurrection(
                        Math.floor(
                            attackerUnit.getCumulativeMaxHp() *
                                RESURRECTION_POWER_FACTOR *
                                holyCrossFactor *
                                moraleFactor,
                        ),
                    );
                    const restoredHp = targetUnit.getHp() - wasHp;
                    if (resurrectedAmount) {
                        clarifyingStr = `for ${resurrectedAmount} units`;
                    } else {
                        clarifyingStr = `for ${restoredHp} hp`;
                    }
                    if (resurrectedAmount || restoredHp) {
                        resurrectedUnits.push({
                            unitId: targetUnit.getId(),
                            amount: resurrectedAmount,
                            hp: restoredHp,
                            position: { ...targetUnit.getPosition() },
                        });
                    }
                    unitsHolder.refreshStackPowerForAllUnits();
                } else {
                    const appliedBuff = amplifyCastBuffForTarget(currentActiveSpell, attackerUnit, targetUnit);
                    // Helping Hand is the only cast buff whose effect IS the caster's body: its gift is a
                    // share of that max HP and base armor, so those two numbers have to ride the buff.
                    // Every other buff's `{}` is its own power. Passing HP here made the client print that
                    // HP in the placeholder — a Wandering Mage (6 HP) set its ally "alight for 6%" instead
                    // of Fireforged Sword's stable 20% of the damage that landed.
                    const carriesCasterBody = appliedBuff.getName() === "Helping Hand";
                    targetUnit.applyBuff(
                        appliedBuff,
                        carriesCasterBody ? attackerUnit.getMaxHp() : undefined,
                        carriesCasterBody ? attackerUnit.getBaseArmor() : undefined,
                        attackerUnit.getId() === targetUnit.getId(),
                    );
                }
            } else if (
                HoCLib.getRandomInt(0, 100) < Math.floor(targetUnit.getMagicResist()) ||
                (currentActiveSpell.getPowerType() === SpellPowerType.MIND &&
                    targetUnit.hasMindAttackResistance(currentActiveSpell.getName(), "debuff"))
            ) {
                applied = false;
            } else {
                // effect can be absorbed
                let debuffTarget = targetUnit;

                const absorptionTarget = EffectHelper.getAbsorptionTarget(
                    debuffTarget,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                );
                if (absorptionTarget) {
                    debuffTarget = absorptionTarget;
                }

                const laps = currentActiveSpell.getLapsTotal();

                if (!(
                    currentActiveSpell.getPowerType() === SpellPowerType.MIND &&
                    debuffTarget.hasMindAttackResistance(currentActiveSpell.getName(), "debuff")
                )) {
                    // A swap exchanges anchors, so it is only well defined between two bodies of the SAME
                    // footprint. Re-check the EFFECTIVE target after Absorb Penalties redirection: the aura
                    // can hand the swap to a body of another shape, which would land one unit on cells the
                    // other never held.
                    if (
                        currentActiveSpell.getPowerType() === SpellPowerType.POSITION_CHANGE &&
                        !SpellHelper.hasSwappableFootprint(attackerUnit, debuffTarget)
                    ) {
                        applied = false;
                    } else if (currentActiveSpell.getPowerType() === SpellPowerType.POSITION_CHANGE) {
                        const attackerUnitPosition = structuredClone(attackerUnit.getPosition());
                        const targetUnitPosition = structuredClone(debuffTarget.getPosition());
                        const attackerBaseCell = attackerUnit.getBaseCell();
                        const debuffTargetBaseCell = debuffTarget.getBaseCell();
                        if (attackerBaseCell && debuffTargetBaseCell) {
                            const initialAttackerCell = structuredClone(attackerBaseCell);
                            const initialTargetUnitCell = structuredClone(debuffTargetBaseCell);

                            this.grid.cleanupAll(
                                attackerUnit.getId(),
                                attackerUnit.getAttackRange(),
                                attackerUnit.isSmallSize(),
                            );
                            this.grid.cleanupAll(
                                debuffTarget.getId(),
                                debuffTarget.getAttackRange(),
                                debuffTarget.isSmallSize(),
                            );

                            // Both bodies are the same shape (guarded above), so each one landing on the
                            // other's ANCHOR lands on exactly the cells the other just vacated. Anchor and
                            // position are not interchangeable: `position` is the footprint's CENTRE, which
                            // only coincides with the anchor cell's centre for a 1x1 — so the move has to go
                            // through getPositionForFootprintAnchor, and the whole body has to be
                            // re-registered with occupyCells, not one cell with occupyCell.
                            const footprintWidth = attackerUnit.getFootprintWidth();
                            const footprintHeight = attackerUnit.getFootprintHeight();

                            const newAttackerPosition = GridMath.getPositionForFootprintAnchor(
                                this.gridSettings,
                                initialTargetUnitCell,
                                footprintWidth,
                                footprintHeight,
                            );
                            attackerUnit.setPosition(newAttackerPosition.x, newAttackerPosition.y, false);
                            this.grid.occupyCells(
                                GridMath.getFootprintCellsForAnchor(
                                    initialTargetUnitCell,
                                    footprintWidth,
                                    footprintHeight,
                                ),
                                attackerUnit.getId(),
                                attackerUnit.getTeam(),
                                attackerUnit.getAttackRange(),
                                attackerUnit.canTraverseLava(),
                                attackerUnit.hasAbilityActive("Made of Water"),
                            );

                            const newTargetUnitPosition = GridMath.getPositionForFootprintAnchor(
                                this.gridSettings,
                                initialAttackerCell,
                                footprintWidth,
                                footprintHeight,
                            );
                            debuffTarget.setPosition(newTargetUnitPosition.x, newTargetUnitPosition.y, false);
                            this.grid.occupyCells(
                                GridMath.getFootprintCellsForAnchor(
                                    initialAttackerCell,
                                    footprintWidth,
                                    footprintHeight,
                                ),
                                debuffTarget.getId(),
                                debuffTarget.getTeam(),
                                debuffTarget.getAttackRange(),
                                debuffTarget.canTraverseLava(),
                                debuffTarget.hasAbilityActive("Made of Water"),
                            );

                            const smokeClouds = FightStateManager.getInstance().getFightProperties().getSmokeClouds();
                            for (const unit of [attackerUnit, debuffTarget]) {
                                dispelledSmokeCells.push(
                                    ...dispelSmokeOnOccupiedCells(
                                        smokeClouds,
                                        this.grid,
                                        unit.getId(),
                                        unit.getCells(),
                                    ),
                                );
                            }

                            animationData.push(
                                {
                                    toPosition: targetUnitPosition,
                                    affectedUnit: attackerUnit,
                                    bodyUnit: attackerUnit,
                                },
                                {
                                    toPosition: attackerUnitPosition,
                                    affectedUnit: debuffTarget,
                                    bodyUnit: debuffTarget,
                                },
                            );
                        }
                    } else {
                        debuffTarget.applyDebuff(
                            currentActiveSpell,
                            undefined,
                            undefined,
                            attackerUnit.getId() === targetUnit.getId(),
                        );
                    }
                }

                // The "already applied" guard has to look at the unit that is about to RECEIVE the mirrored
                // copy — the attacker — not at the one that just took the original. Reading it off
                // debuffTarget made this branch dead code: the debuff is applied to debuffTarget a few lines
                // above, so the check was always true and no debuff was ever mirrored. The mass-cast path in
                // GameActionEngine already checks the caster; this now matches it.
                if (
                    currentActiveSpell.getPowerType() !== SpellPowerType.POSITION_CHANGE &&
                    SpellHelper.isMirrored(debuffTarget) &&
                    !SpellHelper.hasAlreadyAppliedSpell(attackerUnit, currentActiveSpell) &&
                    !(
                        currentActiveSpell.getPowerType() === SpellPowerType.MIND &&
                        attackerUnit.hasMindAttackResistance(currentActiveSpell.getName(), "debuff")
                    )
                ) {
                    // Extended, always. A mirrored debuff lands on the unit whose turn is ending THIS
                    // instant, so without the extra lap a 1-lap debuff (Whirlpool) would be consumed by the
                    // caster's own completeTurn and the mirror would do nothing at all. This is the same
                    // reason a self-cast gets the +1 — see the `extend` argument of applyDebuff.
                    attackerUnit.applyDebuff(currentActiveSpell, undefined, undefined, true);
                    mirroredStr = `${debuffTarget.getName()} mirrored ${currentActiveSpell.getName()} to ${attackerUnit.getName()} for ${HoCLib.getLapString(
                        laps,
                    )}`;
                }
            }

            if (currentActiveSpell.isSelfDebuffApplicable()) {
                const isHelpingHand = currentActiveSpell.getName() === "Helping Hand";
                // effect can be absorbed
                let debuffTarget = attackerUnit;
                const absorptionTarget = EffectHelper.getAbsorptionTarget(
                    debuffTarget,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                );
                if (absorptionTarget) {
                    debuffTarget = absorptionTarget;
                }

                if (
                    !(isHelpingHand
                        ? debuffTarget.hasDebuffActive("Helping Hand")
                        : SpellHelper.hasAlreadyAppliedSpell(debuffTarget, currentActiveSpell)) &&
                    !(
                        currentActiveSpell.getPowerType() === SpellPowerType.MIND &&
                        debuffTarget.hasMindAttackResistance(currentActiveSpell.getName(), "debuff")
                    )
                ) {
                    debuffTarget.applyDebuff(
                        currentActiveSpell,
                        attackerUnit.getMaxHp(),
                        attackerUnit.getBaseArmor(),
                        true,
                    );
                }
                if (isHelpingHand && applied && targetUnit.hasBuffActive("Helping Hand")) {
                    targetUnit.setHelpingHandLink(attackerUnit.getId(), debuffTarget.getId());
                }
            }

            attackerUnit.useSpell(currentActiveSpell.getName());
            let newText = `${attackerUnit.getName()} cast ${currentActiveSpell.getName()}`;
            if (attackerUnit.getId() === targetUnit.getId()) {
                newText += ` on themselves ${clarifyingStr}`;
            } else {
                newText += ` on ${targetUnit.getName()} ${clarifyingStr}`;
            }
            this.sceneLog.updateLog(newText);
            if (!applied) {
                this.sceneLog.updateLog(`${targetUnit.getName()} resisted from ${currentActiveSpell.getName()}`);
                recordEffectApplication({
                    unitId: targetUnit.getId(),
                    name: currentActiveSpell.getName(),
                    kind: "debuff",
                    resisted: true,
                });
            }
            this.sceneLog.updateLog(mirroredStr);

            return {
                completed: true,
                unitIdsDied,
                animationData,
                healed: healedUnits,
                resurrected: resurrectedUnits,
                abilityTransfers,
                ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
            };
        }

        return { completed: false, unitIdsDied, animationData };
    }
    public handleRangeAttack(
        unitsHolder: UnitsHolder,
        hoverRangeAttackDivisors: number[],
        rangeResponseAttackDivisor: number,
        damageForAnimation: IVisibleDamage,
        attackerUnit?: Unit,
        targetUnits?: Array<Unit[]>,
        rangeResponseUnits?: Unit[],
        hoverRangeAttackPosition?: HoCMath.XY,
        isAOE = false,
        decreaseNumberOfShots = true,
        suppressDoubleShot = false,
    ): IAttackResult {
        const chance = attackerUnit?.getBonusRangedAttackChance() ?? 0;
        const result = this.resolveRangeAttack(
            unitsHolder,
            hoverRangeAttackDivisors,
            rangeResponseAttackDivisor,
            damageForAnimation,
            attackerUnit,
            targetUnits,
            rangeResponseUnits,
            hoverRangeAttackPosition,
            isAOE,
            decreaseNumberOfShots,
            suppressDoubleShot,
        );
        if (
            !result.completed ||
            !attackerUnit ||
            chance <= 0 ||
            attackerUnit.isDead() ||
            attackerUnit.isSkippingThisTurn() ||
            attackerUnit.getRangeShots() <= 0
        )
            return result;
        const liveGroups = (targetUnits ?? [])
            .map((units, index) => ({
                units: units.filter((unit) => !unit.isDead()),
                divisor: hoverRangeAttackDivisors[index],
            }))
            .filter((group) => group.units.length > 0);
        if (!liveGroups.length || !hoverRangeAttackPosition || HoCLib.getRandomInt(0, 100) >= chance) return result;
        const outgoingCount = (animations: IAnimationData[] = []): number =>
            animations.filter(
                (animation) =>
                    animation.fromPosition?.x === attackerUnit.getPosition().x &&
                    animation.fromPosition?.y === attackerUnit.getPosition().y,
            ).length;
        const initialVolleys = Math.max(1, outgoingCount(result.animationData));
        const bonus: IVisibleDamage = {
            amount: 0,
            render: false,
            unitPosition: { ...hoverRangeAttackPosition },
            unitIsSmall: true,
            hits: [],
        };
        // Exactly one ordinary volley: no native second volley, extra retaliation or recursive artifact roll.
        const extra = this.resolveRangeAttack(
            unitsHolder,
            liveGroups.map((group) => group.divisor),
            1,
            bonus,
            attackerUnit,
            liveGroups.map((group) => group.units),
            undefined,
            hoverRangeAttackPosition,
            isAOE,
            true,
            true,
        );
        if (!extra.completed || !outgoingCount(extra.animationData)) return result;
        this.sceneLog.updateLog(
            `${attackerUnit.getName()} fires an extra attack with Quiver of Echoes (${chance}% chance)`,
        );
        damageForAnimation.rangedVolleyCount = initialVolleys + outgoingCount(extra.animationData);
        damageForAnimation.extraRangedAttackChance = chance;
        // Preserve every impact, including a missed volley, in firing order.
        while ((damageForAnimation.hits?.length ?? 0) < initialVolleys) {
            (damageForAnimation.hits ??= []).push({ amount: 0, unitsDied: 0, missed: damageForAnimation.missed });
        }
        (damageForAnimation.hits ??= []).push(
            ...(bonus.hits?.length ? bonus.hits : [{ amount: bonus.amount, unitsDied: 0, missed: bonus.missed }]),
        );
        for (const key of ["splash", "secondary", "deepWounds", "luckyStrikeBy", "chakramArcs"] as const) {
            const entries = bonus[key];
            if (entries?.length)
                (damageForAnimation as unknown as Record<string, unknown[]>)[key] = [
                    ...(damageForAnimation[key] ?? []),
                    ...entries,
                ];
        }
        if (bonus.chakramFlights?.length)
            (damageForAnimation.chakramFlights ??= []).push(
                ...bonus.chakramFlights.map((flight) => ({ ...flight, hitIndex: flight.hitIndex + initialVolleys })),
            );
        if (bonus.gravechains?.length)
            (damageForAnimation.gravechains ??= []).push(
                ...bonus.gravechains.map((wave) => ({ ...wave, hitIndex: wave.hitIndex + initialVolleys })),
            );
        if (bonus.absolutions?.length)
            (damageForAnimation.absolutions ??= []).push(
                ...bonus.absolutions.map((entry) => ({ ...entry, hitIndex: entry.hitIndex + initialVolleys })),
            );
        if (bonus.buffsStolen?.length)
            (damageForAnimation.buffsStolen ??= []).push(
                ...bonus.buffsStolen.map((entry) => ({ ...entry, hitIndex: (entry.hitIndex ?? 0) + initialVolleys })),
            );
        result.animationData = [...(result.animationData ?? []), ...(extra.animationData ?? [])];
        result.unitIdsDied = [...new Set([...result.unitIdsDied, ...extra.unitIdsDied])];
        result.abilityStolen = [...(result.abilityStolen ?? []), ...(extra.abilityStolen ?? [])];
        return result;
    }
    private recordAbsolvingArrow(
        shooter: Unit,
        targetPosition: HoCMath.XY,
        unitsHolder: UnitsHolder,
        damage: IVisibleDamage,
        response: boolean,
    ): void {
        const lifted = AllAbilities.processAbsolvingArrowAbility(
            shooter,
            targetPosition,
            unitsHolder.getAllUnits(),
            this.grid,
            this.gridSettings,
            this.sceneLog,
        );
        for (const entry of lifted) {
            const ally = unitsHolder.getAllUnits().get(entry.unitId);
            if (!ally) continue;
            (damage.absolutions ??= []).push({
                ...entry,
                sourceUnitId: shooter.getId(),
                position: { ...ally.getPosition() },
                response,
                hitIndex: 0,
            });
        }
    }
    private resolveRangeAttack(
        unitsHolder: UnitsHolder,
        hoverRangeAttackDivisors: number[],
        rangeResponseAttackDivisor: number,
        damageForAnimation: IVisibleDamage,
        attackerUnit?: Unit,
        targetUnits?: Array<Unit[]>,
        rangeResponseUnits?: Unit[],
        hoverRangeAttackPosition?: HoCMath.XY,
        isAOE = false,
        decreaseNumberOfShots = true,
        suppressDoubleShot = false,
    ): IAttackResult {
        const unitIdsDied: string[] = [];
        const animationData: IAnimationData[] = [];
        const abilityStolen: AllAbilities.IAbilityStolen[] = [];
        if (
            !attackerUnit ||
            attackerUnit.isDead() ||
            // AOE attack can have zero target units
            (!targetUnits?.length && !isAOE) ||
            !hoverRangeAttackDivisors.length ||
            !hoverRangeAttackPosition ||
            attackerUnit.getAttackTypeSelection() !== PBTypes.AttackVals.RANGE ||
            !this.canLandRangeAttack(attackerUnit, this.grid.getEnemyAggrMatrixByUnitId(attackerUnit.getId()))
        ) {
            return { completed: false, unitIdsDied, animationData };
        }

        if (!targetUnits) {
            if (isAOE) {
                this.sceneLog.updateLog(`${attackerUnit.getName()} miss aoe`);
            }
            return { completed: isAOE, unitIdsDied, animationData };
        }

        if (targetUnits.length !== hoverRangeAttackDivisors.length) {
            return { completed: false, unitIdsDied, animationData };
        }

        // Declared up here rather than beside the response block below: the Fireforged Sword burns that
        // ride the through-shot, AOE and double-shot paths all fold their kill morale into these, and
        // those paths resolve earlier in the function than the response does.
        let attackerUnitPlusMorale = 0;
        const moraleDecreaseForTheUnitTeam: Record<string, number> = {};
        let targetUnitUndex = 0;
        let affectedUnits = targetUnits.at(targetUnitUndex);
        if (!affectedUnits?.length) {
            return { completed: false, unitIdsDied, animationData };
        }

        let targetUnit = affectedUnits[0];

        if (!targetUnit && isAOE) {
            this.sceneLog.updateLog(`${attackerUnit.getName()} miss aoe`);
            return { completed: true, unitIdsDied, animationData };
        }

        const initialTargetUnit = targetUnit;
        let primaryAssimilationLanded = false;
        let responseAssimilationTarget: Unit | undefined;
        const initiatingSingleHits: NonNullable<IVisibleDamage["splash"]> = [];
        let splashResponseHits: NonNullable<IVisibleDamage["splash"]> | undefined;
        let rangeAttackFinalized = false;
        const finalizeRangeAttack = (): void => {
            if (rangeAttackFinalized) {
                return;
            }
            rangeAttackFinalized = true;
            // Splash replaces the client's single-target numbers. An area counter-shot must therefore carry
            // both sides of the exchange, including each initiating arrow's own hit/miss and casualties.
            // Finalize after the last arrow (or a lethal early return), so no later single hit is lost.
            if (splashResponseHits?.length) {
                (damageForAnimation.splash ??= []).push(...initiatingSingleHits, ...splashResponseHits);
            } else if (
                attackerUnit.getBonusRangedAttackChance() > 0 &&
                !damageForAnimation.splash?.length &&
                initiatingSingleHits.length
            ) {
                // Explicit per-volley misses keep an echo after a dodged native shot in the right slot.
                damageForAnimation.splash = [...initiatingSingleHits];
            }
            if (responseAssimilationTarget) {
                const responseStolen = AllAbilities.processPredatoryAssimilationAbility(
                    initialTargetUnit,
                    responseAssimilationTarget,
                    this.sceneLog,
                );
                if (responseStolen) {
                    abilityStolen.push(responseStolen);
                }
            }
            if (primaryAssimilationLanded) {
                const attackStolen = AllAbilities.processPredatoryAssimilationAbility(
                    attackerUnit,
                    initialTargetUnit,
                    this.sceneLog,
                );
                if (attackStolen) {
                    abilityStolen.push(attackStolen);
                }
            }
        };

        if (targetUnits.length === 1 && targetUnit && targetUnit.hasBuffActive("Hidden")) {
            return { completed: false, unitIdsDied, animationData };
        }

        // check if unit is forced to attack certain enemy only
        // if so, check if the forced target is still alive
        const forcedTargetUnitId = attackerUnit.getTarget();
        const forcedTargetUnit = unitsHolder.getAllUnits().get(forcedTargetUnitId);
        if (forcedTargetUnit && !forcedTargetUnit.isDead() && forcedTargetUnitId) {
            // A single shot strikes one stack, so the provoker must BE that stack. A splash strikes its whole
            // 3x3 at once and has no "the" target, so the lock asks the only question that means anything
            // there: does the blast actually catch the provoker? The ordered first entry cannot answer it —
            // the aimed cell is enumerated LAST (cellsAround + target), so targetUnits[0][0] is whichever
            // stack happens to stand in the ring. Reading it refused a Gargantuan aiming squarely at its
            // provoker whenever anyone else stood beside it, the AI's own throws included: its area router
            // only ever aims at the provoker (area_throw_router), so those rejections were unreachable
            // by any legal play and simply lost the turn.
            const landsOnForcedTarget = isAOE
                ? targetUnits.some((group) => group.some((unit) => unit.getId() === forcedTargetUnitId))
                : targetUnit.getId() === forcedTargetUnitId;
            if (!landsOnForcedTarget) {
                return { completed: false, unitIdsDied, animationData };
            }
        }

        // ...and the inverse: Terrifying Gaze bars this one enemy while leaving every other target open.
        if (attackerUnit.cannotAttackUnitId(targetUnit.getId())) {
            return { completed: false, unitIdsDied, animationData };
        }

        // Presence marks an authoritative flight list. Through Shot can take precedence over a
        // coexisting Chakram, and an empty list prevents clients from inventing a disc for that ray.
        damageForAnimation.chakramFlights ??= [];

        // Track initial amount for kill counting
        // let initialAmountAlive = targetUnit.getAmountAlive();

        const throughShotResult = AllAbilities.processThroughShotAbility(
            attackerUnit,
            targetUnits,
            attackerUnit,
            hoverRangeAttackDivisors,
            hoverRangeAttackPosition,
            unitsHolder,
            this.grid,
            this.sceneLog,
            this.damageStatisticHolder,
            decreaseNumberOfShots,
            (damageForAnimation.secondary ??= []),
            1,
            damageForAnimation,
        );
        for (const uId of throughShotResult.unitIdsDied) {
            unitIdsDied.push(uId);
        }
        for (const ad of throughShotResult.animationData) {
            animationData.push(ad);
        }
        // Carry Through Shot's per-pierced-unit damage into splash so the client draws a floating number
        // on EVERY unit the shot passed through (like Large Caliber / Area Throw). Without this the
        // secondary hits dealt damage but rendered no animation at all.
        if (throughShotResult.perUnitDamage.length) {
            damageForAnimation.splash = throughShotResult.perUnitDamage.map((entry) => ({
                ...entry,
                position: { ...entry.position },
            }));
        }

        if (throughShotResult.landed) {
            primaryAssimilationLanded = true;
            finalizeRangeAttack();
            // Both volleys' pierced units, gathered for the one sword pass at the end of this branch.
            const throughShotSwordVictims = [...throughShotResult.perUnitDamage];

            // Double Shot (incl. Crafted Double Shot) on a Through-Shot attacker fires a SECOND piercing
            // volley down the same lane. The generic double-shot path (processDoubleShotAbility, reached only
            // further below) delivers its second shot as an AOE splash — which a Through-Shot unit like Tsar
            // Cannon has no radius for — and this early return skips it entirely, so the crafted double shot
            // silently did nothing. Re-run the through shot here, scaling the volley by the Double Shot
            // multiplier: 100% for the base ability, stack-scaled 20/40/60/80/100% + luck for the crafted one.
            const doubleShotAbility = AbilityHelper.getDoubleShotAbility(attackerUnit);
            if (
                !suppressDoubleShot &&
                doubleShotAbility &&
                !attackerUnit.isDead() &&
                !attackerUnit.isSkippingThisTurn()
            ) {
                let secondVolleyMultiplier = attackerUnit.calculateAbilityMultiplier(
                    doubleShotAbility,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                );
                // ARTIFACT Dual Strike Charm: the second (Double Shot) volley deals extra damage. Paralysis is
                // deliberately NOT applied here — processThroughShotAbility already folds it into its own
                // multiplier, so applying it again would double-count the slow.
                secondVolleyMultiplier = AbilityHelper.withDualStrikeCharm(secondVolleyMultiplier, attackerUnit);
                if (secondVolleyMultiplier > 0) {
                    const secondThroughShot = AllAbilities.processThroughShotAbility(
                        attackerUnit,
                        targetUnits,
                        attackerUnit,
                        hoverRangeAttackDivisors,
                        hoverRangeAttackPosition,
                        unitsHolder,
                        this.grid,
                        this.sceneLog,
                        this.damageStatisticHolder,
                        false, // bonus volley — do not consume another range shot
                        (damageForAnimation.secondary ??= []),
                        secondVolleyMultiplier,
                        damageForAnimation,
                        1,
                    );
                    for (const uId of secondThroughShot.unitIdsDied) {
                        if (!unitIdsDied.includes(uId)) {
                            unitIdsDied.push(uId);
                        }
                    }
                    for (const ad of secondThroughShot.animationData) {
                        animationData.push(ad);
                    }
                    // Append THIS volley's per-pierced-unit damage as its own splash entries, so the client
                    // draws a second floating number on every unit the second shot passed through.
                    if (secondThroughShot.perUnitDamage.length) {
                        (damageForAnimation.splash ??= []).push(
                            ...secondThroughShot.perUnitDamage.map((entry) => ({
                                ...entry,
                                position: { ...entry.position },
                            })),
                        );
                    }
                    throughShotSwordVictims.push(...secondThroughShot.perUnitDamage);
                }
            }

            // Every unit the volley pierced burns for its own share. Through Shot returns straight out of
            // handleRangeAttack, so the single-target sword pass further down is never reached on this
            // path — a Fireforged Tsar Cannon set nothing alight at all before this (owner report
            // 2026-09-20). Both volleys of a Double Shot are included, each priced on its own damage.
            const throughShotSwordResult = AllAbilities.processFireforgedSwordOnVictims(
                attackerUnit,
                throughShotSwordVictims,
                unitsHolder,
                this.sceneLog,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            for (const uId of throughShotSwordResult.unitIdsDied) {
                if (!unitIdsDied.includes(uId)) {
                    unitIdsDied.push(uId);
                }
            }

            unitsHolder.refreshStackPowerForAllUnits();
            return { completed: true, unitIdsDied, animationData, abilityStolen };
        }

        if (
            !isAOE &&
            (!targetUnit ||
                (targetUnit.getTeam() === attackerUnit.getTeam() && !isAOE) ||
                targetUnit.isDead() ||
                (attackerUnit.hasStatusApplied("Cowardice") &&
                    attackerUnit.getCumulativeHp() < targetUnit.getCumulativeHp()))
        ) {
            return { completed: false, unitIdsDied, animationData };
        }

        let hoverRangeAttackDivisor: number | undefined = hoverRangeAttackDivisors.at(targetUnitUndex);
        if (!hoverRangeAttackDivisor) {
            return { completed: false, unitIdsDied, animationData };
        }

        targetUnitUndex++;

        // ABILITY Absolving Arrow (Monk): the arrow cleanses the ALLIES it flies through on its way to the
        // target. Resolved here — after every gate that can still cancel the shot (Hidden, a forced or
        // forbidden target, Cowardice, a missing divisor), so a rejected action cannot hand out free
        // cleanses — but before the miss roll, because the arrow crosses its own line either way.
        this.recordAbsolvingArrow(attackerUnit, hoverRangeAttackPosition, unitsHolder, damageForAnimation, false);

        animationData.push({
            fromPosition: attackerUnit.getPosition(),
            toPosition: hoverRangeAttackPosition,
            affectedUnit: targetUnit,
        });

        const isAttackMissed =
            HoCLib.getRandomInt(0, 100) <
            attackerUnit.calculateMissChance(
                targetUnit,
                FightStateManager.getInstance()
                    .getFightProperties()
                    .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
            );
        let damageFromAttack = 0;

        const fightProperties = FightStateManager.getInstance().getFightProperties();
        let rangeResponseUnit = rangeResponseUnits?.length ? rangeResponseUnits[0] : undefined;

        // response starts here
        let damageFromResponse = 0;
        let petrifyingGazeResponseDamage = 0;
        let isResponseMissed = false;
        let responseChakramResolved = false;
        // Water Shield on the RESPONDER's victim (the original attacker): captured before the counter-shot's
        // damage lands so its on-hit riders are skipped like a missed counter when the hit is absorbed.
        let rangeResponseAbsorbed = false;
        if (
            rangeResponseUnit &&
            !attackerUnit.canSkipResponse() &&
            !fightProperties.hasAlreadyRepliedAttack(targetUnit.getId()) &&
            targetUnit.canRespond(PBTypes.AttackVals.RANGE) &&
            this.canLandRangeAttack(targetUnit, this.grid.getEnemyAggrMatrixByUnitId(targetUnit.getId())) &&
            !(
                targetUnit.hasStatusApplied("Cowardice") &&
                targetUnit.getCumulativeHp() < rangeResponseUnit.getCumulativeHp()
            ) &&
            (!targetUnit.getTarget() || targetUnit.getTarget() === attackerUnit.getId()) &&
            !targetUnit.cannotAttackUnitId(attackerUnit.getId())
        ) {
            isResponseMissed =
                HoCLib.getRandomInt(0, 100) <
                targetUnit.calculateMissChance(
                    rangeResponseUnit,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(rangeResponseUnit.getTeam()),
                );
        } else {
            rangeResponseUnit = undefined;
        }

        // ABILITY Chakram (Zena): the disc may hit up to the attacker's stack power in TOTAL. After the
        // primary, it bounces among enemies standing apart — 1 empty cell keeps full bounce damage and 2
        // halves it — nearest first, each enemy at most once, then it returns to Zena.
        // resolveChakramTrajectory PRECOMPUTES the geometry deterministically: the red hover preview shows
        // this planned flight (a preview cannot know which way a dodge will fall), and the client replays
        // whatever survives the dodge pass below, so the disc it flies is the disc that dealt the damage.
        // Victims JOIN affectedUnits, so they resolve through the very same AOE tail as Large Caliber /
        // Area Throw (Giant's Maul, status resistance, Flesh Shield ordering, per-unit numbers).
        const plannedChakramFlight = AllAbilities.resolveChakramTrajectory(
            attackerUnit,
            targetUnit,
            unitsHolder,
            this.grid,
        );
        // A dodge ENDS the throw: the disc never touched that victim, so it never left it either and the
        // enemy behind is never reached. The rolls happen here, in flight order, because
        // resolveChakramTrajectory has to stay pure geometry for the hover preview. The primary reuses
        // the shot's own miss roll above even when there are no eligible bounces. Rerolling that packed
        // army's primary in the AOE tail could turn a dodge into a hit (or a hit into a dodge). This
        // also puts its damage and its on-hit riders on one verdict rather than two.
        const chakramFlight = attackerUnit.getAbility(AllAbilities.CHAKRAM_ABILITY_NAME)
            ? AllAbilities.resolveChakramFlightMisses(
                  plannedChakramFlight,
                  targetUnit,
                  isAttackMissed,
                  (victim) =>
                      HoCLib.getRandomInt(0, 100) <
                      attackerUnit.calculateMissChance(
                          victim,
                          FightStateManager.getInstance()
                              .getFightProperties()
                              .getAdditionalAbilityPowerPerTeam(victim.getTeam()),
                      ),
              )
            : undefined;
        const chakramTrajectory = chakramFlight?.trajectory ?? plannedChakramFlight;
        if (chakramTrajectory.hitUnits.length && affectedUnits) {
            for (const hitUnit of chakramTrajectory.hitUnits) {
                if (!affectedUnits.some((unit) => unit.getId() === hitUnit.getId())) {
                    affectedUnits.push(hitUnit);
                }
            }
            this.sceneLog.updateLog(
                `${attackerUnit.getName()} chakram bounces to ${chakramTrajectory.hitUnits
                    .map(
                        (u) =>
                            `${u.getName()}${chakramTrajectory.damageFactorByUnitId[u.getId()] === 1 ? "" : " (half)"}`,
                    )
                    .join(", ")}`,
            );
        }
        // handle attack damage
        let aoeRangeAttackResult = AllAbilities.processRangeAOEAbility(
            attackerUnit,
            affectedUnits,
            attackerUnit,
            hoverRangeAttackDivisor,
            unitsHolder,
            this.grid,
            this.sceneLog,
            this.damageStatisticHolder,
            true,
            (damageForAnimation.secondary ??= []),
            chakramTrajectory.damageFactorByUnitId,
            chakramFlight?.missByUnitId,
            damageForAnimation,
        );
        if (chakramFlight) {
            AllAbilities.recordChakramFlight(
                damageForAnimation,
                {
                    attackerId: attackerUnit.getId(),
                    primaryTargetId: targetUnit.getId(),
                    response: false,
                    hitIndex: 0,
                    missed: isAttackMissed,
                },
                chakramTrajectory,
                aoeRangeAttackResult.perUnitDamage,
            );
        }
        let attackDamageApplied = true;
        if (aoeRangeAttackResult.landed) {
            damageFromAttack = AllAbilities.processLuckyStrikeAbility(
                attackerUnit,
                aoeRangeAttackResult.maxDamage,
                this.sceneLog,

                (damageForAnimation.luckyStrikeBy ??= []),
            );
            for (const uId of aoeRangeAttackResult.unitIdsDied) {
                unitIdsDied.push(uId);
            }
            // Carry per-affected-unit damage so the client can draw a floating number on EVERY splashed
            // unit at its own position. The AOE path (Large Caliber / Area Throw) never fills the single
            // `unitPosition`/`hits` payload used for single-target hits, so without this the renderer has
            // nowhere to place the secondary units' damage.
            if (aoeRangeAttackResult.perUnitDamage.length) {
                damageForAnimation.splash = aoeRangeAttackResult.perUnitDamage.map((entry) => ({
                    ...entry,
                    position: { ...entry.position },
                }));
            }
            // The blade over the whole splash: an Area Throw is still "the ally's attack", so every unit
            // it damaged burns for its OWN share. Before this the sword sat behind a gate that skipped a
            // landed AOE entirely, so a Fireforged Gargantuan set nobody alight at all — not even the unit
            // it aimed at (owner report 2026-09-20).
            //
            // This pass owns the burn for every landed splash, aimed at a unit or not; the single-target pass
            // further down skips its sword whenever the splash landed, so no unit burns twice.
            const aoeSwordResult = AllAbilities.processFireforgedSwordOnVictims(
                attackerUnit,
                aoeRangeAttackResult.perUnitDamage.filter((entry) => !entry.missed),
                unitsHolder,
                this.sceneLog,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            attackerUnitPlusMorale += aoeSwordResult.increaseMorale;
            for (const uId of aoeSwordResult.unitIdsDied) {
                if (!unitIdsDied.includes(uId)) {
                    unitIdsDied.push(uId);
                }
            }
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                aoeSwordResult.moraleDecreaseForTheUnitTeam,
            );
        } else if (isAttackMissed) {
            this.sceneLog.updateLog(`${attackerUnit.getName()} misses 🏹 on ${targetUnit.getName()}`);
            // Dodged ranged shot (Dodge / Small Specie / Boar Saliva / Broken Aegis): flag it so the
            // client pops "MISS" over the target. render stays false — no damage number.
            damageForAnimation.missed = true;
            damageForAnimation.unitId = targetUnit.getId();
            damageForAnimation.unitPosition = targetUnit.getPosition();
            damageForAnimation.unitIsSmall = targetUnit.isSmallSize();
            initiatingSingleHits.push({
                unitId: targetUnit.getId(),
                position: { ...targetUnit.getPosition() },
                amount: 0,
                unitsDied: 0,
                missed: true,
            });
        } else {
            let abilityMultiplier = 1;
            const paralysisAttackerEffect = attackerUnit.getEffect("Paralysis");
            if (paralysisAttackerEffect) {
                abilityMultiplier *= (100 - paralysisAttackerEffect.getPower()) / 100;
            }
            damageFromAttack = AllAbilities.processLuckyStrikeAbility(
                attackerUnit,
                attackerUnit.calculateAttackDamage(
                    targetUnit,
                    PBTypes.AttackVals.RANGE,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                    hoverRangeAttackDivisor,
                    abilityMultiplier,
                    decreaseNumberOfShots,
                ),
                this.sceneLog,

                (damageForAnimation.luckyStrikeBy ??= []),
            );
            const loggedDamage = targetUnit.willAbsorbIncomingHit(attackerUnit) ? 0 : damageFromAttack;
            this.sceneLog.updateLog(
                `${attackerUnit.getName()} 🏹 ${targetUnit.getName()} (${loggedDamage})` +
                    HoCLib.killTag(targetUnit.calculatePossibleLosses(loggedDamage)),
            );
            attackDamageApplied = false;
        }
        // Flesh Shield may reduce the base hit below, but Petrifying Gaze remains attached to the unit
        // this shot landed on and therefore uses the complete pre-redirection impact.
        const petrifyingGazeAttackDamage = damageFromAttack;

        // handle response damage
        let aoeRangeResponseResult: AllAbilities.IAOERangeAttackResult | undefined = undefined;
        let targetUnitPlusMorale = 0;
        let rangeResponseFleshShieldAbsorb: AllAbilities.IFleshShieldResult | undefined = undefined;

        const increaseUnitMorale = (unitToIncreaseMoraleTo: Unit, increaseMoraleBy: number): void => {
            unitToIncreaseMoraleTo.increaseMorale(
                increaseMoraleBy,
                FightStateManager.getInstance()
                    .getFightProperties()
                    .getAdditionalMoralePerTeam(unitToIncreaseMoraleTo.getTeam()),
            );
        };

        // An area volley (Area Throw, Large Caliber, Chakram) has already landed on the target: a stack it wiped
        // out has nobody left to shoot back. (A single shot's damage lands after the counter-shot.)
        if (rangeResponseUnit && targetUnit.isDead()) {
            rangeResponseUnit = undefined;
        }
        if (rangeResponseUnit) {
            // The counter-shot is its own arrow down its own line, so a responding Monk cleanses the allies
            // IT flies past (same rule as the initiating shot above).
            this.recordAbsolvingArrow(targetUnit, attackerUnit.getPosition(), unitsHolder, damageForAnimation, true);
            animationData.push({
                fromPosition: targetUnit.getPosition(),
                toPosition: attackerUnit.getPosition(),
                affectedUnit: rangeResponseUnit,
            });
        }

        if (rangeResponseUnit && rangeResponseUnits) {
            // ABILITY Chakram (Zena) on the RESPONSE: a counter-throw behaves EXACTLY like the initiating one —
            // same stack-power total-target cap, separation chain, ally exclusion and Angel stop, with the
            // RESPONDER as the attacker and its shooter as the primary victim.
            const plannedResponseChakramFlight = AllAbilities.resolveChakramTrajectory(
                targetUnit,
                rangeResponseUnit,
                unitsHolder,
                this.grid,
            );
            // Dodges end the counter-throw exactly as they end the initiating one, and its primary
            // likewise reuses the counter-shot's own miss roll, including when no bounce is eligible.
            const responseChakramFlight = targetUnit.getAbility(AllAbilities.CHAKRAM_ABILITY_NAME)
                ? AllAbilities.resolveChakramFlightMisses(
                      plannedResponseChakramFlight,
                      rangeResponseUnit,
                      isResponseMissed,
                      (victim) =>
                          HoCLib.getRandomInt(0, 100) <
                          targetUnit.calculateMissChance(
                              victim,
                              FightStateManager.getInstance()
                                  .getFightProperties()
                                  .getAdditionalAbilityPowerPerTeam(victim.getTeam()),
                          ),
                  )
                : undefined;
            responseChakramResolved = !!responseChakramFlight;
            const responseChakramTrajectory = responseChakramFlight?.trajectory ?? plannedResponseChakramFlight;
            if (responseChakramTrajectory.hitUnits.length) {
                for (const hitUnit of responseChakramTrajectory.hitUnits) {
                    if (!rangeResponseUnits.some((unit) => unit.getId() === hitUnit.getId())) {
                        rangeResponseUnits.push(hitUnit);
                    }
                }
                this.sceneLog.updateLog(
                    `${targetUnit.getName()} chakram bounces to ${responseChakramTrajectory.hitUnits
                        .map(
                            (u) =>
                                `${u.getName()}${
                                    responseChakramTrajectory.damageFactorByUnitId[u.getId()] === 1 ? "" : " (half)"
                                }`,
                        )
                        .join(", ")}`,
                );
            }
            aoeRangeResponseResult = AllAbilities.processRangeAOEAbility(
                targetUnit,
                rangeResponseUnits,
                // The unit whose turn it is: a counter-volley's effects on the attacker get the extra lap.
                attackerUnit,
                rangeResponseAttackDivisor,
                unitsHolder,
                this.grid,
                this.sceneLog,
                this.damageStatisticHolder,
                false,
                (damageForAnimation.secondary ??= []),
                responseChakramTrajectory.damageFactorByUnitId,
                responseChakramFlight?.missByUnitId,
                damageForAnimation,
            );
            if (responseChakramFlight) {
                AllAbilities.recordChakramFlight(
                    damageForAnimation,
                    {
                        attackerId: targetUnit.getId(),
                        primaryTargetId: rangeResponseUnit.getId(),
                        response: true,
                        hitIndex: 0,
                        missed: isResponseMissed,
                    },
                    responseChakramTrajectory,
                    aoeRangeResponseResult.perUnitDamage,
                );
            }
            if (aoeRangeResponseResult.landed) {
                splashResponseHits = aoeRangeResponseResult.perUnitDamage.map((entry) => ({
                    ...entry,
                    position: { ...entry.position },
                }));
                damageFromResponse = AllAbilities.processLuckyStrikeAbility(
                    targetUnit,
                    aoeRangeResponseResult.maxDamage,
                    this.sceneLog,

                    (damageForAnimation.luckyStrikeBy ??= []),
                );
                for (const uId of aoeRangeResponseResult.unitIdsDied) {
                    unitIdsDied.push(uId);
                }
                // The responder's own blade over its counter-volley's splash, for the same reason the
                // attacking volley burns: the card says "the ally's attacks", and this is one.
                const aoeResponseSwordResult = AllAbilities.processFireforgedSwordOnVictims(
                    targetUnit,
                    aoeRangeResponseResult.perUnitDamage.filter((entry) => !entry.missed),
                    unitsHolder,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                targetUnitPlusMorale += aoeResponseSwordResult.increaseMorale;
                for (const uId of aoeResponseSwordResult.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    aoeResponseSwordResult.moraleDecreaseForTheUnitTeam,
                );
            } else if (isResponseMissed) {
                this.sceneLog.updateLog(`${targetUnit.getName()} misses 🏹 resp on ${rangeResponseUnit.getName()}`);
                damageForAnimation.missedResponse = {
                    unitId: rangeResponseUnit.getId(),
                    position: { ...rangeResponseUnit.getPosition() },
                };
            } else {
                let abilityMultiplier = 1;
                const paralysisTargetUnitEffect = targetUnit.getEffect("Paralysis");
                if (paralysisTargetUnitEffect) {
                    abilityMultiplier *= (100 - paralysisTargetUnitEffect.getPower()) / 100;
                }

                damageFromResponse = AllAbilities.processLuckyStrikeAbility(
                    targetUnit,
                    targetUnit.calculateAttackDamage(
                        rangeResponseUnit,
                        PBTypes.AttackVals.RANGE,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
                        rangeResponseAttackDivisor,
                        abilityMultiplier,
                    ),
                    this.sceneLog,

                    (damageForAnimation.luckyStrikeBy ??= []),
                );
                petrifyingGazeResponseDamage = damageFromResponse;

                rangeResponseFleshShieldAbsorb = AllAbilities.processFleshShieldAura(
                    targetUnit,
                    rangeResponseUnit,
                    damageFromResponse,
                    true,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                damageFromResponse = rangeResponseFleshShieldAbsorb.remainingDamage;
                targetUnitPlusMorale += rangeResponseFleshShieldAbsorb.increaseMorale;
                for (const uId of rangeResponseFleshShieldAbsorb.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }

                this.sceneLog.updateLog(
                    `${targetUnit.getName()} resp ${rangeResponseUnit.getName()} (${damageFromResponse})` +
                        HoCLib.killTag(rangeResponseUnit.calculatePossibleLosses(damageFromResponse)),
                );

                rangeResponseAbsorbed = damageFromResponse > 0 && rangeResponseUnit.willAbsorbIncomingHit(targetUnit);
                // response damage
                this.damageStatisticHolder.add({
                    unitName: targetUnit.getName(),
                    damage: rangeResponseUnit.applyDamage(
                        damageFromResponse,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getBreakChancePerTeam(targetUnit.getTeam()),
                        this.sceneLog,
                        // Extending (and re-rolling an active Break) is for the unit whose turn it is, like a
                        // Stun; a counter-shot that hits a bystander on the return line breaks it normally.
                        rangeResponseUnit.getId() === attackerUnit.getId(),
                        targetUnit,
                    ),
                    team: targetUnit.getTeam(),
                    lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                });
                // The counter-shot's fire is not the shot. A Water Shield can swallow the arrow and still burn.
                const rangeResponseSwordResult = AllAbilities.processFireforgedSwordAbility(
                    targetUnit,
                    rangeResponseUnit,
                    damageFromResponse,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                targetUnitPlusMorale += rangeResponseSwordResult.increaseMorale;
                for (const uId of rangeResponseSwordResult.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    rangeResponseSwordResult.moraleDecreaseForTheUnitTeam,
                );
                if (!rangeResponseAbsorbed) {
                    const pegasusLightEffect = rangeResponseUnit.getEffect("Pegasus Light");
                    if (pegasusLightEffect) {
                        targetUnitPlusMorale += pegasusLightEffect.getPower();
                    }
                    // A counter-shot is a hit like any other: the responder's poison aura applies with the
                    // roles swapped, exactly as it does on its own turn. Same fix as the melee response path.
                    AllAbilities.processPoisonAuraAbility(
                        targetUnit,
                        rangeResponseUnit,
                        damageFromResponse,
                        this.sceneLog,
                    );
                    AllAbilities.processPredatoryAssimilationPoison(
                        targetUnit,
                        rangeResponseUnit,
                        damageFromResponse,
                        this.sceneLog,
                    );
                }
            }

            AllAbilities.processOneInTheFieldAbility(targetUnit);
        }

        // AOE `landed` means the routing tail handled the volley, including an all-MISS Chakram.
        // Assimilation belongs to the direct primary hit, never a missed disc or its bounce victims.
        if (rangeResponseUnit && (!isResponseMissed || (!responseChakramResolved && aoeRangeResponseResult?.landed))) {
            responseAssimilationTarget = rangeResponseUnit;
        }

        if (rangeResponseFleshShieldAbsorb) {
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                rangeResponseFleshShieldAbsorb.moraleDecreaseForTheUnitTeam,
            );
        }

        // A landed on-hit effect (notably Petrifying Gaze) can kill the primary target after the base-hit
        // death check. Keep this collector idempotent because several response-death paths return early and
        // Double Shot can reach the same bookkeeping later; a death must grant morale and be reported once.
        const recordPrimaryTargetDeath = (): boolean => {
            if (!targetUnit.isDead()) {
                return false;
            }
            if (!unitIdsDied.includes(targetUnit.getId())) {
                this.sceneLog.updateLog(`${targetUnit.getName()} died`);
                unitIdsDied.push(targetUnit.getId());
                attackerUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
                this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                    [`${targetUnit.getName()}:${targetUnit.getTeam()}`]: HoCConstants.MORALE_CHANGE_FOR_KILL,
                });
            }
            return true;
        };

        let switchTargetUnit = false;
        // Water Shield: captured BEFORE the damage lands (applyDamage consumes the shield). An absorbed
        // shot applies nothing — the on-hit rider block below is skipped exactly like a missed shot.
        let rangeAttackAbsorbed = false;
        if (!aoeRangeAttackResult?.landed || !isAOE) {
            if (!attackDamageApplied) {
                const fleshShieldAbsorb = AllAbilities.processFleshShieldAura(
                    attackerUnit,
                    targetUnit,
                    damageFromAttack,
                    true,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                damageFromAttack = fleshShieldAbsorb.remainingDamage;
                attackerUnitPlusMorale += fleshShieldAbsorb.increaseMorale;
                for (const uId of fleshShieldAbsorb.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    fleshShieldAbsorb.moraleDecreaseForTheUnitTeam,
                );
                damageForAnimation.render = true;
                damageForAnimation.amount = damageFromAttack;
                damageForAnimation.hits = []; // Initialize hits as an array of objects
                const initialAmountAlive = targetUnit.getAmountAlive();
                rangeAttackAbsorbed = damageFromAttack > 0 && targetUnit.willAbsorbIncomingHit(attackerUnit);
                // attack damage
                const damageDealt = targetUnit.applyDamage(
                    damageFromAttack,
                    FightStateManager.getInstance().getFightProperties().getBreakChancePerTeam(attackerUnit.getTeam()),
                    this.sceneLog,
                    false,
                    attackerUnit,
                );
                const currentAmount = targetUnit.getAmountAlive();
                damageForAnimation.hits.push({
                    amount: damageDealt,
                    unitsDied: Math.max(0, initialAmountAlive - currentAmount),
                }); // Initialize hits with first shot
                initiatingSingleHits.push({
                    unitId: targetUnit.getId(),
                    position: { ...targetUnit.getPosition() },
                    amount: damageDealt,
                    unitsDied: Math.max(0, initialAmountAlive - currentAmount),
                });
                damageForAnimation.unitPosition = targetUnit.getPosition();
                damageForAnimation.unitIsSmall = targetUnit.isSmallSize();
                damageForAnimation.unitId = targetUnit.getId();

                this.damageStatisticHolder.add({
                    unitName: attackerUnit.getName(),
                    damage: damageDealt,
                    team: attackerUnit.getTeam(),
                    lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                });
                if (!rangeAttackAbsorbed) {
                    const pegasusLightEffect = targetUnit.getEffect("Pegasus Light");
                    if (pegasusLightEffect) {
                        attackerUnitPlusMorale += pegasusLightEffect.getPower();
                    }
                }
            }

            if (!isAttackMissed && !rangeAttackAbsorbed && !aoeRangeAttackResult?.landed) {
                AllAbilities.processGravechainAbility(
                    attackerUnit,
                    targetUnit,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    attackerUnit,
                    undefined,
                    damageForAnimation,
                );
            }
            // The burn is fire, so a shield that ate the shot still catches fire. A landed splash already
            // burned every unit it damaged, this one included.
            if (!targetUnit.isDead() && !isAttackMissed && !aoeRangeAttackResult?.landed) {
                const rangedFireforgedSwordResult = AllAbilities.processFireforgedSwordAbility(
                    attackerUnit,
                    targetUnit,
                    damageFromAttack,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                for (const uId of rangedFireforgedSwordResult.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    rangedFireforgedSwordResult.moraleDecreaseForTheUnitTeam,
                );
            }
            if (!targetUnit.isDead() && !isAttackMissed && !rangeAttackAbsorbed) {
                // On-hit effects only land when the shot itself did: a dodged/missed shot (Dodge /
                // Small Specie / Boar Saliva) must not stun/petrify/etc. — mirrors the melee path,
                // which gates this same block on !isAttackMissed (bug: an Orc could miss a Scavenger
                // and still Stun it). A Water-Shield-absorbed shot is treated the same as a miss.
                //
                // A landed splash (an Area Throw / Large Caliber / Chakram aimed at this unit) already burned
                // every unit it damaged and rolled Stun, Freeze, Rime Charm and Spit Ball on each of them, the
                // aimed unit included — rolling them here too gave the aimed unit a second chance at each.
                const splashLanded = !!aoeRangeAttackResult?.landed;
                if (!splashLanded) {
                    AllAbilities.processDeepWoundsAbility(
                        attackerUnit,
                        targetUnit,
                        attackerUnit,
                        this.sceneLog,
                        damageForAnimation,
                    );
                    AllAbilities.processStunAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                }
                AllAbilities.processStunAuraOnHit(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                if (!splashLanded) {
                    AllAbilities.processFreezeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                    AllAbilities.processRimeCharmAbility(attackerUnit, targetUnit, this.sceneLog, attackerUnit);
                }
                // Area Throw / Large Caliber already resolved Gaze for every struck unit in the AOE
                // processor. Keep the outer primary on-hit pass for its other effects, but do not petrify
                // the unit-targeted primary a second time.
                if (!aoeRangeAttackResult?.landed) {
                    AllAbilities.processPetrifyingGazeAbility(
                        attackerUnit,
                        targetUnit,
                        petrifyingGazeAttackDamage,
                        this.sceneLog,
                        this.damageStatisticHolder,
                        (damageForAnimation.secondary ??= []),
                        hoverRangeAttackDivisor,
                    );
                }
                if (!splashLanded) {
                    AllAbilities.processSpitBallAbility(
                        attackerUnit,
                        targetUnit,
                        attackerUnit,
                        unitsHolder,
                        this.grid,
                        this.sceneLog,
                    );
                }
                AllAbilities.processHamstringAbility(
                    attackerUnit,
                    targetUnit,
                    attackerUnit,
                    unitsHolder,
                    this.grid,
                    this.sceneLog,
                );
                AllAbilities.processPoisonAuraAbility(attackerUnit, targetUnit, damageFromAttack, this.sceneLog);
                AllAbilities.processPredatoryAssimilationPoison(
                    attackerUnit,
                    targetUnit,
                    damageFromAttack,
                    this.sceneLog,
                );
                // A landed shot copies one active buff; the target keeps the original.
                if (!splashLanded) {
                    AllAbilities.processBorrowedGraceAbility(
                        attackerUnit,
                        targetUnit,
                        this.sceneLog,
                        attackerUnit,
                        damageForAnimation,
                    );
                }
            }
            if (recordPrimaryTargetDeath()) {
                switchTargetUnit = true;
            }
        }

        if (!isAttackMissed || (!chakramFlight && aoeRangeAttackResult?.landed)) {
            primaryAssimilationLanded = true;
        }

        if (rangeResponseUnit) {
            if (!aoeRangeResponseResult?.landed && !isResponseMissed && !rangeResponseAbsorbed) {
                AllAbilities.processGravechainAbility(
                    targetUnit,
                    rangeResponseUnit,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    attackerUnit,
                    undefined,
                    damageForAnimation,
                );
            }
            if (aoeRangeResponseResult?.landed) {
                if (rangeResponseUnit.isDead() && attackerUnit.getId() === rangeResponseUnit.getId()) {
                    unitIdsDied.push(rangeResponseUnit.getId());
                    increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                    increaseUnitMorale(targetUnit, targetUnitPlusMorale);
                    unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                    finalizeRangeAttack();
                    return { completed: true, unitIdsDied, animationData, abilityStolen };
                }
            } else {
                if (rangeResponseUnit.isDead()) {
                    if (!unitIdsDied.includes(rangeResponseUnit.getId())) {
                        this.sceneLog.updateLog(`${rangeResponseUnit.getName()} died`);
                        unitIdsDied.push(rangeResponseUnit.getId());
                        this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                            [`${rangeResponseUnit.getName()}:${rangeResponseUnit.getTeam()}`]:
                                HoCConstants.MORALE_CHANGE_FOR_KILL,
                        });
                        if (!targetUnit.isDead()) {
                            targetUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
                        }
                    }

                    if (attackerUnit.getId() === rangeResponseUnit.getId()) {
                        increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                        increaseUnitMorale(targetUnit, targetUnitPlusMorale);
                        unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                        finalizeRangeAttack();
                        return { completed: true, unitIdsDied, animationData, abilityStolen };
                    }
                } else if (!isResponseMissed && !rangeResponseAbsorbed) {
                    // Same rule for the return shot: a dodged/missed counter lands no on-hit effects
                    // (mirrors the melee response path's isResponseMissed gate). A counter absorbed by
                    // the victim's Water Shield lands none either.
                    AllAbilities.processDeepWoundsAbility(
                        targetUnit,
                        rangeResponseUnit,
                        attackerUnit,
                        this.sceneLog,
                        damageForAnimation,
                    );
                    AllAbilities.processStunAbility(targetUnit, rangeResponseUnit, attackerUnit, this.sceneLog);
                    AllAbilities.processStunAuraOnHit(targetUnit, rangeResponseUnit, attackerUnit, this.sceneLog);
                    AllAbilities.processFreezeAbility(targetUnit, rangeResponseUnit, attackerUnit, this.sceneLog);
                    AllAbilities.processRimeCharmAbility(targetUnit, rangeResponseUnit, this.sceneLog, attackerUnit);
                    AllAbilities.processPetrifyingGazeAbility(
                        targetUnit,
                        rangeResponseUnit,
                        petrifyingGazeResponseDamage,
                        this.sceneLog,
                        this.damageStatisticHolder,
                        (damageForAnimation.secondary ??= []),
                        rangeResponseAttackDivisor,
                    );
                    AllAbilities.processSpitBallAbility(
                        targetUnit,
                        rangeResponseUnit,
                        attackerUnit,
                        unitsHolder,
                        this.grid,
                        this.sceneLog,
                    );
                    // A Monk that shoots BACK copies just the same — the copy rides the landed shot, not
                    // the initiative (mirrors Predatory Assimilation's response branch).
                    AllAbilities.processBorrowedGraceAbility(
                        targetUnit,
                        rangeResponseUnit,
                        this.sceneLog,
                        attackerUnit,
                        damageForAnimation,
                    );
                    if (rangeResponseUnit.isDead()) {
                        if (!unitIdsDied.includes(rangeResponseUnit.getId())) {
                            this.sceneLog.updateLog(`${rangeResponseUnit.getName()} died`);
                            unitIdsDied.push(rangeResponseUnit.getId());
                            this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                                [`${rangeResponseUnit.getName()}:${rangeResponseUnit.getTeam()}`]:
                                    HoCConstants.MORALE_CHANGE_FOR_KILL,
                            });
                            if (!targetUnit.isDead()) {
                                targetUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
                            }
                        }
                        if (attackerUnit.getId() === rangeResponseUnit.getId()) {
                            increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                            increaseUnitMorale(targetUnit, targetUnitPlusMorale);
                            unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                            finalizeRangeAttack();
                            return { completed: true, unitIdsDied, animationData, abilityStolen };
                        }
                    }
                }
            }
        }

        unitsHolder.refreshStackPowerForAllUnits();

        if (switchTargetUnit) {
            while (targetUnitUndex < targetUnits.length) {
                affectedUnits = targetUnits.at(targetUnitUndex);
                if (!affectedUnits?.length) {
                    break;
                }

                let allDead = true;
                for (const au of affectedUnits) {
                    if (!au.isDead()) {
                        allDead = false;
                        break;
                    }
                }
                if (!allDead) {
                    break;
                }
                targetUnitUndex++;
            }

            if (!affectedUnits?.length) {
                increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                increaseUnitMorale(targetUnit, targetUnitPlusMorale);
                unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                finalizeRangeAttack();
                return { completed: true, unitIdsDied, animationData, abilityStolen };
            }

            const previousTargetUnit = targetUnit;
            targetUnit = affectedUnits[0];

            if (previousTargetUnit !== targetUnit) {
                // last chance to increase morale as we just switched target unit
                increaseUnitMorale(targetUnit, targetUnitPlusMorale);
            }

            if (
                !targetUnit ||
                targetUnit.getTeam() === attackerUnit.getTeam() ||
                targetUnit.isDead() ||
                (attackerUnit.hasStatusApplied("Cowardice") &&
                    attackerUnit.getCumulativeHp() < targetUnit.getCumulativeHp())
            ) {
                if (targetUnit.isDead() && !unitIdsDied.includes(targetUnit.getId())) {
                    unitIdsDied.push(targetUnit.getId());
                }
                increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                finalizeRangeAttack();
                return { completed: true, unitIdsDied, animationData, abilityStolen };
            }
            hoverRangeAttackDivisor = hoverRangeAttackDivisors.at(targetUnitUndex);
            if (!hoverRangeAttackDivisor) {
                increaseUnitMorale(attackerUnit, attackerUnitPlusMorale);
                unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
                finalizeRangeAttack();
                return { completed: true, unitIdsDied, animationData, abilityStolen };
            }
        }

        // Second attack (Double Shot)
        // Capture health state before second shot to calculate units died
        const preSecondShotAmount = targetUnit.getAmountAlive();
        const preSecondShotHp = targetUnit.getCumulativeHp();
        const secondShotPosition = { ...targetUnit.getPosition() };

        const secondShotResult = suppressDoubleShot
            ? {
                  applied: false,
                  damage: 0,
                  moraleDecreaseForTheUnitTeam: {},
                  animationData: [],
                  unitIdsDied: [],
                  aoeRangeAttackLanded: false,
                  waterShieldAbsorbed: false,
                  petrifyingGazeDamage: 0,
                  moraleIncrease: 0,
                  perUnitDamage: [],
              }
            : AllAbilities.processDoubleShotAbility(
                  attackerUnit,
                  targetUnit,
                  affectedUnits,
                  this.sceneLog,
                  unitsHolder,
                  this.grid,
                  hoverRangeAttackDivisor,
                  hoverRangeAttackPosition,
                  damageForAnimation,
                  this.damageStatisticHolder,
                  isAOE,
                  chakramTrajectory.damageFactorByUnitId,
              );
        this.updateMoraleDecreaseForTheUnitTeam(
            moraleDecreaseForTheUnitTeam,
            secondShotResult.moraleDecreaseForTheUnitTeam,
        );

        if (!secondShotResult.aoeRangeAttackLanded && secondShotResult.animationData.length) {
            initiatingSingleHits.push({
                unitId: targetUnit.getId(),
                position: secondShotPosition,
                amount: Math.max(0, preSecondShotHp - targetUnit.getCumulativeHp()),
                unitsDied: Math.max(0, preSecondShotAmount - targetUnit.getAmountAlive()),
                ...(!secondShotResult.applied ? { missed: true } : {}),
            });
        }

        if (secondShotResult.applied && secondShotResult.damage > 0 && damageForAnimation.hits) {
            const currentAmount = targetUnit.getAmountAlive();
            const unitsDied = Math.max(0, preSecondShotAmount - currentAmount);

            damageForAnimation.hits.push({
                amount: Math.max(0, preSecondShotHp - targetUnit.getCumulativeHp()),
                unitsDied: unitsDied,
            });
            damageForAnimation.unitId = targetUnit.getId();
        }

        for (const ad of secondShotResult.animationData) {
            animationData.push(ad);
        }

        for (const uId of secondShotResult.unitIdsDied) {
            unitIdsDied.push(uId);
        }

        // An area second volley (Double Throw, a Crafted Double Shot on an area shooter) is a second attack on
        // everything it caught, so the blade burns each of those units again on this volley's own damage — as
        // it does the first volley's splash and a single-target second shot. Nothing burned on it before.
        if (secondShotResult.aoeRangeAttackLanded) {
            const secondVolleySwordResult = AllAbilities.processFireforgedSwordOnVictims(
                attackerUnit,
                secondShotResult.perUnitDamage.filter((entry) => !entry.missed),
                unitsHolder,
                this.sceneLog,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            attackerUnitPlusMorale += secondVolleySwordResult.increaseMorale;
            for (const uId of secondVolleySwordResult.unitIdsDied) {
                if (!unitIdsDied.includes(uId)) {
                    unitIdsDied.push(uId);
                }
            }
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                secondVolleySwordResult.moraleDecreaseForTheUnitTeam,
            );
        }

        if (!secondShotResult.aoeRangeAttackLanded) {
            if (secondShotResult.applied && !secondShotResult.waterShieldAbsorbed) {
                AllAbilities.processGravechainAbility(
                    attackerUnit,
                    targetUnit,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    attackerUnit,
                    undefined,
                    damageForAnimation,
                    1,
                );
            }
            if (!targetUnit.isDead() && secondShotResult.applied) {
                // The second shot's fire still lands when a Water Shield ate the arrow.
                const secondShotSwordResult = AllAbilities.processFireforgedSwordAbility(
                    attackerUnit,
                    targetUnit,
                    secondShotResult.damage,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                attackerUnitPlusMorale += secondShotSwordResult.increaseMorale;
                for (const uId of secondShotSwordResult.unitIdsDied) {
                    if (!unitIdsDied.includes(uId)) {
                        unitIdsDied.push(uId);
                    }
                }
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    secondShotSwordResult.moraleDecreaseForTheUnitTeam,
                );
            }
            if (!targetUnit.isDead() && secondShotResult.applied && !secondShotResult.waterShieldAbsorbed) {
                AllAbilities.processDeepWoundsAbility(
                    attackerUnit,
                    targetUnit,
                    attackerUnit,
                    this.sceneLog,
                    damageForAnimation,
                );
                AllAbilities.processStunAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processStunAuraOnHit(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processFreezeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                // Rime Charm rolls on every hit your units land — the second arrow included.
                AllAbilities.processRimeCharmAbility(attackerUnit, targetUnit, this.sceneLog, attackerUnit);
                AllAbilities.processPetrifyingGazeAbility(
                    attackerUnit,
                    targetUnit,
                    secondShotResult.petrifyingGazeDamage,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                    hoverRangeAttackDivisor,
                );
                AllAbilities.processSpitBallAbility(
                    attackerUnit,
                    targetUnit,
                    attackerUnit,
                    unitsHolder,
                    this.grid,
                    this.sceneLog,
                );
                AllAbilities.processPoisonAuraAbility(attackerUnit, targetUnit, secondShotResult.damage, this.sceneLog);
                // A second shot is an extra hit. Venom Cloud poisons it; Predatory Assimilation does not.
                AllAbilities.processBorrowedGraceAbility(
                    attackerUnit,
                    targetUnit,
                    this.sceneLog,
                    attackerUnit,
                    damageForAnimation,
                    1,
                );
            }
            recordPrimaryTargetDeath();
        }

        attackerUnit.increaseMorale(
            attackerUnitPlusMorale + secondShotResult.moraleIncrease,
            FightStateManager.getInstance().getFightProperties().getAdditionalMoralePerTeam(attackerUnit.getTeam()),
        );
        unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);

        finalizeRangeAttack();
        unitsHolder.refreshStackPowerForAllUnits();

        return { completed: true, unitIdsDied, animationData, abilityStolen };
    }
    public handleMeleeAttack(
        unitsHolder: UnitsHolder,
        moveHandler: MoveHandler,
        damageForAnimation: IVisibleDamage,
        currentActiveKnownPaths?: Map<number, IWeightedRoute[]>,
        attackerUnit?: Unit,
        targetUnit?: Unit,
        attackFromCell?: HoCMath.XY,
    ): IAttackResult {
        const animationData: IAnimationData[] = [];
        const unitIdsDied: string[] = [];
        const abilityStolen: AllAbilities.IAbilityStolen[] = [];

        const updateUnitsDied = (updateBy: string[]): void => {
            for (const s of updateBy) {
                unitIdsDied.push(s);
            }
        };

        if (
            !attackerUnit ||
            attackerUnit.isDead() ||
            !targetUnit ||
            targetUnit.isDead() ||
            !attackFromCell ||
            (attackerUnit.getAttackTypeSelection() !== PBTypes.AttackVals.MELEE &&
                attackerUnit.getAttackTypeSelection() !== PBTypes.AttackVals.MELEE_MAGIC) ||
            attackerUnit.hasAbilityActive("No Melee") ||
            attackerUnit.getTeam() === targetUnit.getTeam() ||
            (attackerUnit.hasStatusApplied("Cowardice") &&
                attackerUnit.getCumulativeHp() < targetUnit.getCumulativeHp())
        ) {
            return { completed: false, unitIdsDied, animationData };
        }

        // check if unit is forced to attack certain enemy only
        // if so, check if the forced target is still alive
        const forcedTargetUnitId = attackerUnit.getTarget();
        const forcedTargetUnit = unitsHolder.getAllUnits().get(forcedTargetUnitId);
        if (
            forcedTargetUnit &&
            !forcedTargetUnit.isDead() &&
            forcedTargetUnitId &&
            forcedTargetUnitId !== targetUnit.getId()
        ) {
            return { completed: false, unitIdsDied, animationData };
        }

        // ...and the inverse: Terrifying Gaze bars this one enemy while leaving every other target open.
        if (attackerUnit.cannotAttackUnitId(targetUnit.getId())) {
            return { completed: false, unitIdsDied, animationData };
        }

        if (targetUnit && targetUnit.hasBuffActive("Hidden")) {
            return { completed: false, unitIdsDied, animationData };
        }

        // The attacker's ANCHOR, not "the cell under its centre". `position` is the footprint's centre, and
        // the two coincide for every side up to 2 — for a 2x1 / 1x2 only because the centre lands exactly on
        // a cell boundary and `floor` breaks the tie towards the anchor. A body 3 deep centres on its MIDDLE
        // cell, and `stationaryAttack` below compares this against an anchor, so a stand-still strike stopped
        // being recognised as one and was refused as attack_not_available.
        const currentCell = attackerUnit.getBaseCell();

        // Every cell the attacker's body would cover if it struck from `attackFromCell`. That cell is the
        // footprint's ANCHOR — its top-right corner — so the body reaches back towards -x and -y, which is
        // what the three hand-written neighbours here spelled out for a 2x2. The shared expansion returns
        // those same four cells in that same order, and the anchor alone for a 1x1; a rectangle finally gets
        // its real body instead of an assumed square one, which decides both the adjacency test below and
        // which ground the attacker has to be able to stand on.
        const attackFromCells = attackerUnit.getFootprintCellsForAnchor(attackFromCell);

        if (!this.grid.areCellsAdjacent(attackFromCells, targetUnit.getCells())) {
            return { completed: false, unitIdsDied, animationData };
        }

        const stationaryAttack = currentCell.x === attackFromCell.x && currentCell.y === attackFromCell.y;

        if (!stationaryAttack && !attackerUnit.canMove()) {
            return { completed: false, unitIdsDied, animationData };
        }

        let attackerUnitPlusMorale = 0;
        let targetUnitPlusMorale = 0;
        const moraleDecreaseForTheUnitTeam: Record<string, number> = {};

        // Captured BEFORE the attack's own move below: the wall charges the body cells this walk ENTERS, and
        // neither the starting body nor its anchor can be read back once the attacker has been relocated.
        const startCellsBeforeAttackMove = attackerUnit.getCells();
        const startBaseCellBeforeAttackMove = attackerUnit.getBaseCell();

        if (attackerUnit.isSmallSize()) {
            const attackFromCells = [attackFromCell];
            if (
                (this.grid.areAllCellsEmpty(attackFromCells, attackerUnit.getId()) ||
                    this.grid.canOccupyCells(
                        attackFromCells,
                        attackerUnit.canTraverseLava(),
                        attackerUnit.hasAbilityActive("Made of Water"),
                        attackerUnit.getId(),
                    )) &&
                (stationaryAttack || currentActiveKnownPaths?.get((attackFromCell.x << 4) | attackFromCell.y)?.length)
            ) {
                const position = GridMath.getPositionForCell(
                    attackFromCell,
                    this.gridSettings.getMinX(),
                    this.gridSettings.getStep(),
                    this.gridSettings.getHalfStep(),
                );

                const moveInitiated =
                    stationaryAttack ||
                    moveHandler.applyMoveModifiers(
                        attackFromCell,
                        attackerUnit,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                        currentActiveKnownPaths,
                    );
                if (!moveInitiated) {
                    return { completed: false, unitIdsDied, animationData };
                }

                const occupied =
                    stationaryAttack ||
                    this.grid.occupyCell(
                        attackFromCell,
                        attackerUnit.getId(),
                        attackerUnit.getTeam(),
                        attackerUnit.getAttackRange(),
                        attackerUnit.canTraverseLava(),
                        attackerUnit.hasAbilityActive("Made of Water"),
                    );
                if (!occupied) {
                    return { completed: false, unitIdsDied, animationData };
                }
                attackerUnit.setPosition(position.x, position.y, false);

                animationData.push({
                    toPosition: attackerUnit.getPosition(),
                    affectedUnit: attackerUnit,
                    bodyUnit: attackerUnit,
                });
            } else {
                return { completed: false, unitIdsDied, animationData };
            }
        } else {
            // Where the body ends up when it steps onto the attack-from anchor, and which cells it then
            // covers. `position` is the footprint's geometric CENTRE, which for a 2x2 is verbatim the legacy
            // arithmetic this replaces (the anchor cell's centre, minus half a step on each axis) and for a
            // 1x1 the cell centre itself; the cell list likewise keeps the shipped shapes' exact cells and
            // ORDER, since those are the fast paths inside the shared helpers. The hardcoded half-step
            // shifted a rectangle by half a cell on the axis it is only ONE cell wide, so its body landed
            // off the grid lines and its cells no longer matched what had just been occupied.
            const footprintWidth = attackerUnit.getFootprintWidth();
            const footprintHeight = attackerUnit.getFootprintHeight();
            const position = GridMath.getPositionForFootprintAnchor(
                this.gridSettings,
                attackFromCell,
                footprintWidth,
                footprintHeight,
            );
            const cells = GridMath.getFootprintCellsForPosition(
                this.gridSettings,
                position,
                footprintWidth,
                footprintHeight,
            );
            if (
                (this.grid.areAllCellsEmpty(cells, attackerUnit.getId()) ||
                    this.grid.canOccupyCells(
                        attackFromCells,
                        attackerUnit.canTraverseLava(),
                        attackerUnit.hasAbilityActive("Made of Water"),
                        attackerUnit.getId(),
                    )) &&
                (stationaryAttack || currentActiveKnownPaths?.get((attackFromCell.x << 4) | attackFromCell.y)?.length)
            ) {
                const moveInitiated =
                    stationaryAttack ||
                    moveHandler.applyMoveModifiers(
                        attackFromCell,
                        attackerUnit,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                        currentActiveKnownPaths,
                    );
                if (!moveInitiated) {
                    return { completed: false, unitIdsDied, animationData };
                }

                const occupied =
                    stationaryAttack ||
                    this.grid.occupyCells(
                        cells,
                        attackerUnit.getId(),
                        attackerUnit.getTeam(),
                        attackerUnit.getAttackRange(),
                        attackerUnit.canTraverseLava(),
                        attackerUnit.hasAbilityActive("Made of Water"),
                    );
                if (!occupied) {
                    return { completed: false, unitIdsDied, animationData };
                }
                attackerUnit.setPosition(position.x, position.y, false);

                animationData.push({
                    toPosition: attackerUnit.getPosition(),
                    affectedUnit: attackerUnit,
                    bodyUnit: attackerUnit,
                });
            } else {
                return { completed: false, unitIdsDied, animationData };
            }
        }

        const dispelledSmokeCells = dispelSmokeOnOccupiedCells(
            FightStateManager.getInstance().getFightProperties().getSmokeClouds(),
            this.grid,
            attackerUnit.getId(),
            attackFromCells,
        );

        // The walk in burns before the blow: a stack that dies in the flames never gets to strike.
        const fireWallBurn = stationaryAttack
            ? undefined
            : this.burnAttackerOnFireWalls(
                  attackerUnit,
                  attackFromCell,
                  startCellsBeforeAttackMove,
                  startBaseCellBeforeAttackMove,
                  currentActiveKnownPaths,
              );
        if (fireWallBurn && attackerUnit.isDead()) {
            updateUnitsDied([attackerUnit.getId()]);
            return {
                completed: true,
                unitIdsDied,
                animationData,
                fireWallBurn,
                strikeSkipped: true,
                ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
            };
        }

        let abilityMultiplier = 1;
        const chargedRouteCells = this.chargedRouteCells(
            attackerUnit,
            attackFromCell,
            stationaryAttack,
            currentActiveKnownPaths,
        );
        const rapidChargeCellsNumber = chargedRouteCells ?? 1;
        if (chargedRouteCells !== undefined) {
            abilityMultiplier = AllAbilities.processRapidChargeAbility(attackerUnit, rapidChargeCellsNumber);
        }

        const paralysisAttackerEffect = attackerUnit.getEffect("Paralysis");
        if (paralysisAttackerEffect) {
            abilityMultiplier *= (100 - paralysisAttackerEffect.getPower()) / 100;
        }

        // Backstab compares the two ANCHOR cells, so it needs the victim's real HEIGHT to know how far its
        // body reaches down from that anchor. The boolean can only say 1 or 2 and would read a 1x2 as a 2x2 —
        // right by accident there, wrong for a 2x1, whose body is one row tall.
        const abilitiesWithPositionCoeff = AbilityHelper.getAbilitiesWithPosisionCoefficient(
            attackerUnit.getAbilities(),
            attackFromCell,
            targetUnit.getBaseCell(),
            targetUnit.isSmallSize(),
            attackerUnit.getTeam(),
            targetUnit.getFootprintHeight(),
            FightStateManager.getInstance().getFightProperties().isSideOrientedPlacement(),
            targetUnit.getFootprintWidth(),
        );

        if (abilitiesWithPositionCoeff.length) {
            for (const awpc of abilitiesWithPositionCoeff) {
                abilityMultiplier *= attackerUnit.calculateAbilityMultiplier(
                    awpc,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                );
            }
        }

        // NO Deep Wounds step here. Unit.calculateAttackDamage owns the amplification (its chain resolves
        // `1 + targetPower/100` in damage/damage_projection), so folding it into abilityMultiplier as well
        // squared it: at power 63 a hit landed for 132 instead of 82. One owner, one application, and the
        // hover projects the very same chain.

        const isAttackMissed =
            HoCLib.getRandomInt(0, 100) <
            attackerUnit.calculateMissChance(
                targetUnit,
                FightStateManager.getInstance()
                    .getFightProperties()
                    .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
            );

        attackerUnit.cleanupAttackModIncrease();
        attackerUnit.increaseAttackMod(unitsHolder.getUnitAuraAttackMod(attackerUnit));

        let damageFromAttack =
            AllAbilities.processLuckyStrikeAbility(
                attackerUnit,
                attackerUnit.calculateAttackDamage(
                    targetUnit,
                    PBTypes.AttackVals.MELEE,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                    1,
                    abilityMultiplier,
                ),
                this.sceneLog,

                (damageForAnimation.luckyStrikeBy ??= []),
            ) + AllAbilities.processPenetratingBiteAbility(attackerUnit, targetUnit);

        const fightProperties = FightStateManager.getInstance().getFightProperties();

        // Everything the three sweeping abilities below damage gets the blade afterwards; remember where
        // their entries start so the burn only reads this exchange's victims.
        const gravechainAttackTargets = new Set<string>();
        const sweepSecondaryFromIndex = (damageForAnimation.secondary ??= []).length;
        const lightningSpinAttackResult = AllAbilities.processLightningSpinAbility(
            attackerUnit,
            this.sceneLog,
            unitsHolder,
            rapidChargeCellsNumber,
            this.damageStatisticHolder,
            attackFromCell,
            true,
            (damageForAnimation.secondary ??= []),
            this.grid,
            attackerUnit,
            gravechainAttackTargets,
            damageForAnimation,
        );
        const hasLightningSpinAttackLanded = lightningSpinAttackResult.landed;
        updateUnitsDied(lightningSpinAttackResult.unitIdsDied);
        // The same radial impact knocks down every cemetery barrel standing in the spin's ring.
        const spunObstacleCells = this.spinScatteredObstaclesAround(attackerUnit, unitsHolder, attackFromCell);

        const fireBreathAttackResult = AllAbilities.processFireBreathAbility(
            attackerUnit,
            targetUnit,
            this.sceneLog,
            unitsHolder,
            this.grid,
            "attk",
            this.damageStatisticHolder,
            attackFromCell,
            (damageForAnimation.secondary ??= []),
        );
        updateUnitsDied(fireBreathAttackResult.unitIdsDied);
        this.updateMoraleDecreaseForTheUnitTeam(
            moraleDecreaseForTheUnitTeam,
            fireBreathAttackResult.moraleDecreaseForTheUnitTeam,
        );
        attackerUnitPlusMorale += fireBreathAttackResult.increaseMorale;
        // The breath burns the cemetery barrels standing in its band behind the target just as the units there.
        const piercedObstacles = this.spendPiercedObstacles(
            attackerUnit,
            AllAbilities.fireBreathObstacleCells(attackerUnit, this.grid, attackFromCell, targetUnit),
            "fire_breath",
        );

        const skewerStrikeAttackResult = AllAbilities.processSkewerStrikeAbility(
            attackerUnit,
            targetUnit,
            this.sceneLog,
            unitsHolder,
            this.grid,
            this.damageStatisticHolder,
            attackFromCell,
            true,
            (damageForAnimation.secondary ??= []),
            attackerUnit,
            gravechainAttackTargets,
            damageForAnimation,
        );
        updateUnitsDied(skewerStrikeAttackResult.unitIdsDied);
        this.updateMoraleDecreaseForTheUnitTeam(
            moraleDecreaseForTheUnitTeam,
            skewerStrikeAttackResult.moraleDecreaseForTheUnitTeam,
        );
        attackerUnitPlusMorale += skewerStrikeAttackResult.increaseMorale;
        for (const sd of skewerStrikeAttackResult.secondaryDamages) {
            (damageForAnimation.secondary ??= []).push({
                source: "skewer_strike",
                unitId: sd.unitId,
                position: sd.unitPosition,
                amount: sd.damage,
                unitsDied: sd.unitsDied,
                ...(sd.ignition ? { ignition: sd.ignition } : {}),
            });
        }
        // The blade over everything the sweeps hit: a Fireforged breath, spin or skewer sets every unit it
        // caught alight, each for its own damage. Only the single primary victim burned before this.
        const sweepSwordResult = this.burnSweptUnitsWithFireforgedSword(
            attackerUnit,
            (damageForAnimation.secondary ??= []),
            sweepSecondaryFromIndex,
            ["fire_breath", "lightning_spin", "skewer_strike"],
            unitsHolder,
        );
        updateUnitsDied(sweepSwordResult.unitIdsDied);
        attackerUnitPlusMorale += sweepSwordResult.increaseMorale;
        this.updateMoraleDecreaseForTheUnitTeam(
            moraleDecreaseForTheUnitTeam,
            sweepSwordResult.moraleDecreaseForTheUnitTeam,
        );

        // Past a small target the skewer runs on into a cemetery barrel standing behind it just as into a unit.
        const skeweredObstacleCell = AllAbilities.skewerStrikeObstacleCell(
            attackerUnit,
            this.grid,
            attackFromCell,
            targetUnit,
        );
        piercedObstacles.push(
            ...this.spendPiercedObstacles(
                attackerUnit,
                skeweredObstacleCell ? [skeweredObstacleCell] : [],
                "skewer_strike",
            ),
        );

        // Petrifying Gaze is resolved from the landed melee impact before Flesh Shield redirects any of
        // its base damage. The effect remains on target even when the aura absorbs the whole base hit.
        const petrifyingGazeAttackDamage = damageFromAttack;

        // Lightning Spin replaces the ordinary blow and has its own dodge roll for each enemy.
        const missedTarget = hasLightningSpinAttackLanded
            ? lightningSpinAttackResult.missedUnitIds.includes(targetUnit.getId())
            : isAttackMissed;
        if (missedTarget) {
            if (!hasLightningSpinAttackLanded) {
                this.sceneLog.updateLog(`${attackerUnit.getName()} misses ⚔️ on ${targetUnit.getName()}`);
            }
            // Tell the client the blow was dodged (Dodge / Small Specie / Boar Saliva / Broken Aegis) so
            // it can pop a "MISS" over the target. render stays false — there is no damage number to draw.
            damageForAnimation.missed = true;
            damageForAnimation.unitId = targetUnit.getId();
            damageForAnimation.unitPosition = targetUnit.getPosition();
            damageForAnimation.unitIsSmall = targetUnit.isSmallSize();
        } else if (!hasLightningSpinAttackLanded && !targetUnit.isDead()) {
            const fleshShieldAbsorb = AllAbilities.processFleshShieldAura(
                attackerUnit,
                targetUnit,
                damageFromAttack,
                false,
                this.grid,
                unitsHolder,
                this.sceneLog,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            damageFromAttack = fleshShieldAbsorb.remainingDamage;
            attackerUnitPlusMorale += fleshShieldAbsorb.increaseMorale;
            updateUnitsDied(fleshShieldAbsorb.unitIdsDied);
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                fleshShieldAbsorb.moraleDecreaseForTheUnitTeam,
            );
            // just log attack here,
            // to make sure that logs are in chronological order
            const loggedDamage = targetUnit.willAbsorbIncomingHit(attackerUnit) ? 0 : damageFromAttack;
            this.sceneLog.updateLog(
                `${attackerUnit.getName()} ⚔️ ${targetUnit.getName()} (${loggedDamage})` +
                    HoCLib.killTag(targetUnit.calculatePossibleLosses(loggedDamage)),
            );

            const fireShieldReflectResult = AllAbilities.processFireShieldAbility(
                targetUnit,
                attackerUnit,
                this.sceneLog,
                damageFromAttack,
                unitsHolder,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );

            updateUnitsDied(fireShieldReflectResult.unitIdsDied);
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                fireShieldReflectResult.moraleDecreaseForTheUnitTeam,
            );
        }

        let hasLightningSpinResponseLanded = false;
        let assimilationResponseProcessed = false;
        let responseAssimilationLanded = false;

        const captureResponse = (): void => {
            hasLightningSpinResponseLanded = false;
            if (!targetUnit.isDead() && canUnitRespondToMelee(attackerUnit, targetUnit, fightProperties)) {
                const response = (damageForAnimation.meleeResponse ??= { amount: 0, unitsDied: 0 });
                const isResponseMissed =
                    HoCLib.getRandomInt(0, 100) <
                    targetUnit.calculateMissChance(
                        attackerUnit,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                    );

                // Same as the attack side: mark where the response sweeps' victims begin.
                const gravechainResponseTargets = new Set<string>();
                const responseSweepSecondaryFromIndex = (damageForAnimation.secondary ??= []).length;
                const fireBreathResponseResult = AllAbilities.processFireBreathAbility(
                    targetUnit,
                    attackerUnit,
                    this.sceneLog,
                    unitsHolder,
                    this.grid,
                    "resp",
                    this.damageStatisticHolder,
                    targetUnit.getBaseCell(),
                    (damageForAnimation.secondary ??= []),
                );
                updateUnitsDied(fireBreathResponseResult.unitIdsDied);
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    fireBreathResponseResult.moraleDecreaseForTheUnitTeam,
                );
                targetUnitPlusMorale += fireBreathResponseResult.increaseMorale;

                const skewerStrikeResponseResult = AllAbilities.processSkewerStrikeAbility(
                    targetUnit,
                    attackerUnit,
                    this.sceneLog,
                    unitsHolder,
                    this.grid,
                    this.damageStatisticHolder,
                    targetUnit.getBaseCell(),
                    false,
                    (damageForAnimation.secondary ??= []),
                    attackerUnit,
                    gravechainResponseTargets,
                    damageForAnimation,
                );
                updateUnitsDied(skewerStrikeResponseResult.unitIdsDied);
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    skewerStrikeResponseResult.moraleDecreaseForTheUnitTeam,
                );
                targetUnitPlusMorale += skewerStrikeResponseResult.increaseMorale;
                for (const sd of skewerStrikeResponseResult.secondaryDamages) {
                    (damageForAnimation.secondary ??= []).push({
                        source: "skewer_strike",
                        unitId: sd.unitId,
                        position: sd.unitPosition,
                        amount: sd.damage,
                        unitsDied: sd.unitsDied,
                        ...(sd.ignition ? { ignition: sd.ignition } : {}),
                    });
                }

                const lightningSpinResponseResult = AllAbilities.processLightningSpinAbility(
                    targetUnit,
                    this.sceneLog,
                    unitsHolder,
                    1,
                    this.damageStatisticHolder,
                    attackFromCell,
                    false,
                    (damageForAnimation.secondary ??= []),
                    this.grid,
                    attackerUnit,
                    gravechainResponseTargets,
                    damageForAnimation,
                );
                hasLightningSpinResponseLanded = lightningSpinResponseResult.landed;
                updateUnitsDied(lightningSpinResponseResult.unitIdsDied);

                // The RESPONDER's blade over everything its own sweeps caught.
                const responseSweepSwordResult = this.burnSweptUnitsWithFireforgedSword(
                    targetUnit,
                    (damageForAnimation.secondary ??= []),
                    responseSweepSecondaryFromIndex,
                    ["fire_breath", "lightning_spin", "skewer_strike"],
                    unitsHolder,
                );
                updateUnitsDied(responseSweepSwordResult.unitIdsDied);
                targetUnitPlusMorale += responseSweepSwordResult.increaseMorale;
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    responseSweepSwordResult.moraleDecreaseForTheUnitTeam,
                );

                if (!isResponseMissed && !assimilationResponseProcessed) {
                    assimilationResponseProcessed = true;
                    responseAssimilationLanded = true;
                }

                const missedResponseTarget = hasLightningSpinResponseLanded
                    ? lightningSpinResponseResult.missedUnitIds.includes(attackerUnit.getId())
                    : isResponseMissed;
                if (missedResponseTarget) {
                    if (!hasLightningSpinResponseLanded) {
                        this.sceneLog.updateLog(`${targetUnit.getName()} misses ⚔️ resp on ${attackerUnit.getName()}`);
                    }
                    damageForAnimation.missedResponse = {
                        unitId: attackerUnit.getId(),
                        position: { ...attackerUnit.getPosition() },
                    };
                } else if (!hasLightningSpinResponseLanded && !attackerUnit.isDead()) {
                    abilityMultiplier = 1;
                    // Mirror of the outgoing swing above: on the response the original attacker is the
                    // victim, so its footprint height is the one Backstab has to clear.
                    const abilitiesWithPositionCoeffResp = AbilityHelper.getAbilitiesWithPosisionCoefficient(
                        targetUnit.getAbilities(),
                        targetUnit.getBaseCell(),
                        attackFromCell,
                        attackerUnit.isSmallSize(),
                        targetUnit.getTeam(),
                        attackerUnit.getFootprintHeight(),
                        FightStateManager.getInstance().getFightProperties().isSideOrientedPlacement(),
                        attackerUnit.getFootprintWidth(),
                    );

                    if (abilitiesWithPositionCoeffResp.length) {
                        for (const awpc of abilitiesWithPositionCoeffResp) {
                            abilityMultiplier *= targetUnit.calculateAbilityMultiplier(
                                awpc,
                                FightStateManager.getInstance()
                                    .getFightProperties()
                                    .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
                            );
                        }
                    }

                    const paralysisTargetUnitEffect = targetUnit.getEffect("Paralysis");
                    if (paralysisTargetUnitEffect) {
                        abilityMultiplier *= (100 - paralysisTargetUnitEffect.getPower()) / 100;
                    }

                    // Deep Wounds is applied by Unit.calculateAttackDamage below (the responder is the
                    // attacker of this hit, the original attacker its victim) — see the note on the
                    // outgoing swing above. Folding it in here too would square it on the response as well.

                    let damageFromResponse =
                        AllAbilities.processLuckyStrikeAbility(
                            targetUnit,
                            targetUnit.calculateAttackDamage(
                                attackerUnit,
                                PBTypes.AttackVals.MELEE,
                                FightStateManager.getInstance()
                                    .getFightProperties()
                                    .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
                                1,
                                abilityMultiplier,
                            ),
                            this.sceneLog,

                            (damageForAnimation.luckyStrikeBy ??= []),
                        ) + AllAbilities.processPenetratingBiteAbility(targetUnit, attackerUnit);
                    const petrifyingGazeResponseDamage = damageFromResponse;

                    const responseFleshShieldAbsorb = AllAbilities.processFleshShieldAura(
                        targetUnit,
                        attackerUnit,
                        damageFromResponse,
                        false,
                        this.grid,
                        unitsHolder,
                        this.sceneLog,
                        this.damageStatisticHolder,
                        (damageForAnimation.secondary ??= []),
                    );
                    damageFromResponse = responseFleshShieldAbsorb.remainingDamage;
                    targetUnitPlusMorale += responseFleshShieldAbsorb.increaseMorale;
                    updateUnitsDied(responseFleshShieldAbsorb.unitIdsDied);
                    this.updateMoraleDecreaseForTheUnitTeam(
                        moraleDecreaseForTheUnitTeam,
                        responseFleshShieldAbsorb.moraleDecreaseForTheUnitTeam,
                    );

                    this.sceneLog.updateLog(
                        `${targetUnit.getName()} resp ${attackerUnit.getName()} (${damageFromResponse})` +
                            HoCLib.killTag(attackerUnit.calculatePossibleLosses(damageFromResponse)),
                    );

                    // Water Shield on the counterattacked ATTACKER: an absorbed response lands none of the
                    // responder's on-hit riders — same rule as a missed response.
                    const meleeResponseAbsorbed =
                        damageFromResponse > 0 && attackerUnit.willAbsorbIncomingHit(targetUnit);
                    const amountBeforeResponse = attackerUnit.getAmountAlive();
                    const responseDealt = attackerUnit.applyDamage(
                        damageFromResponse,
                        fightProperties.getBreakChancePerTeam(targetUnit.getTeam()),
                        this.sceneLog,
                        true,
                        targetUnit,
                    );
                    response.amount += responseDealt;
                    response.unitsDied += Math.max(0, amountBeforeResponse - attackerUnit.getAmountAlive());
                    this.damageStatisticHolder.add({
                        unitName: targetUnit.getName(),
                        damage: responseDealt,
                        team: targetUnit.getTeam(),
                        lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                    });
                    // The responder's blade is fire. A shield that ate the retaliation still burns.
                    const responseFireforgedSwordResult = AllAbilities.processFireforgedSwordAbility(
                        targetUnit,
                        attackerUnit,
                        damageFromResponse,
                        this.sceneLog,
                        this.damageStatisticHolder,
                        (damageForAnimation.secondary ??= []),
                    );
                    updateUnitsDied(responseFireforgedSwordResult.unitIdsDied);
                    targetUnitPlusMorale += responseFireforgedSwordResult.increaseMorale;
                    this.updateMoraleDecreaseForTheUnitTeam(
                        moraleDecreaseForTheUnitTeam,
                        responseFireforgedSwordResult.moraleDecreaseForTheUnitTeam,
                    );
                    if (!meleeResponseAbsorbed) {
                        const pegasusLightEffect = attackerUnit.getEffect("Pegasus Light");
                        if (pegasusLightEffect) {
                            targetUnitPlusMorale += pegasusLightEffect.getPower();
                        }

                        AllAbilities.processMinerAbility(targetUnit, attackerUnit, this.sceneLog);
                        const fireShieldFromAttackerResult = AllAbilities.processFireShieldAbility(
                            attackerUnit,
                            targetUnit,
                            this.sceneLog,
                            damageFromResponse,
                            unitsHolder,
                            this.damageStatisticHolder,
                            (damageForAnimation.secondary ??= []),
                        );
                        updateUnitsDied(fireShieldFromAttackerResult.unitIdsDied);
                        this.updateMoraleDecreaseForTheUnitTeam(
                            moraleDecreaseForTheUnitTeam,
                            fireShieldFromAttackerResult.moraleDecreaseForTheUnitTeam,
                        );
                        AllAbilities.processStunAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processStunAuraOnHit(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processFreezeAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        // The responder's own blow. Being hit is not enough: the knight dulls only when he answers.
                        AllAbilities.processDullingDefenseAblity(targetUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processPetrifyingGazeAbility(
                            targetUnit,
                            attackerUnit,
                            petrifyingGazeResponseDamage,
                            this.sceneLog,
                            this.damageStatisticHolder,
                            (damageForAnimation.secondary ??= []),
                        );
                        AllAbilities.processBoarSalivaAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processAggrAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        {
                            const deepWoundsPower = AllAbilities.processDeepWoundsAbility(
                                targetUnit,
                                attackerUnit,
                                attackerUnit,
                                this.sceneLog,
                            );
                            if (deepWoundsPower > 0) {
                                (damageForAnimation.deepWounds ??= []).push({
                                    unitId: attackerUnit.getId(),
                                    power: deepWoundsPower,
                                });
                            }
                        }
                        // A response is a hit like any other, so every on-hit rider the responder owns fires with
                        // the roles swapped — including its poison aura. Left out originally, which made an
                        // aura'd unit poison only on its own turn and not when it struck back.
                        AllAbilities.processPoisonAuraAbility(
                            targetUnit,
                            attackerUnit,
                            damageFromResponse,
                            this.sceneLog,
                        );
                        AllAbilities.processPredatoryAssimilationPoison(
                            targetUnit,
                            attackerUnit,
                            damageFromResponse,
                            this.sceneLog,
                        );
                        AllAbilities.processPegasusLightAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processParalysisAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                        AllAbilities.processRimeCharmAbility(targetUnit, attackerUnit, this.sceneLog, attackerUnit);
                        AllAbilities.processGravechainAbility(
                            targetUnit,
                            attackerUnit,
                            this.grid,
                            unitsHolder,
                            this.sceneLog,
                            attackerUnit,
                            gravechainResponseTargets,
                            damageForAnimation,
                        );
                        AllAbilities.processBlindnessAbility(targetUnit, attackerUnit, attackerUnit, this.sceneLog);
                    }
                    // The response's lightning is a separate magical hit after the physical shield breaks.
                    updateUnitsDied(
                        AllAbilities.processChainLightningAbility(
                            targetUnit,
                            attackerUnit,
                            damageFromResponse,
                            this.grid,
                            unitsHolder,
                            this.sceneLog,
                            this.damageStatisticHolder,
                            (damageForAnimation.secondary ??= []),
                        ),
                    );
                }
                AllAbilities.processOneInTheFieldAbility(targetUnit);
            }
        };

        // capture response
        captureResponse();

        if (!hasLightningSpinAttackLanded && isAttackMissed) {
            damageForAnimation.hits?.push({ amount: 0, unitsDied: 0, missed: true });
        } else if (!hasLightningSpinAttackLanded && !targetUnit.isDead()) {
            // Capture absorption before applyDamage consumes the shield. The physical blow's on-hit
            // debuffs are skipped; separate magical damage still resolves after the shield breaks.
            const meleeAttackAbsorbed = damageFromAttack > 0 && targetUnit.willAbsorbIncomingHit(attackerUnit);
            // this code has to be here to make sure that respond damage has been applied as well
            damageForAnimation.render = true;
            damageForAnimation.amount = damageFromAttack;
            damageForAnimation.unitPosition = targetUnit.getPosition();
            damageForAnimation.unitIsSmall = targetUnit.isSmallSize();
            damageForAnimation.unitId = targetUnit.getId();
            if (damageForAnimation.hits) {
                const amountBeforeHit = targetUnit.getAmountAlive();
                const damageDealt = targetUnit.applyDamage(
                    damageFromAttack,
                    FightStateManager.getInstance().getFightProperties().getBreakChancePerTeam(attackerUnit.getTeam()),
                    this.sceneLog,
                    false,
                    attackerUnit,
                );
                damageForAnimation.hits.push({
                    amount: damageDealt,
                    unitsDied: Math.max(0, amountBeforeHit - targetUnit.getAmountAlive()),
                });

                this.damageStatisticHolder.add({
                    unitName: attackerUnit.getName(),
                    damage: damageDealt,
                    team: attackerUnit.getTeam(),
                    lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                });
            } else {
                this.damageStatisticHolder.add({
                    unitName: attackerUnit.getName(),
                    damage: targetUnit.applyDamage(
                        damageFromAttack,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getBreakChancePerTeam(attackerUnit.getTeam()),
                        this.sceneLog,
                        false,
                        attackerUnit,
                    ),
                    team: attackerUnit.getTeam(),
                    lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                });
            }

            // The burn is fire. The shield can swallow the steel and still catch fire; other riders stay off.
            const fireforgedSwordResult = AllAbilities.processFireforgedSwordAbility(
                attackerUnit,
                targetUnit,
                damageFromAttack,
                this.sceneLog,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            updateUnitsDied(fireforgedSwordResult.unitIdsDied);
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                fireforgedSwordResult.moraleDecreaseForTheUnitTeam,
            );
            // An absorbed strike lands no on-hit riders — same rule as a missed blow (the outer gate).
            if (!meleeAttackAbsorbed) {
                AllAbilities.processMinerAbility(attackerUnit, targetUnit, this.sceneLog);
                AllAbilities.processStunAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processStunAuraOnHit(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processFreezeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                // The attacker's own blow. A hit on a knight who does not strike back does not dull.
                AllAbilities.processDullingDefenseAblity(attackerUnit, targetUnit, this.sceneLog);
                AllAbilities.processPetrifyingGazeAbility(
                    attackerUnit,
                    targetUnit,
                    petrifyingGazeAttackDamage,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                AllAbilities.processBoarSalivaAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processAggrAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processTerrifyingGazeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                {
                    const deepWoundsPower = AllAbilities.processDeepWoundsAbility(
                        attackerUnit,
                        targetUnit,
                        attackerUnit,
                        this.sceneLog,
                    );
                    if (deepWoundsPower > 0) {
                        (damageForAnimation.deepWounds ??= []).push({
                            unitId: targetUnit.getId(),
                            power: deepWoundsPower,
                        });
                    }
                }
                AllAbilities.processPegasusLightAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processParalysisAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processShatterArmorAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processHamstringAbility(
                    attackerUnit,
                    targetUnit,
                    attackerUnit,
                    unitsHolder,
                    this.grid,
                    this.sceneLog,
                );
                AllAbilities.processPoisonAuraAbility(attackerUnit, targetUnit, damageFromAttack, this.sceneLog);
                AllAbilities.processPredatoryAssimilationPoison(
                    attackerUnit,
                    targetUnit,
                    damageFromAttack,
                    this.sceneLog,
                );
                AllAbilities.processRimeCharmAbility(attackerUnit, targetUnit, this.sceneLog, attackerUnit);
                AllAbilities.processGravechainAbility(
                    attackerUnit,
                    targetUnit,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    attackerUnit,
                    gravechainAttackTargets,
                    damageForAnimation,
                );
                // Blindness rides the blow the Unicorn strikes as well as the one it answers — it used to
                // fire only from the response path, so a Unicorn that opened the exchange blinded nobody.
                AllAbilities.processBlindnessAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
            }
            // Chain Lightning uses the swing's damage even when its physical component was absorbed.
            updateUnitsDied(
                AllAbilities.processChainLightningAbility(
                    attackerUnit,
                    targetUnit,
                    damageFromAttack,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                ),
            );
            if (!meleeAttackAbsorbed) {
                const pegasusLightEffect = targetUnit.getEffect("Pegasus Light");
                if (pegasusLightEffect) {
                    attackerUnitPlusMorale += pegasusLightEffect.getPower();
                }
            }
            // ~ already responded here
        }
        unitsHolder.refreshStackPowerForAllUnits();

        const secondPunchResult = AllAbilities.processDoublePunchAbility(attackerUnit, targetUnit, this.sceneLog);
        const petrifyingGazeSecondPunchDamage = secondPunchResult.damage;

        if (!hasLightningSpinResponseLanded && attackerUnit.isDead() && !unitIdsDied.includes(attackerUnit.getId())) {
            this.sceneLog.updateLog(`${attackerUnit.getName()} died`);

            unitIdsDied.push(attackerUnit.getId());
            targetUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
            this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                [`${attackerUnit.getName()}:${attackerUnit.getTeam()}`]: HoCConstants.MORALE_CHANGE_FOR_KILL,
            });
        }

        if (!hasLightningSpinAttackLanded && targetUnit.isDead() && !unitIdsDied.includes(targetUnit.getId())) {
            this.sceneLog.updateLog(`${targetUnit.getName()} died`);

            unitIdsDied.push(targetUnit.getId());
            attackerUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
            this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                [`${targetUnit.getName()}:${targetUnit.getTeam()}`]: HoCConstants.MORALE_CHANGE_FOR_KILL,
            });
        } else if (secondPunchResult.applied) {
            captureResponse();
            if (hasLightningSpinAttackLanded && damageForAnimation.hits?.length === 0) {
                damageForAnimation.hits.push({ amount: 0, unitsDied: 0 });
            }
            if (damageForAnimation.missed && !secondPunchResult.missed) {
                delete damageForAnimation.missed;
                damageForAnimation.render = true;
            }
            // Water Shield vs the second punch: possible when the FIRST punch missed (shield intact).
            // Captured before the second punch's damage lands; an absorbed punch applies no riders.
            const secondPunchAbsorbed = secondPunchResult.damage > 0 && targetUnit.willAbsorbIncomingHit(attackerUnit);
            if (secondPunchResult.damage > 0) {
                const secondPunchFleshShieldAbsorb = AllAbilities.processFleshShieldAura(
                    attackerUnit,
                    targetUnit,
                    secondPunchResult.damage,
                    false,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                secondPunchResult.damage = secondPunchFleshShieldAbsorb.remainingDamage;
                attackerUnitPlusMorale += secondPunchFleshShieldAbsorb.increaseMorale;
                updateUnitsDied(secondPunchFleshShieldAbsorb.unitIdsDied);
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    secondPunchFleshShieldAbsorb.moraleDecreaseForTheUnitTeam,
                );
                if (damageForAnimation.hits) {
                    // Riders from the first punch already report their own casualties.
                    const amountBeforeHit = targetUnit.getAmountAlive();
                    const damageDealtSecond = targetUnit.applyDamage(
                        secondPunchResult.damage,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getBreakChancePerTeam(attackerUnit.getTeam()),
                        this.sceneLog,
                        false,
                        attackerUnit,
                    );
                    damageForAnimation.hits.push({
                        amount: damageDealtSecond,
                        unitsDied: Math.max(0, amountBeforeHit - targetUnit.getAmountAlive()),
                    });
                    // Also accumulate total amount for fallback/legacy usage if needed
                    damageForAnimation.amount += damageDealtSecond;

                    this.damageStatisticHolder.add({
                        unitName: attackerUnit.getName(),
                        damage: damageDealtSecond,
                        team: attackerUnit.getTeam(),
                        lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                    });
                } else {
                    this.damageStatisticHolder.add({
                        unitName: attackerUnit.getName(),
                        damage: targetUnit.applyDamage(
                            secondPunchResult.damage,
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getBreakChancePerTeam(attackerUnit.getTeam()),
                            this.sceneLog,
                            false,
                            attackerUnit,
                        ),
                        team: attackerUnit.getTeam(),
                        lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
                    });
                }
            } else {
                damageForAnimation.hits?.push({
                    amount: 0,
                    unitsDied: 0,
                    ...(secondPunchResult.missed ? { missed: true } : {}),
                });
            }

            const secondFireShieldResult = AllAbilities.processFireShieldAbility(
                targetUnit,
                attackerUnit,
                this.sceneLog,
                secondPunchResult.damage,
                unitsHolder,
                this.damageStatisticHolder,
                (damageForAnimation.secondary ??= []),
            );
            updateUnitsDied(secondFireShieldResult.unitIdsDied);
            this.updateMoraleDecreaseForTheUnitTeam(
                moraleDecreaseForTheUnitTeam,
                secondFireShieldResult.moraleDecreaseForTheUnitTeam,
            );

            if (!secondPunchResult.missed) {
                const secondFireforgedSwordResult = AllAbilities.processFireforgedSwordAbility(
                    attackerUnit,
                    targetUnit,
                    secondPunchResult.damage,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                updateUnitsDied(secondFireforgedSwordResult.unitIdsDied);
                this.updateMoraleDecreaseForTheUnitTeam(
                    moraleDecreaseForTheUnitTeam,
                    secondFireforgedSwordResult.moraleDecreaseForTheUnitTeam,
                );
            }
            if (!secondPunchResult.missed && !secondPunchAbsorbed) {
                AllAbilities.processMinerAbility(attackerUnit, targetUnit, this.sceneLog);
                AllAbilities.processStunAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processStunAuraOnHit(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processFreezeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                // Rime Charm rolls on every hit your units land — the second punch included.
                AllAbilities.processRimeCharmAbility(attackerUnit, targetUnit, this.sceneLog, attackerUnit);
                AllAbilities.processGravechainAbility(
                    attackerUnit,
                    targetUnit,
                    this.grid,
                    unitsHolder,
                    this.sceneLog,
                    attackerUnit,
                    undefined,
                    damageForAnimation,
                    1,
                );
                AllAbilities.processDullingDefenseAblity(attackerUnit, targetUnit, this.sceneLog);
                AllAbilities.processPetrifyingGazeAbility(
                    attackerUnit,
                    targetUnit,
                    petrifyingGazeSecondPunchDamage,
                    this.sceneLog,
                    this.damageStatisticHolder,
                    (damageForAnimation.secondary ??= []),
                );
                AllAbilities.processBoarSalivaAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processAggrAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processTerrifyingGazeAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                {
                    const deepWoundsPower = AllAbilities.processDeepWoundsAbility(
                        attackerUnit,
                        targetUnit,
                        attackerUnit,
                        this.sceneLog,
                    );
                    if (deepWoundsPower > 0) {
                        (damageForAnimation.deepWounds ??= []).push({
                            unitId: targetUnit.getId(),
                            power: deepWoundsPower,
                        });
                    }
                }
                AllAbilities.processPegasusLightAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processParalysisAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processShatterArmorAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
                AllAbilities.processPoisonAuraAbility(
                    attackerUnit,
                    targetUnit,
                    secondPunchResult.damage,
                    this.sceneLog,
                );
                // A second punch is an extra hit. Venom Cloud poisons it; Predatory Assimilation does not.
                AllAbilities.processBlindnessAbility(attackerUnit, targetUnit, attackerUnit, this.sceneLog);
            }

            if (
                !hasLightningSpinResponseLanded &&
                attackerUnit.isDead() &&
                !unitIdsDied.includes(attackerUnit.getId())
            ) {
                this.sceneLog.updateLog(`${attackerUnit.getName()} died`);

                unitIdsDied.push(attackerUnit.getId());
                targetUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
                this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                    [`${attackerUnit.getName()}:${attackerUnit.getTeam()}`]: HoCConstants.MORALE_CHANGE_FOR_KILL,
                });
            }

            if (!hasLightningSpinAttackLanded && targetUnit.isDead() && !unitIdsDied.includes(targetUnit.getId())) {
                this.sceneLog.updateLog(`${targetUnit.getName()} died`);

                unitIdsDied.push(targetUnit.getId());
                attackerUnitPlusMorale += HoCConstants.MORALE_CHANGE_FOR_KILL;
                this.updateMoraleDecreaseForTheUnitTeam(moraleDecreaseForTheUnitTeam, {
                    [`${targetUnit.getName()}:${targetUnit.getTeam()}`]: HoCConstants.MORALE_CHANGE_FOR_KILL,
                });
            }
        }

        targetUnit.increaseMorale(
            targetUnitPlusMorale,
            FightStateManager.getInstance().getFightProperties().getAdditionalMoralePerTeam(attackerUnit.getTeam()),
        );

        attackerUnit.increaseMorale(
            attackerUnitPlusMorale + secondPunchResult.moraleIncrease,
            FightStateManager.getInstance().getFightProperties().getAdditionalMoralePerTeam(attackerUnit.getTeam()),
        );
        unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
        if (responseAssimilationLanded) {
            const responseStolen = AllAbilities.processPredatoryAssimilationAbility(
                targetUnit,
                attackerUnit,
                this.sceneLog,
            );
            if (responseStolen) {
                abilityStolen.push(responseStolen);
            }
        }
        if (!isAttackMissed) {
            const attackStolen = AllAbilities.processPredatoryAssimilationAbility(
                attackerUnit,
                targetUnit,
                this.sceneLog,
            );
            if (attackStolen) {
                abilityStolen.push(attackStolen);
            }
        }
        unitsHolder.refreshStackPowerForAllUnits();

        AllAbilities.processDevourEssenceAbility(
            attackerUnit,
            unitIdsDied,
            unitsHolder,
            this.sceneLog,
            (damageForAnimation.secondary ??= []),
        );
        AllAbilities.processDevourEssenceAbility(
            targetUnit,
            unitIdsDied,
            unitsHolder,
            this.sceneLog,
            (damageForAnimation.secondary ??= []),
        );

        return {
            completed: true,
            unitIdsDied,
            animationData,
            abilityStolen,
            spunObstacleCells,
            piercedObstacles,
            fireWallBurn,
            ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
        };
    }
    /**
     * Fire Wall: an attack that walks into the flames pays for them ON ARRIVAL, before its blow lands (owner
     * call 2026-09-18) — a stack that dies crossing the wall never strikes. A standalone move charges this in
     * the action engine, which is why an attack's own move went uncharged: it moves in here instead, so it
     * burns here, off the very route the move modifiers walked.
     */
    private burnAttackerOnFireWalls(
        attackerUnit: Unit,
        attackFromCell: HoCMath.XY,
        startCells: HoCMath.XY[],
        startBaseCell: HoCMath.XY,
        currentActiveKnownPaths?: Map<number, IWeightedRoute[]>,
    ): IFireWallBurnReport | undefined {
        const fireWalls = FightStateManager.getInstance().getFightProperties().getFireWalls();
        if (!fireWalls?.size()) {
            return undefined;
        }
        // Use the same flight/landing rule as standalone moves and their AI projection, including every
        // cell under a large body's landing footprint.
        const route = currentActiveKnownPaths?.get((attackFromCell.x << 4) | attackFromCell.y)?.[0]?.route;
        const entered = fireWallCellsForTraversal(
            attackerUnit,
            startCells,
            travelledMovePath(startBaseCell, route ?? [attackFromCell]),
            attackerUnit.getCells(),
        );
        const position = { ...attackerUnit.getPosition() };
        const { burning, total, unitsDied } = burnUnitOnFireWallCells(attackerUnit, entered, fireWalls, this.sceneLog);
        if (total <= 0) {
            return undefined;
        }
        return { unitId: attackerUnit.getId(), cells: burning, position, amount: total, unitsDied };
    }
    /** Break the barrels a unit strike's piercing passive ran on into, and report them tagged with that passive. */
    private spendPiercedObstacles(
        attackerUnit: Unit,
        cells: readonly HoCMath.XY[],
        source: IPiercedObstacle["source"],
    ): IPiercedObstacle[] {
        return cells.map((cell) => {
            this.spendObstacleHit(cell, cell.x >= this.gridSettings.getGridSize() >> 1);
            this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
            return { cell, source };
        });
    }
    /**
     * How far a melee charge ran to reach `attackFromCell`, for Rapid Charge — undefined when the strike carries
     * no route to measure at all.
     *
     * An explicit move followed by a stationary strike must use the route that the authoritative move actually
     * resolved. Ranked recomputes currentActiveKnownPaths after the move, where the attacker's current cell is
     * represented by a one-cell route; preferring that map would silently erase Rapid Charge distance. The
     * recorded value was populated only after move validation and is reset with movedThisTurn, so clients cannot
     * use this precedence to spoof a longer charge.
     */
    private chargedRouteCells(
        attackerUnit: Unit,
        attackFromCell: HoCMath.XY,
        stationaryAttack: boolean,
        currentActiveKnownPaths?: Map<number, IWeightedRoute[]>,
    ): number | undefined {
        const movedRouteCells =
            stationaryAttack && attackerUnit.hasMovedThisTurn() ? attackerUnit.getMovedRouteCellsThisTurn() : 0;
        if (movedRouteCells > 0) {
            return movedRouteCells;
        }
        if (!currentActiveKnownPaths) {
            return undefined;
        }
        return currentActiveKnownPaths.get((attackFromCell.x << 4) | attackFromCell.y)?.[0]?.route.length ?? 1;
    }
    /**
     * Does anything still stand to be hit?
     *
     * The classic BLOCK_CENTER keeps two hit-point counters (left mountain / right mountain). A scattered
     * layout has no sides and no per-object counters at all — each stone is simply there or gone — so the
     * question has to be asked of the grid instead.
     */
    private obstacleStillStands(): boolean {
        if (this.grid.hasScatteredMountains() && !this.grid.hasClassicMountains()) {
            return this.grid.getScatteredMountainsStanding().length > 0;
        }
        return FightStateManager.getInstance().getFightProperties().getObstacleHitsLeft() > 0;
    }
    /**
     * Land ONE hit on the obstacle at this cell.
     *
     * Scattered stones die outright — that is their whole hit-point model. The classic mountains keep
     * spending from their side's counter, untouched. Funnelling every hit site through here is what keeps
     * the two models from drifting: there are six of them (range, double-shot, and the melee variants).
     */
    private spendObstacleHit(targetCell: HoCMath.XY, isRightMountain: boolean): void {
        if (this.grid.isScatteredMountainCell(targetCell)) {
            this.grid.clearScatteredMountainAt(targetCell.x, targetCell.y);
            return;
        }
        FightStateManager.getInstance().getFightProperties().encounterObstacleHit(isRightMountain);
    }
    /**
     * A piercing melee passive runs on THROUGH a cemetery barrel. Skewer Strike (Pikeman) and Fire Breath
     * (Black Dragon) both strike the cell behind a one-cell target, so the barrel standing directly behind the
     * struck one — straight or diagonal along the attacker→barrel line — goes down with it. A unit standing there
     * is hit exactly as it would be past a small unit: the skewer runs on into an enemy
     * (skewerStrikeUnitBehindObstacle), the breath burns anyone not fire-immune (fireBreathUnitBehindObstacle).
     * Scattered layouts only: the classic 2x2 mountains absorb the whole strike in their own hit counters. An empty
     * cell or the board edge behind the barrel gives the sweep nothing. Returns the stacks the pierce killed.
     */
    private pierceScatteredObstacleBehind(
        attackerUnit: Unit,
        unitsHolder: UnitsHolder,
        attackFromCell: HoCMath.XY,
        targetCell: HoCMath.XY,
        damageForAnimation?: IVisibleDamage,
    ): string[] {
        if (
            !this.grid.isScatteredMountainCell(targetCell) ||
            (!attackerUnit.hasAbilityActive("Skewer Strike") && !attackerUnit.hasAbilityActive("Fire Breath"))
        ) {
            return [];
        }
        const behindCell = AbilityHelper.pierceCellBehind(attackerUnit, attackFromCell, targetCell);
        if (!behindCell || !GridMath.isCellWithinGrid(this.gridSettings, behindCell)) {
            return [];
        }
        if (this.grid.getOccupantUnitId(behindCell) === "B") {
            if (!this.grid.isScatteredMountainCell(behindCell)) return [];
            this.spendObstacleHit(behindCell, behindCell.x >= this.gridSettings.getGridSize() >> 1);
            this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
            return [];
        }
        const unitIdsDied: string[] = [];
        const secondaryDamage = damageForAnimation ? (damageForAnimation.secondary ??= []) : [];
        const settleMorale = (result: {
            increaseMorale: number;
            moraleDecreaseForTheUnitTeam: Record<string, number>;
        }): void => {
            if (!attackerUnit.isDead()) {
                attackerUnit.increaseMorale(
                    result.increaseMorale,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                );
            }
            unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(result.moraleDecreaseForTheUnitTeam);
        };

        const skewered = AllAbilities.skewerStrikeUnitBehindObstacle(
            attackerUnit,
            this.grid,
            unitsHolder,
            attackFromCell,
            targetCell,
        );
        if (skewered) {
            const skewerResult = AllAbilities.strikeSkewerTargets(
                attackerUnit,
                [skewered],
                this.sceneLog,
                unitsHolder,
                this.grid,
                this.damageStatisticHolder,
                true,
                secondaryDamage,
                attackerUnit,
                undefined,
                damageForAnimation,
            );
            for (const sd of skewerResult.secondaryDamages) {
                secondaryDamage.push({
                    source: "skewer_strike",
                    unitId: sd.unitId,
                    position: sd.unitPosition,
                    amount: sd.damage,
                    unitsDied: sd.unitsDied,
                    ...(sd.ignition ? { ignition: sd.ignition } : {}),
                });
            }
            settleMorale(skewerResult);
            unitIdsDied.push(...skewerResult.unitIdsDied);
        }

        const burned = AllAbilities.fireBreathUnitBehindObstacle(
            attackerUnit,
            this.grid,
            unitsHolder,
            attackFromCell,
            targetCell,
        );
        if (burned) {
            const breathResult = AllAbilities.breatheFireOnTargets(
                attackerUnit,
                [burned],
                this.sceneLog,
                "attk",
                this.damageStatisticHolder,
                secondaryDamage,
            );
            settleMorale(breathResult);
            unitIdsDied.push(...breathResult.unitIdsDied.filter((unitId) => !unitIdsDied.includes(unitId)));
        }
        return unitIdsDied;
    }
    /**
     * Hydra's Lightning Spin is one radial impact, so the cemetery barrels standing around her go down with it
     * exactly like the enemies do — see lightningSpinObstacleCells for the ring. Returns the barrels it broke.
     */
    private spinScatteredObstaclesAround(
        attackerUnit: Unit,
        unitsHolder: UnitsHolder,
        attackFromCell: HoCMath.XY,
    ): HoCMath.XY[] {
        const cells = AllAbilities.lightningSpinObstacleCells(attackerUnit, unitsHolder, this.grid, attackFromCell);
        for (const cell of cells) {
            this.spendObstacleHit(cell, cell.x >= this.gridSettings.getGridSize() >> 1);
            this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
        }
        return cells;
    }
    /**
     * Lightning Spin off a blow aimed at an obstacle. The spin does not care what the blow was aimed at: it
     * lands exactly as it does off a unit strike, hitting every enemy around the attacker's body and breaking
     * every barrel in the same ring.
     */
    private spinAroundObstacleStrike(
        attackerUnit: Unit,
        unitsHolder: UnitsHolder,
        attackFromCell: HoCMath.XY,
        stationaryAttack: boolean,
        currentActiveKnownPaths?: Map<number, IWeightedRoute[]>,
        damageForAnimation?: IVisibleDamage,
    ): { unitIdsDied: string[]; spunObstacleCells: HoCMath.XY[] } {
        if (!attackerUnit.hasAbilityActive("Lightning Spin")) {
            return { unitIdsDied: [], spunObstacleCells: [] };
        }
        const secondaryDamage = damageForAnimation ? (damageForAnimation.secondary ??= []) : [];
        const spinResult = AllAbilities.processLightningSpinAbility(
            attackerUnit,
            this.sceneLog,
            unitsHolder,
            this.chargedRouteCells(attackerUnit, attackFromCell, stationaryAttack, currentActiveKnownPaths) ?? 1,
            this.damageStatisticHolder,
            attackFromCell,
            true,
            secondaryDamage,
            this.grid,
            attackerUnit,
            undefined,
            damageForAnimation,
        );
        const spunObstacleCells = this.spinScatteredObstaclesAround(attackerUnit, unitsHolder, attackFromCell);
        return { unitIdsDied: spinResult.unitIdsDied, spunObstacleCells };
    }
    public handleObstacleAttack(
        targetPosition: HoCMath.XY,
        unitsHolder: UnitsHolder,
        moveHandler: MoveHandler,
        attackerUnit?: Unit,
        attackFromCell?: HoCMath.XY,
        currentActiveKnownPaths?: Map<number, IWeightedRoute[]>,
        damageForAnimation?: IVisibleDamage,
    ): IAttackResult {
        const targetCell = GridMath.getCellForPosition(this.gridSettings, targetPosition);
        // Which of the two 2x2 mountains was struck (left columns vs right columns), so only its own hit
        // points are spent. Corridor cells are never targeted, so the midpoint split is unambiguous.
        const isRightMountain = targetCell.x >= this.gridSettings.getGridSize() >> 1;
        const animationData: IAnimationData[] = [];
        const dispelledSmokeCells: HoCMath.XY[] = [];
        if (
            (!this.grid.hasScatteredMountains() &&
                (this.grid.getGridType() !== PBTypes.GridVals.BLOCK_CENTER ||
                    FightStateManager.getInstance().getFightProperties().getGridType() !==
                        PBTypes.GridVals.BLOCK_CENTER)) ||
            !this.obstacleStillStands() ||
            !attackerUnit ||
            attackerUnit.isDead() ||
            !GridMath.isPositionWithinGrid(this.gridSettings, targetPosition) ||
            !GridMath.isPositionWithinGrid(this.gridSettings, attackerUnit.getPosition())
        ) {
            return { completed: false, unitIdsDied: [], animationData };
        }

        // check if unit is forced to attack certain enemy only
        // if so, check if the forced target is still alive
        const forcedTargetUnitId = attackerUnit.getTarget();
        const forcedTargetUnit = unitsHolder.getAllUnits().get(forcedTargetUnitId);
        if (forcedTargetUnit && !forcedTargetUnit.isDead()) {
            return { completed: false, unitIdsDied: [], animationData };
        }

        const centerCells = this.grid.getCenterCells();
        let foundTargetCell = false;
        for (const c of centerCells) {
            if (c.x === targetCell.x && c.y === targetCell.y) {
                foundTargetCell = true;
                break;
            }
        }

        if (!foundTargetCell) {
            return { completed: false, unitIdsDied: [], animationData };
        }

        // range attack
        let rangeLanded = false;
        if (
            attackerUnit.getAttackTypeSelection() === PBTypes.AttackVals.RANGE &&
            this.canLandRangeAttack(attackerUnit, this.grid.getEnemyAggrMatrixByUnitId(attackerUnit.getId()))
        ) {
            const doubleShotAbility = AbilityHelper.getDoubleShotAbility(attackerUnit);
            const trajectoryTargets = this.grid.hasScatteredMountains()
                ? this.getObstacleIntersections(attackerUnit.getPosition(), targetPosition).slice(
                      0,
                      doubleShotAbility ? 2 : 1,
                  )
                : [{ position: targetPosition }];
            for (const trajectoryTarget of trajectoryTargets) {
                const hitCell = GridMath.getCellForPosition(this.gridSettings, trajectoryTarget.position);
                animationData.push({
                    fromPosition: attackerUnit.getPosition(),
                    toPosition: trajectoryTarget.position,
                    affectedUnit: new AttackTarget(trajectoryTarget.position, 1),
                });
                this.spendObstacleHit(hitCell, hitCell.x >= this.gridSettings.getGridSize() >> 1);
                this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
            }
            attackerUnit.decreaseNumberOfShots();
            rangeLanded = trajectoryTargets.length > 0;
            const echoChance = attackerUnit.getBonusRangedAttackChance();
            const echoPosition = this.grid.hasScatteredMountains()
                ? this.getObstacleIntersections(attackerUnit.getPosition(), targetPosition)[0]?.position
                : this.obstacleStillStands()
                  ? targetPosition
                  : undefined;
            if (
                rangeLanded &&
                echoPosition &&
                echoChance > 0 &&
                attackerUnit.getRangeShots() > 0 &&
                HoCLib.getRandomInt(0, 100) < echoChance
            ) {
                const cell = GridMath.getCellForPosition(this.gridSettings, echoPosition);
                const right = cell.x >= this.gridSettings.getGridSize() >> 1;
                const remaining =
                    this.grid.hasScatteredMountains() ||
                    (right
                        ? FightStateManager.getInstance().getFightProperties().getObstacleHitsLeftRight()
                        : FightStateManager.getInstance().getFightProperties().getObstacleHitsLeftLeft()) > 0;
                if (remaining) {
                    animationData.push({
                        fromPosition: attackerUnit.getPosition(),
                        toPosition: echoPosition,
                        affectedUnit: new AttackTarget(echoPosition, 1),
                    });
                    this.spendObstacleHit(cell, right);
                    attackerUnit.decreaseNumberOfShots();
                    this.sceneLog.updateLog(
                        `${attackerUnit.getName()} fires an extra attack with Quiver of Echoes (${echoChance}% chance)`,
                    );
                    if (damageForAnimation) {
                        damageForAnimation.rangedVolleyCount = trajectoryTargets.length + 1;
                        damageForAnimation.extraRangedAttackChance = echoChance;
                    }
                }
            }
        }

        // land melee attack
        if (!rangeLanded && attackFromCell) {
            let isAdjacentToCenter = false;

            // Same anchor rule as handleMeleeAttack above: read the body's anchor rather than the cell its
            // centre happens to fall in, which stops agreeing once a side is 3.
            const currentCell = attackerUnit.getBaseCell();

            // The attacker's whole body at the attack-from ANCHOR, exactly as in handleMeleeAttack above —
            // this was an independent copy of the same hardcoded 2x2 expansion. Every cell of it is then
            // tested for adjacency to the mountain, so a rectangle reaching the corridor with its far half
            // is a legal attacker just like a 2x2 is.
            const attackFromCells = attackerUnit.getFootprintCellsForAnchor(attackFromCell);

            for (const c of attackFromCells) {
                // Two-mountain BLOCK_CENTER: the 2x2 corridor between the mountains is WALKABLE, so a
                // unit standing there is a legal attack-from position. No inner-cell exclusion here —
                // that was a single solid-block leftover that blocked attacks from between the mountains.
                const centerCells = this.grid.getCenterCells(true);
                for (const centerCell of centerCells) {
                    if (Math.abs(c.x - centerCell.x) <= 1 && Math.abs(c.y - centerCell.y) <= 1) {
                        isAdjacentToCenter = true;
                        break;
                    }
                }

                if (isAdjacentToCenter) {
                    break;
                }
            }

            if (!isAdjacentToCenter) {
                return { completed: rangeLanded, unitIdsDied: [], animationData };
            }

            const stationaryAttack = currentCell.x === attackFromCell.x && currentCell.y === attackFromCell.y;
            // Stacks a Skewer Strike killed running on through the struck barrel.
            let piercedUnitIdsDied: string[] = [];
            // Captured BEFORE either branch below relocates the attacker — see burnAttackerOnFireWalls.
            const startCellsBeforeObstacleMove = attackerUnit.getCells();
            const startBaseCellBeforeObstacleMove = attackerUnit.getBaseCell();
            let fireWallBurn: IFireWallBurnReport | undefined;

            if (attackerUnit.isSmallSize()) {
                if (
                    (this.grid.areAllCellsEmpty(attackFromCells, attackerUnit.getId()) ||
                        this.grid.canOccupyCells(
                            attackFromCells,
                            attackerUnit.canTraverseLava(),
                            attackerUnit.hasAbilityActive("Made of Water"),
                            attackerUnit.getId(),
                        )) &&
                    (stationaryAttack ||
                        currentActiveKnownPaths?.get((attackFromCell.x << 4) | attackFromCell.y)?.length)
                ) {
                    const position = GridMath.getPositionForCell(
                        attackFromCell,
                        this.gridSettings.getMinX(),
                        this.gridSettings.getStep(),
                        this.gridSettings.getHalfStep(),
                    );

                    const moveInitiated =
                        stationaryAttack ||
                        moveHandler.applyMoveModifiers(
                            attackFromCell,
                            attackerUnit,
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                            currentActiveKnownPaths,
                        );
                    if (!moveInitiated) {
                        return { completed: rangeLanded, unitIdsDied: [], animationData };
                    }

                    const occupied =
                        stationaryAttack ||
                        this.grid.occupyCell(
                            attackFromCell,
                            attackerUnit.getId(),
                            attackerUnit.getTeam(),
                            attackerUnit.getAttackRange(),
                            attackerUnit.canTraverseLava(),
                            attackerUnit.hasAbilityActive("Made of Water"),
                        );
                    if (!occupied) {
                        return { completed: rangeLanded, unitIdsDied: [], animationData };
                    }
                    attackerUnit.setPosition(position.x, position.y, false);
                    dispelledSmokeCells.push(
                        ...dispelSmokeOnOccupiedCells(
                            FightStateManager.getInstance().getFightProperties().getSmokeClouds(),
                            this.grid,
                            attackerUnit.getId(),
                            attackFromCells,
                        ),
                    );

                    animationData.push({
                        toPosition: attackerUnit.getPosition(),
                        affectedUnit: attackerUnit,
                        bodyUnit: attackerUnit,
                    });

                    // Same arrival rule as a melee attack: the walk in burns before the barrel is struck, and
                    // a stack that dies in the flames never swings.
                    fireWallBurn = stationaryAttack
                        ? undefined
                        : this.burnAttackerOnFireWalls(
                              attackerUnit,
                              attackFromCell,
                              startCellsBeforeObstacleMove,
                              startBaseCellBeforeObstacleMove,
                              currentActiveKnownPaths,
                          );
                    if (fireWallBurn && attackerUnit.isDead()) {
                        return {
                            completed: true,
                            unitIdsDied: [attackerUnit.getId()],
                            animationData,
                            fireWallBurn,
                            strikeSkipped: true,
                            ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
                        };
                    }

                    this.spendObstacleHit(targetCell, isRightMountain);
                    this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
                    piercedUnitIdsDied = this.pierceScatteredObstacleBehind(
                        attackerUnit,
                        unitsHolder,
                        attackFromCell,
                        targetCell,
                        damageForAnimation,
                    );
                    if (
                        this.obstacleStillStands() &&
                        (attackerUnit.getAbility("Double Punch") ?? attackerUnit.getAbility("Crafted Double Punch"))
                    ) {
                        this.spendObstacleHit(targetCell, isRightMountain);
                        this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
                    }
                } else {
                    return { completed: rangeLanded, unitIdsDied: [], animationData };
                }
            } else {
                // The obstacle path's own copy of the melee "step onto the attack-from anchor" arithmetic —
                // see the note there. This file has already been bitten twice by world-vs-grid coordinate
                // confusion on obstacle attacks, so the two copies are kept in step by going through the
                // same pair of helpers rather than by repeating the offsets.
                const footprintWidth = attackerUnit.getFootprintWidth();
                const footprintHeight = attackerUnit.getFootprintHeight();
                const position = GridMath.getPositionForFootprintAnchor(
                    this.gridSettings,
                    attackFromCell,
                    footprintWidth,
                    footprintHeight,
                );
                const cells = GridMath.getFootprintCellsForPosition(
                    this.gridSettings,
                    position,
                    footprintWidth,
                    footprintHeight,
                );
                if (
                    (this.grid.areAllCellsEmpty(cells, attackerUnit.getId()) ||
                        this.grid.canOccupyCells(
                            cells,
                            attackerUnit.canTraverseLava(),
                            attackerUnit.hasAbilityActive("Made of Water"),
                            attackerUnit.getId(),
                        )) &&
                    (stationaryAttack ||
                        currentActiveKnownPaths?.get((attackFromCell.x << 4) | attackFromCell.y)?.length)
                ) {
                    const moveInitiated =
                        stationaryAttack ||
                        moveHandler.applyMoveModifiers(
                            attackFromCell,
                            attackerUnit,
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                            currentActiveKnownPaths,
                        );
                    if (!moveInitiated) {
                        return { completed: rangeLanded, unitIdsDied: [], animationData };
                    }

                    const occupied =
                        stationaryAttack ||
                        this.grid.occupyCells(
                            cells,
                            attackerUnit.getId(),
                            attackerUnit.getTeam(),
                            attackerUnit.getAttackRange(),
                            attackerUnit.canTraverseLava(),
                            attackerUnit.hasAbilityActive("Made of Water"),
                        );
                    if (!occupied) {
                        return { completed: rangeLanded, unitIdsDied: [], animationData };
                    }
                    attackerUnit.setPosition(position.x, position.y, false);
                    dispelledSmokeCells.push(
                        ...dispelSmokeOnOccupiedCells(
                            FightStateManager.getInstance().getFightProperties().getSmokeClouds(),
                            this.grid,
                            attackerUnit.getId(),
                            cells,
                        ),
                    );

                    animationData.push({
                        toPosition: attackerUnit.getPosition(),
                        affectedUnit: attackerUnit,
                        bodyUnit: attackerUnit,
                    });

                    // Same arrival rule as a melee attack: the walk in burns before the barrel is struck, and
                    // a stack that dies in the flames never swings.
                    fireWallBurn = stationaryAttack
                        ? undefined
                        : this.burnAttackerOnFireWalls(
                              attackerUnit,
                              attackFromCell,
                              startCellsBeforeObstacleMove,
                              startBaseCellBeforeObstacleMove,
                              currentActiveKnownPaths,
                          );
                    if (fireWallBurn && attackerUnit.isDead()) {
                        return {
                            completed: true,
                            unitIdsDied: [attackerUnit.getId()],
                            animationData,
                            fireWallBurn,
                            strikeSkipped: true,
                            ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
                        };
                    }

                    this.spendObstacleHit(targetCell, isRightMountain);
                    this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
                    piercedUnitIdsDied = this.pierceScatteredObstacleBehind(
                        attackerUnit,
                        unitsHolder,
                        attackFromCell,
                        targetCell,
                        damageForAnimation,
                    );

                    if (
                        this.obstacleStillStands() &&
                        (attackerUnit.getAbility("Double Punch") ?? attackerUnit.getAbility("Crafted Double Punch"))
                    ) {
                        this.spendObstacleHit(targetCell, isRightMountain);
                        this.sceneLog.updateLog(`${attackerUnit.getName()} hit mountain`);
                    }
                } else {
                    return { completed: rangeLanded, unitIdsDied: [], animationData };
                }
            }

            // Both body-size branches above either landed the melee blow or returned, so the spin goes off here.
            const spin = this.spinAroundObstacleStrike(
                attackerUnit,
                unitsHolder,
                attackFromCell,
                stationaryAttack,
                currentActiveKnownPaths,
                damageForAnimation,
            );
            const unitIdsDied = [...piercedUnitIdsDied, ...spin.unitIdsDied];
            // Kills off an obstacle strike feed Devour Essence the way a unit strike's do.
            if (unitIdsDied.length) {
                unitsHolder.refreshStackPowerForAllUnits();
                AllAbilities.processDevourEssenceAbility(
                    attackerUnit,
                    unitIdsDied,
                    unitsHolder,
                    this.sceneLog,
                    damageForAnimation ? (damageForAnimation.secondary ??= []) : [],
                );
            }
            return {
                completed: true,
                unitIdsDied,
                animationData,
                spunObstacleCells: spin.spunObstacleCells,
                fireWallBurn,
                ...(dispelledSmokeCells.length ? { dispelledSmokeCells } : {}),
            };
        }

        return { completed: true, unitIdsDied: [], animationData };
    }
    private getAffectedUnitsAndObstacles(
        allUnits: ReadonlyMap<string, Unit>,
        cellsToPositions: [HoCMath.XY, HoCMath.XY][],
        attackerUnit: Unit,
        attackerPosition: HoCMath.XY,
        isThroughShot = false,
        isSelection = false,
        isAOEShot = false,
        hypotheticalSmokeCells?: readonly HoCMath.XY[],
        preparedHypotheticalSmokeKeys?: ReadonlySet<number>,
        preparationCapture?: IRangeAttackPreparationCapture,
    ): IRangeAttackEvaluation {
        const affectedUnitIds: string[] = [];
        const affectedUnits: Array<Unit[]> = [];
        const affectedCells: Array<HoCMath.XY[]> = [];
        const rangeAttackDivisors: number[] = [];
        let attackObstacle: IAttackObstacle | undefined;
        // Smoke (Smoke spell): once the ray has crossed ANY smoked cell, every subsequent target on this shot
        // takes half damage. The cloud is neutral — applies to ranged attacks of BOTH teams. We track the flag
        // across the whole trajectory (not per-cell) so a single arrow piercing multiple targets after the
        // smoke stays halved for all of them. Falloff has already doubled per band, and smoke doubles that
        // once more (1/1 becomes 1/2, 1/2 becomes 1/4). Farsight Quiver skips the bands, so smoke alone
        // makes its shot 1/2.
        const smokeClouds = FightStateManager.getInstance().getFightProperties().getSmokeClouds();
        // AI planning can project a not-yet-cast cloud without touching FightProperties. Hypothetical cells
        // supplement (rather than replace) live smoke, so the same evaluator is truthful in later laps too.
        const hypotheticalSmokeKeys =
            preparedHypotheticalSmokeKeys ??
            (hypotheticalSmokeCells?.length
                ? new Set(hypotheticalSmokeCells.map((cell) => SmokeClouds.key(cell)))
                : undefined);
        let pathCrossedSmoke = false;

        for (let rayIndex = 0; rayIndex < cellsToPositions.length; rayIndex += 1) {
            const cellToPosition = cellsToPositions[rayIndex];
            const cell = cellToPosition[0];
            const position = cellToPosition[1];

            if (!pathCrossedSmoke && (smokeClouds.has(cell) || hypotheticalSmokeKeys?.has(SmokeClouds.key(cell)))) {
                pathCrossedSmoke = true;
            }

            const possibleUnitId = this.grid.getOccupantUnitId(cell);
            if (possibleUnitId === "B" && !isSelection && !isAOEShot) {
                // Intercept at the actual mountain cell the shot first reaches — NOT the board centre.
                // BLOCK_CENTER now has TWO 2x2 mountains flanking a walkable corridor, so the old "centre of
                // the board, size 4" (the single big mountain) projected the block marker into the empty
                // corridor between them; a shot at the left mountain still pointed at the middle.
                const obstaclePosition = { x: position.x, y: position.y };
                attackObstacle = {
                    position: obstaclePosition,
                    size: 2,
                    distance: HoCMath.getDistance(attackerUnit.getPosition(), obstaclePosition),
                };
                break;
            }

            if (!possibleUnitId) {
                continue;
            }

            // The ray walks CELLS, so one victim can be met several times over: a 2x2 always straddles two
            // of them on a straight shot, and a rectangle standing along the lane straddles its whole long
            // side. Dedupe by unit id — the shot pierces a body once, however many of its cells it crosses.
            if ((attackerUnit && attackerUnit.getId() === possibleUnitId) || affectedUnitIds.includes(possibleUnitId)) {
                continue;
            }
            const possibleUnit = allUnits.get(possibleUnitId);
            if (!possibleUnit) {
                if (possibleUnitId === "L" || possibleUnitId === "W") {
                    affectedCells.push([cell]);
                }
                continue;
            }
            // Death can precede removal from the grid during an exchange. Corpses cannot intercept later arrows.
            if (possibleUnit.isDead()) {
                continue;
            }

            if (attackerUnit) {
                if (attackerUnit.getTeam() === possibleUnit.getTeam()) {
                    continue;
                }
            }

            let unitsThisShot: Unit[] = [];
            unitsThisShot.push(possibleUnit);
            affectedUnitIds.push(possibleUnitId);

            if (
                (attackerUnit.hasAbilityActive("Large Caliber") || attackerUnit.hasAbilityActive("Area Throw")) &&
                !possibleUnit.hasAbilityActive("Arrows Wingshield Blessing")
            ) {
                const unitIds: string[] = [possibleUnitId];

                let isCellOccupied = false;
                const possibleOccupantId = this.grid.getOccupantUnitId(cell);
                if (possibleOccupantId) {
                    if (allUnits.get(possibleOccupantId)) {
                        isCellOccupied = true;
                    }
                }

                if (isSelection || isCellOccupied) {
                    // Large Caliber / Area Throw splash the ring of the cell the shot LANDED on, so several
                    // ring cells can belong to one neighbour — two for any 2x2, two for a 1x2 lying along
                    // the ring's edge. `unitIds` (seeded with the primary victim) is what keeps the splash
                    // one hit per body rather than one hit per covered cell.
                    const cells = GridMath.getCellsAroundCell(this.gridSettings, cell);

                    for (const c of cells) {
                        const possibleUnitId = this.grid.getOccupantUnitId(c);
                        if (!possibleUnitId) {
                            continue;
                        }
                        if (unitIds.includes(possibleUnitId)) {
                            continue;
                        }

                        const possibleUnit = allUnits.get(possibleUnitId);
                        if (!possibleUnit || possibleUnit.isDead()) {
                            continue;
                        }

                        unitsThisShot.push(possibleUnit);
                        unitIds.push(possibleUnitId);
                    }

                    cells.push(cell);
                    affectedCells.push(cells);
                } else {
                    affectedCells.push([cell]);
                }
            } else {
                affectedCells.push([cell]);
            }

            affectedUnits.push(unitsThisShot);
            // Smoke halves damage by doubling the range-falloff divisor (capped at 8, same ceiling as
            // getRangeAttackDivisor). pathCrossedSmoke is sticky for the rest of this ray.
            let divisor = this.getRangeAttackDivisor(attackerUnit, position, attackerPosition);
            if (preparationCapture) {
                preparationCapture.hitRayIndices.push(rayIndex);
                preparationCapture.baseRangeAttackDivisors.push(divisor);
                preparationCapture.liveSmokeByHit.push(pathCrossedSmoke);
            }
            if (pathCrossedSmoke) {
                divisor = Math.min(8, divisor * 2);
            }
            rangeAttackDivisors.push(divisor);

            if (isThroughShot && possibleUnit.hasAbilityActive("Arrows Wingshield Blessing")) {
                break;
            }
        }

        return {
            rangeAttackDivisors,
            affectedUnits,
            affectedCells,
            attackObstacle,
        };
    }
    /**
     * Run the attacker's Fireforged Sword over every unit a SWEEPING melee ability just damaged.
     *
     * Fire Breath, Lightning Spin and Skewer Strike hit several units in one blow and report each one as
     * its own secondary-damage entry. Those entries are the only per-victim damage breakdown they produce,
     * so the blade reads them: everything appended to `secondary` since `fromIndex` whose source is one of
     * `sources` is a unit this attack hurt, and each burns for its own damage.
     *
     * Taking the index BEFORE the sweep matters — the burn pushes its own `fireforged_sword` entries onto
     * the same array, and re-reading from the start would set the same unit alight from its own fire.
     */
    private burnSweptUnitsWithFireforgedSword(
        fromUnit: Unit,
        secondary: ISecondaryDamage[],
        fromIndex: number,
        sources: readonly SecondaryDamageSource[],
        unitsHolder: UnitsHolder,
    ): IFireforgedSwordResult {
        if (!fromUnit.getBuff("Fireforged Sword")) {
            return { increaseMorale: 0, unitIdsDied: [], moraleDecreaseForTheUnitTeam: {} };
        }
        const victims = secondary
            .slice(fromIndex)
            .filter((entry) => sources.includes(entry.source))
            .map((entry) => ({ unitId: entry.unitId, amount: entry.amount, ignition: entry.ignition }));
        return AllAbilities.processFireforgedSwordOnVictims(
            fromUnit,
            victims,
            unitsHolder,
            this.sceneLog,
            this.damageStatisticHolder,
            secondary,
        );
    }
    private updateMoraleDecreaseForTheUnitTeam(
        initialRecord: Record<string, number>,
        updateBy: Record<string, number>,
    ): void {
        for (const updateByKey of Object.keys(updateBy)) {
            const updateByValue = updateBy[updateByKey];
            if (updateByValue > 0) {
                initialRecord[updateByKey] = (initialRecord[updateByKey] || 0) + updateByValue;
            }
        }
    }
}
