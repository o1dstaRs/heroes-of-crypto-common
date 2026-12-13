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

import { AttackVals, TeamVals } from "../../generated/protobuf/v1/enums_reexports";
import { isRangedDamageCreature } from "../../ai/setup/creature_score";
import type { Grid } from "../../grid/grid";
import { ObstacleType } from "../../obstacles/obstacle_type";
import type { Unit } from "../../units/unit";
import { matrixElementOrDefault, type XY } from "../../utils/math";

export function lavaRouteSeat(left: readonly number[], right: readonly number[]) {
    if (!left.length || !right.length) return undefined;
    const leftCount = new Set(left.filter(isRangedDamageCreature)).size;
    const rightCount = new Set(right.filter(isRangedDamageCreature)).size;
    if (leftCount >= 2 && leftCount > rightCount) return TeamVals.RIGHT;
    if (rightCount >= 2 && rightCount > leftCount) return TeamVals.LEFT;
    return undefined;
}

export function canWidenLavaRoute(unit: Unit, lap: number, grid: Grid, center: readonly XY[]): boolean {
    if (lap < 1 || lap > 3 || unit.canFly() || unit.canTraverseLava()) return false;
    const type = unit.getAttackType();
    if (type !== AttackVals.MELEE && type !== AttackVals.MELEE_MAGIC) return false;

    const cells = unit.getCells();
    const steps = unit.getSteps();
    const matrix = grid.getMatrix();
    return center.some(
        (lava) =>
            matrixElementOrDefault(matrix, lava.x, lava.y, 0) === ObstacleType.LAVA &&
            cells.some((cell) => cell.y === lava.y && cell.x !== lava.x && Math.abs(lava.x - cell.x) <= steps),
    );
}
