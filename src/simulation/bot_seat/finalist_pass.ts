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

import type { IEnumeratedCandidate } from "../../ai";
import type { GameAction } from "../../engine/actions";
import type { ISearchScoredCandidates } from "../search_driver";

/**
 * The finalist pass: a bot seat's second search pass, played from the think time its ladder leaves. After the ladder has
 * chosen, its choice and its best other candidates are each played `rollouts` more times on the ladder's own chance
 * streams while the opponent looks ahead (../search_reply_model.ts), and a finalist that beats the choice there replaces
 * it. The ladder is never shortened, and a pass that does not complete changes nothing.
 *
 * The rule and its numbers are those the server's docs/ai_finalist_pass_research.md measured (FN1, FN2): change them only
 * with a new study.
 */
export const FINALIST_PASS = Object.freeze({
    /** Candidates played again, the ladder's choice included. */
    finalists: 3,
    rollouts: 16,
    /** Rollout turns the pass may simulate, its look-aheads included; it simulates about 7,000 on average. */
    rolloutTurns: 25_000,
    /** The mean value a finalist must lead the ladder's choice by. */
    minLead: 0.01,
    /** At exactly the best mean, the finalist that leaves this much more material wins, as in the ladder. */
    minMaterialLead: 0.001,
    reply: Object.freeze({ horizon: 4, first: 6 }),
});

/**
 * How a decision's pass ended. Played to its end: "changed" (a finalist replaced the ladder's move) or "kept". Not
 * started: "queued", another decision waited for this process. Dropped, the ladder's move stands: "clock" (the ladder
 * left no time, or the pass ran out of it), "turns" (its rollout turns), "waiting" (another decision arrived) or
 * "refused" (the native library refused the board). A decision without two finalists has no pass and no outcome.
 */
export const FINALIST_PASS_OUTCOMES = ["changed", "kept", "queued", "clock", "turns", "waiting", "refused"] as const;
export type FinalistPassOutcome = (typeof FINALIST_PASS_OUTCOMES)[number];

/**
 * Who plays the pass: `best`, the ladder's choice, first, then its best other legal candidates by the ladder's estimate
 * (material, then catalog order, on ties). The rest of the pass takes the finalists as they come, so a rule that adds a
 * move, also one the ladder never scored, belongs here. Empty when the ladder's choice is none of its candidates.
 */
export function selectFinalists(
    best: readonly GameAction[],
    { candidates, estimates, materials, selectable }: ISearchScoredCandidates,
): IEnumeratedCandidate[] {
    const signature = JSON.stringify(best);
    const chosen = candidates.findIndex(({ actions }) => JSON.stringify(actions) === signature);
    if (chosen < 0) return [];
    const material = (index: number): number => {
        const value = materials?.[index];
        return value !== undefined && Number.isFinite(value) ? value : -1;
    };
    const others = [...new Set(selectable)]
        .filter((index) => index !== chosen && Number.isFinite(estimates[index]))
        .sort((a, b) => estimates[b] - estimates[a] || material(b) - material(a) || a - b);
    return [chosen, ...others.slice(0, FINALIST_PASS.finalists - 1)].map((index) => candidates[index]);
}

/**
 * Index into the finalists: the ladder's choice (0) unless another leads it by FINALIST_PASS.minLead, or has exactly the
 * best mean and leaves FINALIST_PASS.minMaterialLead more material.
 */
export function chooseFinalist(means: readonly number[], materials?: readonly number[]): number {
    if (!Number.isFinite(means[0])) return 0;
    let best = 0;
    for (let index = 1; index < means.length; index += 1) {
        if (means[index] > means[best]) best = index;
    }
    if (means[best] - means[0] < FINALIST_PASS.minLead) best = 0;
    if (!materials || !Number.isFinite(materials[best])) return best;
    let top = best;
    for (let index = 0; index < means.length; index += 1) {
        if (means[index] === means[best] && Number.isFinite(materials[index]) && materials[index] > materials[top]) {
            top = index;
        }
    }
    return materials[top] - materials[best] >= FINALIST_PASS.minMaterialLead ? top : best;
}
