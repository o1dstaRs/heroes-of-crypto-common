import type { IDecisionContext } from "../ai/ai_strategy";
import type { IEnumeratedCandidate } from "../ai/candidates";
import type { GameAction } from "../engine/actions";
import { getFootprintCellsForAnchor } from "../grid/grid_math";
import type { Unit } from "../units/unit";
import type { XY } from "../utils/math";

import { premiumRangeShot, type PremiumShotInterception } from "./shot_interception";

export interface PremiumTurnAssessment {
    recommended: boolean;
    purpose: "attack" | "ally-spell" | "enemy-spell" | "spell" | "move" | "wait" | "defend" | "obstacle";
    attackMode: number;
    resources: {
        usesAmmunition: boolean;
        usesSpellCharge: boolean;
        spendsSelfResurrection: boolean;
        usesHourglass: boolean;
        baseMoraleChange: number;
        baseLuckChange: number;
    };
    position?: {
        plannedAnchor: XY;
        crossesLava: boolean;
        crossesWater: boolean;
        touchingEnemies: { id: string; name: string }[];
    };
    rangedInterception?: PremiumShotInterception;
    damage?: {
        kind: "chance-weighted-shot-hp";
        enemyHpLoss: number;
        alliedHpLoss: number;
        primaryHpLoss: number;
        primaryTarget: { id: string; name: string };
        aimedTarget?: { id: string; name: string; hpLoss?: number };
        limits: string[];
    };
}

export const premiumMainAction = (candidate: IEnumeratedCandidate): GameAction | undefined =>
    candidate.actions.filter((action) => action.type !== "select_attack_type" && action.type !== "end_turn").at(-1) ??
    candidate.actions.at(-1);

export const premiumTurnAssessment = (
    unit: Unit,
    candidate: IEnumeratedCandidate,
    context: IDecisionContext,
): PremiumTurnAssessment => {
    const action = premiumMainAction(candidate);
    const target =
        action && "targetId" in action && action.targetId
            ? context.unitsHolder.getAllUnits().get(action.targetId)
            : undefined;
    const purpose: PremiumTurnAssessment["purpose"] =
        action?.type === "cast_spell"
            ? target
                ? target.getTeam() === unit.getTeam()
                    ? "ally-spell"
                    : "enemy-spell"
                : "spell"
            : action?.type === "move_unit"
              ? "move"
              : action?.type === "wait_turn"
                ? "wait"
                : action?.type === "defend_turn"
                  ? "defend"
                  : action?.type === "obstacle_attack"
                    ? "obstacle"
                    : "attack";
    const features = candidate.features;
    const assessment: PremiumTurnAssessment = {
        recommended: candidate.kind === "incumbent",
        purpose,
        attackMode:
            candidate.actions.find((action) => action.type === "select_attack_type")?.attackType ??
            unit.getAttackTypeSelection(),
        resources: {
            usesAmmunition: Boolean(features.spendsRangeShot),
            usesSpellCharge: Boolean(features.spendsSpellCharge),
            spendsSelfResurrection: Boolean(features.burnsResurrectionCharge),
            usesHourglass: Boolean(features.hourglassSpent),
            baseMoraleChange: features.moraleDelta,
            baseLuckChange: features.luckDelta,
        },
    };
    if (action && action.type !== "cast_spell") {
        const plannedAnchor =
            action.type === "move_unit"
                ? (action.path.at(-1) ?? unit.getBaseCell())
                : action.type === "melee_attack" || action.type === "obstacle_attack"
                  ? (action.attackFrom ?? unit.getBaseCell())
                  : unit.getBaseCell();
        const cells = getFootprintCellsForAnchor(plannedAnchor, unit.getFootprintWidth(), unit.getFootprintHeight());
        const touchingEnemies = [...context.unitsHolder.getAllUnits().values()]
            .filter(
                (enemy) =>
                    enemy.getTeam() !== unit.getTeam() &&
                    !enemy.isDead() &&
                    !enemy.hasBuffActive("Hidden") &&
                    !enemy.hasAbilityActive("Hidden"),
            )
            .filter((enemy) =>
                cells.some((cell) =>
                    enemy
                        .getCells()
                        .some((other) => Math.max(Math.abs(cell.x - other.x), Math.abs(cell.y - other.y)) === 1),
                ),
            )
            .map((enemy) => ({ id: enemy.getId(), name: enemy.getName() }))
            .sort((a, b) => a.id.localeCompare(b.id));
        assessment.position = {
            plannedAnchor: { ...plannedAnchor },
            crossesLava: candidate.actions.some((action) => "hasLavaCell" in action && action.hasLavaCell),
            crossesWater: candidate.actions.some((action) => "hasWaterCell" in action && action.hasWaterCell),
            touchingEnemies,
        };
    }
    const shot = candidate.shotFeatures;
    const range = action?.type === "range_attack" ? premiumRangeShot(unit, action, context) : undefined;
    if (range?.interception) {
        assessment.rangedInterception = range.interception;
        if (!range.interception.continuesAfterBarrels) assessment.purpose = "obstacle";
    }
    const primary = candidate.targetId ? context.unitsHolder.getAllUnits().get(candidate.targetId) : undefined;
    if (
        action?.type === "range_attack" &&
        range?.allowed !== false &&
        !range?.interception &&
        shot &&
        primary &&
        (!range || range.primaryTargetId === primary.getId()) &&
        !primary.isDead() &&
        !primary.hasBuffActive("Hidden") &&
        !primary.hasAbilityActive("Hidden") &&
        [shot.enemyDamage, shot.friendlyFireDamage, shot.primaryTargetDamage].every(
            (value) => Number.isFinite(value) && value >= 0,
        )
    ) {
        assessment.damage = {
            kind: "chance-weighted-shot-hp",
            enemyHpLoss: shot.enemyDamage,
            alliedHpLoss: shot.friendlyFireDamage,
            primaryHpLoss: shot.primaryTargetDamage,
            primaryTarget: { id: primary.getId(), name: primary.getName() },
            aimedTarget:
                target && target.getId() !== primary.getId()
                    ? {
                          id: target.getId(),
                          name: target.getName(),
                          hpLoss:
                              Number.isFinite(shot.aimTargetDamage) && shot.aimTargetDamage! >= 0
                                  ? shot.aimTargetDamage
                                  : undefined,
                      }
                    : undefined,
            limits: [
                "Chance-weighted current-board estimates, not a damage band or a guaranteed kill.",
                "Retaliation and secondary effects outside the candidate estimator are not included. Enemy loss can include supported Last Fuse blasts; allied loss represents friendly splash.",
            ],
        };
    }
    return assessment;
};

export const premiumAssessmentReasons = (assessment: PremiumTurnAssessment): string[] => {
    const reasons: string[] = [];
    const { resources, damage, position } = assessment;
    if (assessment.rangedInterception) {
        const interception = assessment.rangedInterception;
        reasons.push(
            interception.continuesAfterBarrels
                ? "The first projectile breaks the blocking barrel; the second continues along the line. Unit damage after interception is not estimated here."
                : "Both projectiles strike blocking barrels. This action clears cover and does not hit the unit behind them.",
        );
    }
    if (damage) {
        reasons.push(
            `Estimated enemy HP loss: about ${Math.round(damage.enemyHpLoss)} across affected enemies; first hit ${damage.primaryTarget.name}: about ${Math.round(damage.primaryHpLoss)} HP.`,
        );
        if (damage.alliedHpLoss > 0)
            reasons.push(
                `Estimated allied HP loss: about ${Math.round(damage.alliedHpLoss)} from supported friendly splash.`,
            );
        if (damage.aimedTarget)
            reasons.push(
                `Aiming at ${damage.aimedTarget.name} first hits ${damage.primaryTarget.name}; these are different stacks.`,
            );
        reasons.push(...damage.limits);
    }
    if (resources.usesAmmunition) reasons.push("Uses ranged ammunition; additional volleys can spend more arrows.");
    if (resources.usesSpellCharge) reasons.push("Uses a spell charge.");
    if (resources.spendsSelfResurrection)
        reasons.push("Spends this unit’s own resurrection charge, including its on-death resurrection.");
    if (resources.usesHourglass) reasons.push("Spends this unit’s once-per-lap hourglass.");
    if (resources.baseMoraleChange || resources.baseLuckChange)
        reasons.push(
            `Base action change: morale ${resources.baseMoraleChange > 0 ? "+" : ""}${resources.baseMoraleChange}; luck ${resources.baseLuckChange > 0 ? "+" : ""}${resources.baseLuckChange}.`,
        );
    if (position?.crossesLava)
        reasons.push("The planned path crosses lava; its effect depends on this unit’s current terrain abilities.");
    if (position?.crossesWater)
        reasons.push("The planned path crosses water; its effect depends on this unit’s current terrain abilities.");
    if (assessment.purpose === "move" && position?.touchingEnemies.length)
        reasons.push(
            `The planned footprint touches ${position.touchingEnemies.map((enemy) => enemy.name).join(", ")}; this describes position, not a forecast of their next attacks.`,
        );
    return reasons;
};
