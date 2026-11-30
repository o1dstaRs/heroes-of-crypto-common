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

import { PBTypes } from "../generated/protobuf/v1/types";
import * as HoCLib from "../utils/lib";
import * as HoCMath from "../utils/math";
import * as HoCConstants from "../constants";
import { Grid } from "../grid/grid";
import type { ISceneLog } from "../scene/scene_log_interface";
import { Unit } from "../units/unit";
import { FightStateManager } from "../fights/fight_state_manager";
import { UnitsHolder } from "../units/units_holder";
import type { IAnimationData, ISecondaryDamage, IVisibleDamage } from "../scene/animations";
import type { IStatisticHolder } from "../scene/statistic_holder_interface";
import type { IDamageStatistic } from "../scene/scene_stats";

import { processLuckyStrikeAbility } from "./lucky_strike_ability";
import { processFleshShieldAura } from "./flesh_shield_aura_ability";
import { processPetrifyingGazeAbility } from "./petrifying_gaze_ability";
import { processRimeCharmAbility } from "./rime_charm_ability";
import { processGravechainAbility } from "./gravechain_ability";
import { processSpitBallAbility } from "./spit_ball_ability";
import { processStunAbility } from "./stun_ability";
import { processFreezeAbility } from "./freeze_ability";
import { processPoisonAuraAbility } from "./poison_aura_ability";
import { processBorrowedGraceAbility } from "./borrowed_grace_ability";
import { processDeepWoundsAbility } from "./deep_wounds_ability";

export interface IThroughShotResult {
    landed: boolean;
    unitIdsDied: string[];
    animationData: IAnimationData[];
    // Per-affected-unit damage so the client can draw a floating number on EVERY unit the shot pierced,
    // not just the aimed target. Mirrors the AOE-range payload (Large Caliber / Area Throw); without it
    // Through Shot's secondary hits deal damage but show no animation. See IVisibleDamage.splash.
    perUnitDamage: {
        unitId: string;
        position: HoCMath.XY;
        amount: number;
        unitsDied: number;
        /** Swing a Water Shield ate. The displayed amount stays 0; a Fireforged Sword burns from this. */
        ignition?: number;
    }[];
}

export function processThroughShotAbility(
    attackerUnit: Unit,
    targetUnits: Array<Unit[]>,
    currentActiveUnit: Unit,
    hoverRangeAttackDivisors: number[],
    hoverRangeAttackPosition: HoCMath.XY,
    unitsHolder: UnitsHolder,
    grid: Grid,
    sceneLog: ISceneLog,
    damageStatisticHolder: IStatisticHolder<IDamageStatistic>,
    decreaseNumberOfShots = true,
    secondaryDamage?: ISecondaryDamage[],
    damageMultiplier = 1,
    visibleDamage?: IVisibleDamage,
    hitIndex = 0,
): IThroughShotResult {
    const animationData: IAnimationData[] = [];
    const unitIdsDied: string[] = [];
    const perUnitDamage: IThroughShotResult["perUnitDamage"] = [];
    const throughShotAbility = attackerUnit.getAbility("Through Shot");
    if (
        !throughShotAbility ||
        attackerUnit.isDead() ||
        attackerUnit.isSkippingThisTurn() ||
        attackerUnit.getRangeShots() <= 0 ||
        !targetUnits.some((group) => group.some((unit) => !unit.isDead()))
    ) {
        return { landed: false, unitIdsDied, animationData, perUnitDamage };
    }

    let targetUnitUndex = 0;
    let targetUnit: Unit | undefined = undefined;

    const unitsDamaged: Unit[] = [];

    // Pierced units whose hit was fully absorbed by Water Shield — excluded from the rider pass below.

    const absorbedUnitIds = new Set<string>();
    let moraleIncreaseTotal = 0;
    const moraleDecreaseForTheUnitTeam: Record<string, number> = {};

    while (targetUnitUndex < targetUnits.length) {
        const affectedUnits = targetUnits[targetUnitUndex];
        if (affectedUnits?.length !== 1) {
            targetUnitUndex++;
            continue;
        }

        const candidateTarget = affectedUnits[0];
        if (!candidateTarget) {
            targetUnitUndex++;
            continue;
        }
        // An earlier pierced ally can redirect enough Flesh Shield damage to kill an Abomination that
        // appears later on this same trajectory. Do not hit that now-dead stack a second time (or emit
        // fake splash/stat damage for it); keep advancing the projectile through the lane.
        if (candidateTarget.isDead()) {
            targetUnitUndex++;
            continue;
        }

        const hoverRangeAttackDivisor: number | undefined = hoverRangeAttackDivisors.at(targetUnitUndex);
        if (!hoverRangeAttackDivisor) {
            targetUnitUndex++;
            continue;
        }
        targetUnitUndex++;
        targetUnit = candidateTarget;

        const isAttackMissed =
            HoCLib.getRandomInt(0, 100) <
            attackerUnit.calculateMissChance(
                targetUnit,
                FightStateManager.getInstance()
                    .getFightProperties()
                    .getAdditionalAbilityPowerPerTeam(targetUnit.getTeam()),
            );
        if (isAttackMissed) {
            sceneLog.updateLog(`${attackerUnit.getName()} misses 🏹 on ${targetUnit.getName()}`);
        } else {
            let throughShotMultiplier = attackerUnit.calculateAbilityMultiplier(
                throughShotAbility,
                FightStateManager.getInstance()
                    .getFightProperties()
                    .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
            );
            // Second volley of a Double Shot (incl. Crafted Double Shot): scale this volley by its multiplier.
            throughShotMultiplier *= damageMultiplier;
            const paralysisAttackerEffect = attackerUnit.getEffect("Paralysis");
            if (paralysisAttackerEffect) {
                throughShotMultiplier *= (100 - paralysisAttackerEffect.getPower()) / 100;
            }
            let damageFromAttack = processLuckyStrikeAbility(
                attackerUnit,
                attackerUnit.calculateAttackDamage(
                    targetUnit,
                    PBTypes.AttackVals.RANGE,
                    // The ATTACKER's team power, like every other damage path. This argument reaches
                    // getEnemyArmor -> calculateAbilityMultiplier(Piercing Spear), i.e. it scales the
                    // SHOOTER's armor-ignore; handing it the defender's team dropped the shooter's own
                    // Might synergy from its pierce (52 shown vs 39 dealt).
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(attackerUnit.getTeam()),
                    hoverRangeAttackDivisor,
                    throughShotMultiplier,
                    false,
                ),
                sceneLog,
            );
            // ARTIFACT Giant's Maul: +% non-magical AOE damage at impact (every struck unit), before status resist.
            const giantsMaulBuff = attackerUnit.getBuff("Giants Maul");
            if (giantsMaulBuff) {
                damageFromAttack = Math.floor(damageFromAttack * (1 + giantsMaulBuff.getPower() / 100));
            }
            // Through Shot is a physical line/AOE attack: status resistance hardens the victim (Mechanisms take extra).
            damageFromAttack = Math.floor(damageFromAttack * targetUnit.getPhysicalAoeDamageMultiplier());
            // Preserve this pierced unit's impact for Petrifying Gaze. Flesh Shield can redirect the base
            // projectile damage, but the gaze remains attached to the unit the projectile actually hit.
            const petrifyingGazeDamage = damageFromAttack;
            const fleshShieldResult = processFleshShieldAura(
                attackerUnit,
                targetUnit,
                damageFromAttack,
                true,
                grid,
                unitsHolder,
                sceneLog,
                damageStatisticHolder,
                secondaryDamage,
            );
            damageFromAttack = fleshShieldResult.remainingDamage;
            moraleIncreaseTotal += fleshShieldResult.increaseMorale;
            for (const unitId of fleshShieldResult.unitIdsDied) {
                if (!unitIdsDied.includes(unitId)) {
                    unitIdsDied.push(unitId);
                }
            }
            for (const [unitNameKey, moraleDecrease] of Object.entries(
                fleshShieldResult.moraleDecreaseForTheUnitTeam,
            )) {
                moraleDecreaseForTheUnitTeam[unitNameKey] =
                    (moraleDecreaseForTheUnitTeam[unitNameKey] ?? 0) + moraleDecrease;
            }
            sceneLog.updateLog(
                `${attackerUnit.getName()} 🏹 ${targetUnit.getName()} (${damageFromAttack})` +
                    HoCLib.killTag(targetUnit.calculatePossibleLosses(damageFromAttack)),
            );
            const amountAliveBeforeDamage = targetUnit.getAmountAlive();
            const positionAtImpact = { ...targetUnit.getPosition() };
            // Water Shield: captured before this pierced unit's damage lands — an absorbed sub-hit
            // applies none of the shot's on-hit riders (same rule as a missed single-target shot).
            const waterShieldAbsorbed = damageFromAttack > 0 && targetUnit.willAbsorbIncomingHit(attackerUnit);
            if (waterShieldAbsorbed) {
                absorbedUnitIds.add(targetUnit.getId());
            }
            const damageDealt = targetUnit.applyDamage(
                damageFromAttack,
                FightStateManager.getInstance().getFightProperties().getBreakChancePerTeam(attackerUnit.getTeam()),
                sceneLog,
                false,
                attackerUnit,
            );
            // Poison aura: an aura'd attacker poisons every unit the shot passes through.
            processPoisonAuraAbility(attackerUnit, targetUnit, damageDealt, sceneLog);
            damageStatisticHolder.add({
                unitName: attackerUnit.getName(),
                damage: damageDealt,
                team: attackerUnit.getTeam(),
                lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
            });
            perUnitDamage.push({
                unitId: targetUnit.getId(),
                position: positionAtImpact,
                amount: damageDealt,
                unitsDied: Math.max(0, amountAliveBeforeDamage - targetUnit.getAmountAlive()),
                // The floater shows what landed. The sword still burns from the swing the shield ate.
                ...(waterShieldAbsorbed && damageFromAttack > 0 ? { ignition: damageFromAttack } : {}),
            });
            if (!waterShieldAbsorbed) {
                const pegasusLightEffect = targetUnit.getEffect("Pegasus Light");
                if (pegasusLightEffect) {
                    attackerUnit.increaseMorale(
                        pegasusLightEffect.getPower(),
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalMoralePerTeam(attackerUnit.getTeam()),
                    );
                }
            }
            unitsDamaged.push(targetUnit);

            if (!targetUnit.isDead() && !waterShieldAbsorbed) {
                processPetrifyingGazeAbility(
                    attackerUnit,
                    targetUnit,
                    petrifyingGazeDamage,
                    sceneLog,
                    damageStatisticHolder,
                    secondaryDamage,
                    hoverRangeAttackDivisor,
                );
            }
        }

        // ABILITY Arrows Wingshield Blessing (Angel): "the owner is immune to being shot through". The bolt
        // reaches HIM — he is shot AT, and takes this hit — but it stops in his shield instead of
        // carrying on down the lane, so whatever stands behind him is spared. Placed outside the
        // hit/miss branches on purpose: his body blocks the lane whether or not the shot connected.
        if (targetUnit.hasAbilityActive("Arrows Wingshield Blessing")) {
            break;
        }
    }

    const gravechainTargets = new Set<string>();
    for (const unit of unitsDamaged) {
        if (!absorbedUnitIds.has(unit.getId())) {
            processGravechainAbility(
                attackerUnit,
                unit,
                grid,
                unitsHolder,
                sceneLog,
                currentActiveUnit,
                gravechainTargets,
                visibleDamage,
                hitIndex,
            );
        }
        if (unit.isDead()) {
            if (!unitIdsDied.includes(unit.getId())) {
                sceneLog.updateLog(`${unit.getName()} died`);
                unitIdsDied.push(unit.getId());
                moraleIncreaseTotal += HoCConstants.MORALE_CHANGE_FOR_KILL;
                const unitNameKey = `${unit.getName()}:${unit.getTeam()}`;
                moraleDecreaseForTheUnitTeam[unitNameKey] =
                    (moraleDecreaseForTheUnitTeam[unitNameKey] || 0) + HoCConstants.MORALE_CHANGE_FOR_KILL;
            }
        } else if (!absorbedUnitIds.has(unit.getId())) {
            processDeepWoundsAbility(attackerUnit, unit, currentActiveUnit, sceneLog, visibleDamage);
            processStunAbility(attackerUnit, unit, attackerUnit, sceneLog);
            processFreezeAbility(attackerUnit, unit, attackerUnit, sceneLog);
            processRimeCharmAbility(attackerUnit, unit, sceneLog, currentActiveUnit);
            processSpitBallAbility(attackerUnit, unit, currentActiveUnit, unitsHolder, grid, sceneLog);
            processBorrowedGraceAbility(attackerUnit, unit, sceneLog, currentActiveUnit, visibleDamage, hitIndex);
        }
    }

    attackerUnit.increaseMorale(
        moraleIncreaseTotal,
        FightStateManager.getInstance().getFightProperties().getAdditionalMoralePerTeam(attackerUnit.getTeam()),
    );
    unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);

    if (decreaseNumberOfShots) {
        attackerUnit.decreaseNumberOfShots();
    }
    if (targetUnit) {
        animationData.push({
            fromPosition: attackerUnit.getPosition(),
            toPosition: hoverRangeAttackPosition,
            affectedUnit: targetUnit,
        });
    }

    return { landed: true, unitIdsDied, animationData, perUnitDamage };
}
