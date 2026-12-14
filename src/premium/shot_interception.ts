import { getDoubleShotAbility } from "../abilities/ability_helper";
import type { IDecisionContext } from "../ai/ai_strategy";
import type { GameAction } from "../engine/actions";
import { getCellForPosition, isRangeAttackSideSelectable, resolveRangeAttackAimEdge } from "../grid/grid_math";
import type { Unit } from "../units/unit";
import type { XY } from "../utils/math";

export interface PremiumShotInterception {
    barrelCells: XY[];
    continuesAfterBarrels: boolean;
}

export const premiumRangeShot = (
    unit: Unit,
    action: Extract<GameAction, { type: "range_attack" }>,
    context: IDecisionContext,
): { allowed: boolean; interception?: PremiumShotInterception; primaryTargetId?: string } | undefined => {
    const handler = context.attackHandler;
    if (!handler) return undefined;
    const units = context.unitsHolder.getAllUnits();
    const target = units.get(action.targetId);
    const through = unit.hasAbilityActive("Through Shot");
    const area = unit.hasAbilityActive("Large Caliber") || unit.hasAbilityActive("Area Throw");
    const edge = target
        ? resolveRangeAttackAimEdge(
              context.grid.getMatrix(),
              context.grid.getSettings(),
              target.getCells(),
              unit.getPosition(),
              unit.getTeam(),
              through,
              action.aimCell,
              action.aimSide,
              area,
          )
        : undefined;
    if (
        target &&
        !through &&
        (!edge ||
            !isRangeAttackSideSelectable(
                context.grid.getMatrix(),
                context.grid.getSettings(),
                edge.cell,
                edge.side,
                unit.getPosition(),
                target.getPosition(),
                unit.isSmallSize(),
                target.isSmallSize(),
                unit.getTeam(),
                through,
                area,
            ))
    )
        return { allowed: false };
    const aim = edge?.position ?? (through && !action.targetId ? action.targetPosition : undefined);
    if (!aim) return { allowed: false };
    const evaluation = handler.evaluateRangeAttack(units, unit, unit.getPosition(), aim, through, false, area);
    const double = getDoubleShotAbility(unit);
    const barrels =
        !area && double && context.grid.hasScatteredMountains()
            ? handler.getObstacleIntersections(unit.getPosition(), aim).slice(0, 2)
            : [];
    if (barrels.length)
        return {
            allowed: true,
            interception: {
                barrelCells: barrels.map((barrel) => getCellForPosition(context.grid.getSettings(), barrel.position)),
                continuesAfterBarrels: barrels.length === 1,
            },
        };
    return {
        allowed: evaluation.affectedUnits.some((group) => group.length > 0),
        primaryTargetId: evaluation.affectedUnits[0]?.[0]?.getId(),
    };
};

export const premiumInterceptedShotLabel = (interception: PremiumShotInterception): string => {
    const cells = interception.barrelCells.map((cell) => `(${cell.x}, ${cell.y})`).join(", ");
    return interception.continuesAfterBarrels
        ? `Clear the barrel at ${cells}, then continue firing along the marked line`
        : `Clear the barrels at ${cells}`;
};
