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
import { createV08A19Strategy } from "../../ai/versions/v0_8_a19_profile";

import {
    BOT_SEARCH_AI_VERSION,
    BOT_SEARCH_PRODUCTION_PROFILE,
    isA19Profile,
    type A19Profile,
    type BotSearchProfile,
} from "./search_profile";

/*
 * The A19 composite a persistent v0.8 bot seat plays (moved from the server's src/api/game/v1/bot_research_strategy.ts).
 */

export interface IA19ResearchStrategy extends IAIStrategy {
    getLastPlacementAudit(): { readonly treatmentApplied: boolean } | undefined;
}

export type A19ResearchStrategyFactory = (
    splitChildUnitIds: readonly string[],
    profile: A19Profile,
) => IA19ResearchStrategy;

/**
 * Materialize one fresh A19 composite per persistent bot team so placement-derived state is never shared
 * across matches: exact -> Boar/Battle-Mage flank -> compact -> ranked -> fresh-v0.8.
 */
export const createA19ResearchStrategy: A19ResearchStrategyFactory = (_splitChildUnitIds, profile) => {
    if (profile === BOT_SEARCH_PRODUCTION_PROFILE) {
        return createV08A19Strategy();
    }
    throw new Error(`a19_research_profile_not_supported:${String(profile)}`);
};

/** Only persistent v0.8 seats receive the A19 composite. */
export const a19ResearchStrategyEnabled = (
    persistentAi: boolean,
    seatStrategyVersion: string | undefined,
    strategyVersion: string,
    profile: BotSearchProfile,
): boolean =>
    persistentAi &&
    seatStrategyVersion === BOT_SEARCH_AI_VERSION &&
    strategyVersion === BOT_SEARCH_AI_VERSION &&
    isA19Profile(profile);
