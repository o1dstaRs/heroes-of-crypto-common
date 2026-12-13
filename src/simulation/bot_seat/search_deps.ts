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

import type { IAIStrategy } from "../../ai/ai_strategy";
import type { GameActionEngine } from "../../engine/action_engine";
import type { TurnEngine } from "../../engine/turn_engine";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import type { IDamageStatistic } from "../../scene/scene_stats";
import type { ILookaheadDeps, INativeHarness } from "../lookahead";
import type { IBattleHost } from "../session_state/battle_host";
import type { IDamageStatisticHolderSnapshot } from "../session_state/damage_statistic_holder";

/*
 * What a bot seat's search runs on in a live game (moved from the server's PlaySession.createBotSearchDeps): the game's
 * battle and engines, the rollout strategies and the damage statistics a rollout must leave as it found them.
 */

export interface IBattleSearchDepsOptions {
    readonly engine: GameActionEngine;
    readonly turnEngine: TurnEngine;
    readonly strategyForTeam: (team: TeamType) => IAIStrategy;
    readonly setActiveUnitId: (unitId: string) => void;
    readonly nativeHarness?: Readonly<INativeHarness>;
}

export const createBattleSearchDeps = (battle: IBattleHost, options: IBattleSearchDepsOptions): ILookaheadDeps => {
    let statsSnapshot: IDamageStatisticHolderSnapshot | undefined;
    let statsToken: IDamageStatistic[] | undefined;
    const stats = battle.damageStatisticHolder;
    return {
        engine: options.engine,
        turnEngine: options.turnEngine,
        grid: battle.grid,
        unitsHolder: battle.unitsHolder,
        fightProperties: battle.fightProperties,
        pathHelper: battle.pathHelper,
        attackHandler: battle.attackHandler,
        strategyForTeam: options.strategyForTeam,
        getActiveUnitId: () => battle.getActiveUnitId(),
        setActiveUnitId: options.setActiveUnitId,
        damageDealtThisLap: () => stats.has(battle.fightProperties.getCurrentLap()),
        captureDamageStats: () => {
            statsSnapshot = stats.snapshot();
            statsToken = statsSnapshot.damageStatistics.map((statistic) => ({ ...statistic }));
            return statsToken;
        },
        restoreDamageStats: (saved) => {
            if (statsSnapshot && statsToken === saved) {
                stats.restore(statsSnapshot);
                return;
            }
            stats.clear();
            for (const stat of saved) {
                stats.add({ ...stat });
            }
        },
        ...(options.nativeHarness ? { nativeHarness: options.nativeHarness } : {}),
    };
};
