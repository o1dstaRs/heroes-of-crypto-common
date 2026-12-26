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

import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import { buildV08A13SearchEnvironment } from "../../ai/versions/v0_8_a13_profile";
import { buildV08A19SearchEnvironment, V08_A19_CANDIDATE_ID } from "../../ai/versions/v0_8_a19_profile";
import type { ISearchLeafNet } from "../fight_net";
import type { ILookaheadDeps, INativeHarness } from "../lookahead";
import type { ISearchMatchInfo, SearchDriver } from "../search_driver";
import { createV08A13SearchDriver, withScopedAIEnvironment } from "../v0_8_a13_search";
import { createV08A19SearchDriver } from "../v0_8_a19_search";
import { createV08A19DeepFitSearchDriver } from "../v0_8_a19_deep_fit";

import type { IBrainSearchLevel } from "./deepening_search";
import type { IReplyTreeSearch } from "./reply_tree_search";

/*
 * The bot seat's search profile: its identity, its scoped AI environment and the stock and deep-fit driver factories.
 * Moved from the server (src/api/game/v1/bot_search.ts) so a browser's bot seat builds the same search. What only a host
 * decides (environment variables, configuration, the seat's difficulty tier) stays with the host, which passes it in.
 */

export const BOT_SEARCH_AI_VERSION = "v0.8";
/**
 * Server-side timing circuit: a searched turn slower than this delegates the rest of the match to the driver's
 * own bounded timing policy. Sized above the 4,000 ms think budget of the bot seat's deep-fit search (the stock
 * search keeps its 1,000 ms deadline and 1,500 ms breaker), so an ordinary decision never trips it.
 */
export const BOT_SEARCH_CIRCUIT_BREAKER_MS = 6000;
export const BOT_SEARCH_PROFILE_ENV = "HOC_BOT_SEARCH_PROFILE" as const;
export const BOT_SEARCH_A13_FALLBACK_PROFILE = "a13" as const;
/** Stable server identity for the promoted A19 profile behind the v0.8 wire version. */
export const BOT_SEARCH_PRODUCTION_PROFILE = V08_A19_CANDIDATE_ID;
export type A19Profile = typeof BOT_SEARCH_PRODUCTION_PROFILE;
export type BotSearchProfile = typeof BOT_SEARCH_A13_FALLBACK_PROFILE | A19Profile;
/**
 * Each suffix is one adopted layer. `striker-rush-v1` is the draft and setup policy of common profile v15,
 * `shooterless-v1` the upgrade rule of profile v16, `matchup-v1` the opponent-aware striker draft of profile v17,
 * `rush-mixed-v1` the rush against mixed armies of profile v18, `one-shooter-v1` its extension to a single
 * shooter in profile v19 and `tier2-striker-v1` the Tier-2 pick of profile v20. None of those changes the search
 * itself; `keep-attack-v1` (profile v21) does: a melee unit keeps attacking instead of only walking up, and
 * `rejection-fixes-v1` (profile v22) keeps decisions to actions the engine accepts, and `deep-fit-v1` (profile v23)
 * gives bot seats the deep search where it fits their think budget; `wild-regen-v1` (profile v24) gives the Troll's
 * Wild Regeneration only to stronger creatures, and `decoy-aware-v1` (profile v25) stops melee strikes on one-model
 * decoys while a real stack is strikable. `bot-ban-queen-v1` (profile v38) is the AI seat's pre-game ban of the
 * Arachna Queen against a human (pick_factory.ts aiSeatRankedBan), which changes the drafts it plays, and
 * `close-screen-v1` (profile v39) splits an army that must close on public shooters into its fastest cheap body
 * (play_session.ts planAiTacticalSplits), which changes the openings it plays. Profile v40's
 * `barrel-engagement-advance-v1` adds an advance toward the main fight to the neutral barrel comparison. A decision
 * made by an army, or with an
 * upgrade plan, that the older profile would never have fielded is not comparable with one that was, so the
 * revision moves with each.
 */
export const BOT_SEARCH_PRODUCTION_REVISION =
    "a19-neural-r2-placement-v2-unit-support-v2-barrel-v1-nightmare-v1-terrain-v1-delivery-v1-sniper-v1-neutral-barrel-v1-striker-rush-v1-shooterless-v1-matchup-v1-rush-mixed-v1-one-shooter-v1-tier2-striker-v1-keep-attack-v1-rejection-fixes-v1-deep-fit-v1-wild-regen-v1-decoy-aware-v1-counter-draft-v1-lava-map-v1-valkyrie-striker-v1-deep-fit-4000-v1-stock-deadline-v1-wait-clock-v1-carrier-cohesion-v2-queen-counter-v1-closing-pick-synergy-v1-split-screen-v1-shield-screen-v1-counter-model-v2-bot-ban-queen-v1-close-screen-v1-barrel-engagement-advance-v1-thunderbird-fort-counter-v1" as const;

const BOT_SEARCH_ENVIRONMENTS = withScopedAIEnvironment({ V08_A19_SEARCH_ENV_OVERRIDES: undefined }, () =>
    Object.freeze({
        a13: Object.freeze({
            ...buildV08A13SearchEnvironment(),
            SEARCH_A19_CERTIFIED_TIGHT_BOUNDS: undefined,
            V08_A19_SEARCH_ENV_OVERRIDES: undefined,
        }),
        a19: Object.freeze({
            ...buildV08A19SearchEnvironment(),
            SEARCH_A19_MATERIAL_ARBITRATION: "ties",
            SEARCH_A19_CERTIFIED_SELECTION_BOUNDS: "1",
            SEARCH_A19_CERTIFIED_TIGHT_BOUNDS: "1",
            SEARCH_A19_ROLLOUT_ALLOCATION: "uniform",
            SEARCH_V08_RANKED_REPLAY_TIEBREAK_EPSILON: "0",
            V08_FLYER_BACKLINE_PRIORITY_LEFT: "0",
            V08_FLYER_BACKLINE_PRIORITY_RIGHT: "0",
            V08_A19_SEARCH_ENV_OVERRIDES: undefined,
        }),
    }),
);

export const botSearchProfileRevision = (profile: BotSearchProfile): string =>
    profile === BOT_SEARCH_PRODUCTION_PROFILE ? BOT_SEARCH_PRODUCTION_REVISION : profile;

export const withBotSearchEnvironment = <T>(profile: BotSearchProfile, run: () => T): T =>
    withScopedAIEnvironment(BOT_SEARCH_ENVIRONMENTS[profile], run);

export const isA19Profile = (profile: BotSearchProfile): profile is A19Profile =>
    profile === BOT_SEARCH_PRODUCTION_PROFILE;

/**
 * Resolve one immutable bot profile for placement, combat policy, and rollout search. Production ignores
 * the development selector and stays pinned to the stable A19 identity. Non-production runs may still select
 * a13 for comparison and rollback verification. The host reads `value` (HOC_BOT_SEARCH_PROFILE) and `isProduction`.
 */
export const parseBotSearchProfile = (value: string | undefined, isProduction: boolean): BotSearchProfile => {
    if (isProduction) {
        return BOT_SEARCH_PRODUCTION_PROFILE;
    }
    const normalized = value?.trim().toLowerCase();
    if (!normalized) {
        return BOT_SEARCH_PRODUCTION_PROFILE;
    }
    if (normalized === BOT_SEARCH_A13_FALLBACK_PROFILE) {
        return BOT_SEARCH_A13_FALLBACK_PROFILE;
    }
    if (normalized === BOT_SEARCH_PRODUCTION_PROFILE) {
        return BOT_SEARCH_PRODUCTION_PROFILE;
    }
    throw new Error(`bot_search_profile_not_supported:${value}`);
};

export interface IBotSearchDriverOptions {
    /** A bot seat's own search: the deep A19 search where it fits the think budget (a19-deep-fit-v1). */
    deepFit?: boolean;
    /** The searched seat facing a ranged lead in the public Lava opening, if any. */
    lavaRouteTeam?: TeamType;
    /** Reuse completed native samples within a turn. A team limits the option to that research seat. */
    nativeRolloutReuse?: boolean | TeamType;
    /** Play the finalist pass after the ladder (./finalist_pass.ts). A team limits the option to that research seat. */
    finalistPass?: boolean | TeamType;
    /** The fight value net that judges the native rollouts (../fight_net.ts); absent: the search's own leaf. */
    leafNet?: ISearchLeafNet;
    /** Search with the reply tree instead of the ladder (./reply_tree_search.ts), a study's with its own numbers. */
    replyTree?: boolean | IReplyTreeSearch;
    /** The ladder after the stock search; absent: BRAIN_SEARCH_LEVELS (./deepening_search.ts). */
    levels?: readonly IBrainSearchLevel[];
}

export type BotSeatSearchDriver = Pick<SearchDriver, "chooseDecision" | "onFightReady" | "onMatchEnd">;

/**
 * Construct the selected fixed, measured v0.8 SearchDriver regardless of simulation environment. Production
 * is pinned to the promoted A19 profile; local runs may explicitly compare the frozen a13 fallback.
 */
export const createBotSearchDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
): SearchDriver => {
    if (version !== BOT_SEARCH_AI_VERSION) {
        throw new Error(`bot_search_version_not_enabled:${version}`);
    }
    return withBotSearchEnvironment(profile, () =>
        profile === BOT_SEARCH_PRODUCTION_PROFILE
            ? createV08A19SearchDriver(deps, match)
            : createV08A13SearchDriver(deps, match),
    );
};

/**
 * The search a seat consults: a bot seat on the production profile asks for `deepFit` and receives the deep-fit
 * driver; everything else, Premium advice included, keeps the stock driver of {@link createBotSearchDriver}.
 */
export const createBotSeatSearchDriver = (
    deps: ILookaheadDeps,
    match: ISearchMatchInfo,
    version: string,
    profile: BotSearchProfile,
    options: IBotSearchDriverOptions = {},
): BotSeatSearchDriver => {
    if (!options.deepFit || profile !== BOT_SEARCH_PRODUCTION_PROFILE) {
        return createBotSearchDriver(deps, match, version, profile);
    }
    if (version !== BOT_SEARCH_AI_VERSION) {
        throw new Error(`bot_search_version_not_enabled:${version}`);
    }
    return withBotSearchEnvironment(profile, () => createV08A19DeepFitSearchDriver(deps, match));
};

export const NATIVE_ROLLOUTS_ENV = "HOC_NATIVE_ROLLOUTS" as const;

/**
 * The harness facts of the server's bot-search deps for common's native rollout banks (docs/native_rollouts.md): the
 * server's engine path, summons named from the deterministic uuid sequence, which carries over between rollouts.
 */
export const SERVER_NATIVE_HARNESS: Readonly<INativeHarness> = Object.freeze({
    summonIds: "uuidSequence",
    summonScope: "call",
    engine: "server",
});

/**
 * Live bot seats and Premium attach the native harness only when the host asks for native rollouts explicitly
 * (`HOC_NATIVE_ROLLOUTS` 1, on or shadow). Unset, 0 or anything else attaches none, so every bank stays in TypeScript
 * whatever library the installed common package finds. Research requests the harness itself (ai_iteration).
 */
export const nativeHarnessForMode = (raw: string | undefined): Readonly<INativeHarness> | undefined => {
    const mode = (raw ?? "").trim().toLowerCase();
    return mode === "1" || mode === "on" || mode === "shadow" ? SERVER_NATIVE_HARNESS : undefined;
};
