import { PBTypes } from "../generated/protobuf/v1/types";
import type { Unit } from "../units/unit";
import { getDistance } from "../utils/math";

export const SATYR_HELPING_HAND_POLICY_ID = "a19-satyr-helping-hand-v2";

export function isLevelOneMelee(level: number, attackType: number): boolean {
    return (
        level === PBTypes.UnitLevelVals.FIRST &&
        (attackType === PBTypes.AttackVals.MELEE || attackType === PBTypes.AttackVals.MELEE_MAGIC)
    );
}

export function isSatyrHelpingHandRecipient(unit: Unit): boolean {
    return !unit.isSummoned() && unit.getAmountAlive() > 1 && isLevelOneMelee(unit.getLevel(), unit.getAttackType());
}

/** Cheap timing for native decisions and rollouts. The root support pass checks actual paths and shots. */
export function satyrHelpingHandContactSoon(ally: Unit, enemies: readonly Unit[]): boolean {
    const cell = ally.getBaseCell();
    return enemies.some((enemy) => {
        const distance = getDistance(cell, enemy.getBaseCell());
        return (
            distance <= Math.max(ally.getSteps(), enemy.getSteps()) + 2 ||
            (enemy.getAttackType() === PBTypes.AttackVals.RANGE &&
                enemy.getRangeShots() > 0 &&
                distance <= enemy.getRangeShotDistance())
        );
    });
}
