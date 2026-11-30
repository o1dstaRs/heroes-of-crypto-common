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
import type { Grid } from "../grid/grid";
import { isCellWithinGrid } from "../grid/grid_math";
import * as HoCLib from "../utils/lib";
import * as HoCMath from "../utils/math";
import * as HoCConstants from "../constants";
import type { ISceneLog } from "../scene/scene_log_interface";
import { Unit } from "../units/unit";
import { FightStateManager } from "../fights/fight_state_manager";
import { UnitsHolder } from "../units/units_holder";
import type { IStatisticHolder } from "../scene/statistic_holder_interface";
import type { IDamageStatistic } from "../scene/scene_stats";
import type { ISecondaryDamage, IVisibleDamage } from "../scene/animations";

import { processFireShieldAbility } from "./fire_shield_ability";
import { processFleshShieldAura } from "./flesh_shield_aura_ability";
import { processOneInTheFieldAbility } from "./one_in_the_field_ability";
import { processRimeCharmAbility } from "./rime_charm_ability";
import { processGravechainAbility } from "./gravechain_ability";
import { processStunAbility } from "./stun_ability";
import { processFreezeAbility } from "./freeze_ability";
import { processBlindnessAbility } from "./blindness_ability";
import { processBoarSalivaAbility } from "./boar_saliva_ability";
import { processPetrifyingGazeAbility } from "./petrifying_gaze_ability";
import { processLuckyStrikeAbility } from "./lucky_strike_ability";
import { processShatterArmorAbility } from "./shatter_armor_ability";
import { processRapidChargeAbility } from "./rapid_charge_ability";
import { processPenetratingBiteAbility } from "./penetrating_bite_ability";
import { processPegasusLightAbility } from "./pegasus_light_ability";
import { processParalysisAbility } from "./paralysis_ability";
import { hasAnyDeepWoundsAbility, processDeepWoundsAbility } from "./deep_wounds_ability";
import { processMinerAbility } from "./miner_ability";
import { processAggrAbility } from "./aggr_ability";
import { processDullingDefenseAblity } from "./dulling_defense_ability";
import { processPoisonAuraAbility } from "./poison_aura_ability";

export interface ILightningSpinResult {
    landed: boolean;
    unitIdsDied: string[];
    missedUnitIds: string[];
}

/**
 * The cemetery barrels a Lightning Spin knocks down: every standing scattered stone in the ring the spin sweeps
 * for enemies (UnitsHolder.cellsAroundUnit, attack geometry), in ring order. The spin is one radial impact, so a
 * barrel beside the attacker breaks whether the blow itself was aimed at a unit or at a barrel — the aimed
 * barrel is in the ring too, the caller decides what to report it as. Classic 2x2 mountains keep their own hit
 * counters and are never swept.
 */
export function lightningSpinObstacleCells(
    fromUnit: Unit,
    unitsHolder: UnitsHolder,
    grid: Grid,
    attackFromCell: HoCMath.XY,
): HoCMath.XY[] {
    if (!grid.hasScatteredMountains() || !fromUnit.hasAbilityActive("Lightning Spin")) {
        return [];
    }
    const settings = grid.getSettings();
    return unitsHolder
        .cellsAroundUnit(fromUnit, true, attackFromCell)
        .filter(
            (cell) =>
                isCellWithinGrid(settings, cell) &&
                grid.isScatteredMountainCell(cell) &&
                grid.getOccupantUnitId(cell) === "B",
        );
}

export function processLightningSpinAbility(
    fromUnit: Unit,
    sceneLog: ISceneLog,
    unitsHolder: UnitsHolder,
    rapidChargeCells: number,
    damageStatisticHolder: IStatisticHolder<IDamageStatistic>,
    attackFromCell?: HoCMath.XY,
    isAttack = true,
    secondaryDamage?: ISecondaryDamage[],
    grid?: Grid,
    // The unit whose turn it is. A retaliating spin also strikes the attacker, and a Stun, Freeze or Rime Charm
    // landed on it then gets the extra lap every effect landed mid-turn gets.
    currentActiveUnit: Unit = fromUnit,
    gravechainTargets = new Set<string>(),
    visibleDamage?: IVisibleDamage,
    hitIndex = 0,
): ILightningSpinResult {
    const unitIdsDied: string[] = [];
    const missedUnitIds: string[] = [];
    let lightningSpinLanded = false;
    const lightningSpinAbility = fromUnit.getAbility("Lightning Spin");

    if (lightningSpinAbility) {
        const unitsDead: Unit[] = [];
        const wasDead: Unit[] = [];
        // A unit Terrifying Gaze forbids this one to attack is left out of the spin as well.
        const nearbyEnemies = unitsHolder
            .allEnemiesAroundUnit(fromUnit, isAttack, attackFromCell)
            .filter((enemy) => !fromUnit.cannotAttackUnitId(enemy.getId()));
        // Lightning Spin is one radial impact. As with range splash, resolve any Flesh Shield owners
        // caught in it before their protected allies so the owner's direct hit reserves HP and cannot
        // disappear merely because grid-neighbour iteration returned an ally first.
        const enemyList = [
            ...nearbyEnemies.filter((unit) => unit.hasAbilityActive("Flesh Shield Aura")),
            ...nearbyEnemies.filter((unit) => !unit.hasAbilityActive("Flesh Shield Aura")),
        ];
        let actionString: string;
        if (isAttack) {
            actionString = "attk";
        } else {
            actionString = "resp";
        }
        const enemyIdDamageFromAttack: Map<string, number> = new Map();

        const commonAbilityMultiplier = processRapidChargeAbility(fromUnit, rapidChargeCells);
        let increaseMoraleTotal = 0;

        const moraleDecreaseForTheUnitTeam: Record<string, number> = {};

        for (const enemy of enemyList) {
            if (enemy.isDead()) {
                wasDead.push(enemy);
                continue;
            }

            const isAttackMissed =
                HoCLib.getRandomInt(0, 100) <
                fromUnit.calculateMissChance(
                    enemy,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(enemy.getTeam()),
                );

            if (fromUnit.hasStatusApplied("Cowardice") && fromUnit.getCumulativeHp() < enemy.getCumulativeHp()) {
                continue;
            }

            if (isAttackMissed) {
                missedUnitIds.push(enemy.getId());
                sceneLog.updateLog(
                    `${fromUnit.getName()} misses ⚔️ ${actionString === "attk" ? "on" : "resp on"} ${enemy.getName()}`,
                );
                continue;
            }

            let abilityMultiplier =
                fromUnit.calculateAbilityMultiplier(
                    lightningSpinAbility,
                    FightStateManager.getInstance()
                        .getFightProperties()
                        .getAdditionalAbilityPowerPerTeam(fromUnit.getTeam()),
                ) * commonAbilityMultiplier;
            const paralysisAttackerEffect = fromUnit.getEffect("Paralysis");
            if (paralysisAttackerEffect) {
                abilityMultiplier *= (100 - paralysisAttackerEffect.getPower()) / 100;
            }

            const deepWoundsEffect = enemy.getEffect("Deep Wounds");
            if (deepWoundsEffect && hasAnyDeepWoundsAbility(fromUnit)) {
                abilityMultiplier *= 1 + deepWoundsEffect.getPower() / 100;
            }

            let damageFromAttack =
                processLuckyStrikeAbility(
                    fromUnit,
                    // (target, attack type, the team's ability power, divisor 1, the spin's multiplier): the multiplier
                    // used to land in the DIVISOR slot, so a weak stack spun harder than a full one.
                    fromUnit.calculateAttackDamage(
                        enemy,
                        PBTypes.AttackVals.MELEE,
                        FightStateManager.getInstance()
                            .getFightProperties()
                            .getAdditionalAbilityPowerPerTeam(fromUnit.getTeam()),
                        1,
                        abilityMultiplier,
                    ),
                    sceneLog,
                ) + processPenetratingBiteAbility(fromUnit, enemy);

            // ARTIFACT Giant's Maul: +% non-magical AOE damage at impact to every struck unit (Lightning Spin
            // hits many), before the status-resistance reduction below.
            const giantsMaulBuff = fromUnit.getBuff("Giants Maul");
            if (giantsMaulBuff) {
                damageFromAttack = Math.floor(damageFromAttack * (1 + giantsMaulBuff.getPower() / 100));
            }
            // ARTIFACT Broken Aegis: the victim takes reduced damage from area attacks.
            const aegisShieldBuff = enemy.getBuff("Broken Aegis");
            if (aegisShieldBuff) {
                damageFromAttack = Math.floor(damageFromAttack * (1 - aegisShieldBuff.getPower() / 100));
            }

            // Status resistance hardens the victim vs physical AOE (Mechanisms take extra).
            damageFromAttack = Math.floor(damageFromAttack * enemy.getPhysicalAoeDamageMultiplier());

            // Flesh Shield redirects only the spin's base damage. Any Petrifying Gaze proc still resolves
            // from the original impact against the enemy that was actually struck.
            const petrifyingGazeDamage = damageFromAttack;

            if (grid) {
                const fleshShieldResult = processFleshShieldAura(
                    fromUnit,
                    enemy,
                    damageFromAttack,
                    false,
                    grid,
                    unitsHolder,
                    sceneLog,
                    damageStatisticHolder,
                    secondaryDamage,
                );
                damageFromAttack = fleshShieldResult.remainingDamage;
                increaseMoraleTotal += fleshShieldResult.increaseMorale;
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
            }

            const positionAtImpact = { ...enemy.getPosition() };
            const amountAliveBefore = enemy.getAmountAlive();
            // Water Shield: captured before the spin's damage lands on this enemy — an absorbed sub-hit
            // applies none of the on-hit riders below (same rule as a missed single-target blow).
            const waterShieldAbsorbed = damageFromAttack > 0 && enemy.willAbsorbIncomingHit(fromUnit);
            const damageDealt = enemy.applyDamage(
                damageFromAttack,
                FightStateManager.getInstance().getFightProperties().getBreakChancePerTeam(fromUnit.getTeam()),
                sceneLog,
                false,
                fromUnit,
            );
            // Poison aura: an aura'd attacker poisons every enemy caught in the spin.
            processPoisonAuraAbility(fromUnit, enemy, damageDealt, sceneLog);
            damageStatisticHolder.add({
                unitName: fromUnit.getName(),
                damage: damageDealt,
                team: fromUnit.getTeam(),
                lap: FightStateManager.getInstance().getFightProperties().getCurrentLap(),
            });
            secondaryDamage?.push({
                source: "lightning_spin",
                unitId: enemy.getId(),
                position: positionAtImpact,
                amount: damageDealt,
                unitsDied: Math.max(0, amountAliveBefore - enemy.getAmountAlive()),
                // The floater shows what landed. The sword still burns from the swing the shield ate.
                ...(waterShieldAbsorbed && damageFromAttack > 0 ? { ignition: damageFromAttack } : {}),
            });
            const unitsKilled = Math.max(0, amountAliveBefore - enemy.getAmountAlive());
            enemyIdDamageFromAttack.set(enemy.getId(), damageFromAttack);
            if (!waterShieldAbsorbed) {
                const pegasusLightEffect = enemy.getEffect("Pegasus Light");
                if (pegasusLightEffect) {
                    increaseMoraleTotal += pegasusLightEffect.getPower();
                }
            }

            sceneLog.updateLog(
                `${fromUnit.getName()} ${isAttack ? "⚔️" : "resp"} ${enemy.getName()} (${damageFromAttack})` +
                    HoCLib.killTag(unitsKilled),
            );

            if (grid && !waterShieldAbsorbed) {
                processGravechainAbility(
                    fromUnit,
                    enemy,
                    grid,
                    unitsHolder,
                    sceneLog,
                    currentActiveUnit,
                    gravechainTargets,
                    visibleDamage,
                    hitIndex,
                );
            }
            if (enemy.isDead()) {
                unitsDead.push(enemy);
            } else if (!waterShieldAbsorbed) {
                // check all the possible modificators here
                // just in case if we have more inherited/stolen abilities
                processMinerAbility(fromUnit, enemy, sceneLog);
                processStunAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processFreezeAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processRimeCharmAbility(fromUnit, enemy, sceneLog, currentActiveUnit);
                processDullingDefenseAblity(fromUnit, enemy, sceneLog);
                processPetrifyingGazeAbility(
                    fromUnit,
                    enemy,
                    petrifyingGazeDamage,
                    sceneLog,
                    damageStatisticHolder,
                    secondaryDamage,
                );
                processBoarSalivaAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processAggrAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processDeepWoundsAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processPegasusLightAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                processParalysisAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                if (isAttack) {
                    processShatterArmorAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                } else {
                    processBlindnessAbility(fromUnit, enemy, currentActiveUnit, sceneLog);
                }
            }
            // Gaze resolves after the base hit. If it petrified the last creature, include that death in
            // the same spin's unit/morale bookkeeping just like a death from the base damage.
            if (enemy.isDead() && !unitsDead.includes(enemy)) {
                unitsDead.push(enemy);
            }
        }

        for (const enemy of enemyList) {
            if (!wasDead.includes(enemy)) {
                const damageFromAttack = enemyIdDamageFromAttack.get(enemy.getId());
                if (damageFromAttack) {
                    // Pass the visible-damage list so the reflected burn reaches the client. Without it the
                    // spinner lost HP (or died) to the shield with no number, flame or death shown.
                    const fireShieldResult = processFireShieldAbility(
                        enemy,
                        fromUnit,
                        sceneLog,
                        damageFromAttack,
                        unitsHolder,
                        damageStatisticHolder,
                        secondaryDamage,
                    );

                    if (fireShieldResult.increaseMorale) {
                        enemy.increaseMorale(
                            fireShieldResult.increaseMorale,
                            FightStateManager.getInstance()
                                .getFightProperties()
                                .getAdditionalMoralePerTeam(enemy.getTeam()),
                        );
                    }

                    for (const [unitNameKey, moraleDecrease] of Object.entries(
                        fireShieldResult.moraleDecreaseForTheUnitTeam,
                    )) {
                        moraleDecreaseForTheUnitTeam[unitNameKey] =
                            (moraleDecreaseForTheUnitTeam[unitNameKey] ?? 0) + moraleDecrease;
                    }

                    for (const uId of fireShieldResult.unitIdsDied) {
                        if (!unitIdsDied.includes(uId)) {
                            unitIdsDied.push(uId);
                        }
                    }
                }
            }
        }

        for (const unitDead of unitsDead) {
            if (!unitIdsDied.includes(unitDead.getId())) {
                sceneLog.updateLog(`${unitDead.getName()} died`);
                unitIdsDied.push(unitDead.getId());
                increaseMoraleTotal += HoCConstants.MORALE_CHANGE_FOR_KILL;
                const unitNameKey = `${unitDead.getName()}:${unitDead.getTeam()}`;
                moraleDecreaseForTheUnitTeam[unitNameKey] =
                    (moraleDecreaseForTheUnitTeam[unitNameKey] || 0) + HoCConstants.MORALE_CHANGE_FOR_KILL;
            }
        }

        if (!isAttack) {
            processOneInTheFieldAbility(fromUnit);
        }

        lightningSpinLanded = true;

        if (!fromUnit.isDead()) {
            fromUnit.increaseMorale(
                increaseMoraleTotal,
                FightStateManager.getInstance().getFightProperties().getAdditionalMoralePerTeam(fromUnit.getTeam()),
            );
        }

        unitsHolder.decreaseMoraleForTheSameUnitsOfTheTeam(moraleDecreaseForTheUnitTeam);
    }

    return { landed: lightningSpinLanded, unitIdsDied, missedUnitIds };
}
