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

import type { IDecisionContext } from "../../ai";
import { captureAITargetMemory, recordAITargetMemory, restoreAITargetMemory } from "../../ai/ai";
import type { IAIStrategy } from "../../ai/ai_strategy";
import { createDecisionPathCatalog } from "../../ai/decision_path_catalog";
import type { GameAction } from "../../engine/actions";
import type { FightProperties } from "../../fights/fight_properties";
import { FightStateManager } from "../../fights/fight_state_manager";
import type { Grid } from "../../grid/grid";
import type { PathHelper } from "../../grid/path_helper";
import type { AttackHandler } from "../../handlers/attack_handler";
import type { Unit } from "../../units/unit";
import type { UnitsHolder } from "../../units/units_holder";

import type { IBotSearchDecisionResult } from "./search_session";
import { withBotSearchEnvironment, type BotSearchProfile } from "./search_profile";

/*
 * One bot turn's decision: the strategy's policy, then (for a searching seat) the rollout search over it. Moved from the
 * server's PlaySession.runStrategyAiTurn, so a browser deciding a server bot's turn decides it the same way. Nothing is
 * applied: the caller plays the actions.
 */

/** A searched turn's journal version: the strategy's, marked as rollout-searched. */
export const RAWS_JOURNAL_SUFFIX = "+raws";

export interface IStrategyTurnBattle {
    readonly grid: Grid;
    readonly unitsHolder: UnitsHolder;
    readonly pathHelper: PathHelper;
    readonly attackHandler: AttackHandler;
    readonly fightProperties: FightProperties;
}

/** The seat's search, when it searches this turn. */
export interface IStrategyTurnSearch {
    readonly profile: BotSearchProfile;
    search(
        activeUnit: Unit,
        strategyVersion: string,
        incumbent: GameAction[],
        rootDecisionContext: IDecisionContext,
        profile: BotSearchProfile,
    ): IBotSearchDecisionResult;
}

export interface IStrategyTurnDecision {
    readonly actions: GameAction[];
    readonly journalVersion: string;
}

const lastAttackTarget = (actions: readonly GameAction[]): string | undefined => {
    const attack = [...actions]
        .reverse()
        .find((action) => action.type === "melee_attack" || action.type === "range_attack");
    return attack && (attack.type === "melee_attack" || attack.type === "range_attack") ? attack.targetId : undefined;
};

/**
 * Decide the active stack's turn. With a search, the focus-target memory ends as the chosen actions leave it: a search
 * that overrides the policy rewinds what the policy recorded and records its own attack instead.
 */
export function decideStrategyTurn(
    battle: IStrategyTurnBattle,
    strategy: IAIStrategy,
    activeUnit: Unit,
    strategyVersion: string,
    search?: IStrategyTurnSearch,
): IStrategyTurnDecision {
    const targetMemoryBeforeDecision = search ? captureAITargetMemory(battle.unitsHolder) : undefined;
    const matrix = battle.grid.getMatrix();
    const decisionContext: IDecisionContext = {
        grid: battle.grid,
        matrix,
        unitsHolder: battle.unitsHolder,
        pathHelper: battle.pathHelper,
        decisionPathCatalog: search
            ? createDecisionPathCatalog(battle.grid, battle.pathHelper, activeUnit, matrix)
            : undefined,
        attackHandler: battle.attackHandler,
        fightProperties: battle.fightProperties,
        decisionOrigin: "root",
    };

    FightStateManager.getInstance().setFightProperties(battle.fightProperties);
    decisionContext.decisionStartedAtMs = performance.now();
    let decided: GameAction[];
    try {
        decided = search
            ? withBotSearchEnvironment(search.profile, () => strategy.decideTurn(activeUnit, decisionContext))
            : strategy.decideTurn(activeUnit, decisionContext);
    } catch (err) {
        if (targetMemoryBeforeDecision) {
            restoreAITargetMemory(battle.unitsHolder, targetMemoryBeforeDecision);
        }
        throw err;
    }

    let journalVersion = strategy.version;
    if (search) {
        const incumbent = decided;
        const incumbentTargetMemory = captureAITargetMemory(battle.unitsHolder);
        const result = search.search(activeUnit, strategyVersion, incumbent, decisionContext, search.profile);
        decided = result.actions;
        journalVersion = result.searched ? `${strategy.version}${RAWS_JOURNAL_SUFFIX}` : strategy.version;
        if (decided !== incumbent) {
            restoreAITargetMemory(battle.unitsHolder, targetMemoryBeforeDecision!);
            const targetId = lastAttackTarget(decided);
            if (targetId !== undefined) {
                recordAITargetMemory(battle.unitsHolder, activeUnit.getId(), targetId);
            }
        } else {
            restoreAITargetMemory(battle.unitsHolder, incumbentTargetMemory);
        }
    }
    return { actions: decided, journalVersion };
}
