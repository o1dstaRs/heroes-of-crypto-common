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

/*
 * Common's AI reads its research and rollback switches from the process environment. A host that hands its bot seat to
 * another machine (the game server to a player's browser) must know that its own environment leaves every one of them
 * at its default, or the other machine would play a different bot. The pattern below is deliberately broad: a name it
 * catches by mistake only keeps the seat on its host. test/simulation/ai_environment.test.ts requires every name common
 * reads to match it.
 */

/** The shapes of every environment name common's AI, search and simulations read. */
export const AI_SETTING_NAME =
    /^(?:A19|AI|AUGCA|B2|BASE|CEM|CLASH|COHORT|FIGHT|FORCE|FP|GRID|KIT|LEAGUE|LIVETWIN|MAPS|OPT|OVERRIDE|PASSIVE|PHASE|Q2|RANDOM|REJECT|SEARCH|SIM|SYNERGY|TEAM|V0\d|VALUE)(?:_|$)|^HOC_(?:A19|BOT_SEARCH|DRAFT|FOOTPRINT|NATIVE|SIM)_/;

/**
 * Names that match the shapes but only point a host at its own files, tools or engine build; they never change what a
 * seat decides. The native rollout switches are the host's own engine, which the other machine brings itself.
 */
export const HOST_ONLY_SETTING_NAMES: ReadonlySet<string> = new Set([
    "HOC_NATIVE_FIXTURE_DIR",
    "HOC_NATIVE_ROLLOUTS",
    "HOC_NATIVE_SHADOW_DUMP_DIR",
    "HOC_NATIVE_SHADOW_RATE",
    "HOC_SIM_COMMON_SHA",
    "HOC_SIM_LIB",
]);

/** The AI switches an environment sets (non-empty), by name: empty when every one is at its default. */
export const aiSettingsSetIn = (env: Readonly<Record<string, string | undefined>>): string[] =>
    Object.keys(env)
        .filter((name) => AI_SETTING_NAME.test(name) && !HOST_ONLY_SETTING_NAMES.has(name))
        .filter((name) => (env[name] ?? "").trim() !== "")
        .sort();
