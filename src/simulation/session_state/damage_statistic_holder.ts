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

import type { IDamageStatistic } from "../../scene/scene_stats";
import type { IStatisticHolder } from "../../scene/statistic_holder_interface";

/** A live game's damage statistics (moved from the server's src/simulation/statistic_holder.ts). */
export interface IDamageStatisticHolderSnapshot {
    readonly damageStatistics: readonly IDamageStatistic[];
    readonly damageDealtLaps: readonly number[];
}

export class DamageStatisticHolder implements IStatisticHolder<IDamageStatistic> {
    private readonly damageStatistics: IDamageStatistic[];
    private readonly damageDealtLaps: Set<number>;
    public constructor() {
        this.damageStatistics = [];
        this.damageDealtLaps = new Set();
    }
    public add(singleDamageStatistic: IDamageStatistic): void {
        let added = false;
        for (const ds of this.damageStatistics) {
            if (ds.unitName === singleDamageStatistic.unitName && ds.team === singleDamageStatistic.team) {
                ds.damage += singleDamageStatistic.damage;
                added = true;
                break;
            }
        }
        if (!added) {
            this.damageStatistics.push({ ...singleDamageStatistic });
        }
        if (singleDamageStatistic.damage > 0) {
            this.damageDealtLaps.add(singleDamageStatistic.lap);
        }
    }
    public get(): IDamageStatistic[] {
        return this.damageStatistics.map((statistic) => ({ ...statistic })).sort((a, b) => b.damage - a.damage);
    }
    public has(lap: number): boolean {
        return this.damageDealtLaps.has(lap);
    }
    public clear(): void {
        this.damageStatistics.length = 0;
        this.damageDealtLaps.clear();
    }
    public snapshot(): IDamageStatisticHolderSnapshot {
        return {
            damageStatistics: this.damageStatistics.map((statistic) => ({ ...statistic })),
            damageDealtLaps: [...this.damageDealtLaps],
        };
    }
    public restore(snapshot: IDamageStatisticHolderSnapshot): void {
        this.damageStatistics.length = 0;
        this.damageStatistics.push(...snapshot.damageStatistics.map((statistic) => ({ ...statistic })));
        this.damageDealtLaps.clear();
        for (const lap of snapshot.damageDealtLaps) {
            this.damageDealtLaps.add(lap);
        }
    }
}
