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

/**
 * The reply model of a finalist pass's rollouts (./bot_seat/finalist_pass.ts). In an ordinary rollout both sides play
 * their v0.8 script. With a reply model, an enemy of the searching unit that is no shooter thinks before it moves in the
 * rollout's first `first` unit-turns: its candidates (REPLY_ENUMERATION) are each applied and scored by the leaf, the
 * script's move and the best others, REPLY_SHORTLIST in all, are played REPLY_ROLLOUTS times for `horizon` further
 * unit-turns on the script, and the best replaces the script's move when it leads by more than REPLY_GATE. Every
 * unit-turn of those nested games, and every candidate the leaf scored, counts as a rollout turn.
 *
 * SearchDriver.replyLookahead plays it in TypeScript; zig/src/rollout.zig ReplyModel is the native twin, which a request
 * names in its `reply` field. Its constants must match these.
 */
export interface ISearchReplyModel {
    /** Unit-turns the look-ahead plays after a candidate. */
    readonly horizon: number;
    /** Only in the rollout's first this many unit-turns after the root candidate. */
    readonly first: number;
}

/** enumerateCandidates' options for the look-ahead (rollout.zig REPLY_OPTIONS). */
export const REPLY_ENUMERATION = {
    maxMoveDestinations: 6,
    maxMeleePairs: 10,
    maxShotAims: 6,
    maxAreaThrowCells: 4,
    enrichIncumbentMetadata: true,
} as const;
export const REPLY_SHORTLIST = 6;
export const REPLY_ROLLOUTS = 2;
export const REPLY_GATE = 0.03;

/** The nested games' seed: (seedBase * 0x9e3779b1 + r * 0x27d4eb2f + call * 0x85ebca6b) >>> 0 (rollout.zig replySeed). */
export function replySeed(seedBase: number, r: number, call: number): number {
    return (Math.imul(seedBase >>> 0, 0x9e3779b1) + Math.imul(r, 0x27d4eb2f) + Math.imul(call, 0x85ebca6b)) >>> 0;
}
