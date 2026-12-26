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
 * One search tree over a root's candidates (SearchDriver.growReplyTree). The candidates share `games` rollouts, and each
 * goes to the candidate that looks best so far, with a bonus for the ones tried little. In a rollout's first `depth`
 * unit-turns the unit to move, of either side, chooses among its options the same way: by the fight net's word on them and
 * by the rollouts that took them. The scripts play the rest, and the net judges the game.
 *
 * Only the native library grows it (zig/src/reply_tree.zig, `tree` of a rollouts request): there is no TypeScript twin.
 */
export interface ISearchReplyTree {
    /** Rollouts the candidates share, and the most one of them gets. */
    readonly games: number;
    readonly most: number;
    /** Every candidate's estimate from an earlier pass: each counts as `faith` rollouts. */
    readonly priors: readonly number[];
    readonly faith: number;
    /** The earlier pass played a candidate's first `from` chance indexes, so its rollouts here begin after them. */
    readonly from: number;
    /** How much a candidate's uncertainty speaks for it. */
    readonly explore: number;
    /** Unit-turns after the candidate that belong to the tree, at most 8. */
    readonly depth: number;
    /** How many rollouts the net's word on an option counts for there, and how much an option's uncertainty speaks for it. */
    readonly optionFaith: number;
    readonly optionExplore: number;
}

export interface ISearchReplyTreeResult {
    /** Every candidate's win chance by its estimate and its rollouts; -Infinity for one the engine rejected. */
    readonly worths: readonly number[];
    /** How many rollouts each had. */
    readonly visits: readonly number[];
    readonly rolloutTurns: number;
    /** The deadline came before the last rollout. What the tree has by then still counts. */
    readonly cut: boolean;
}
