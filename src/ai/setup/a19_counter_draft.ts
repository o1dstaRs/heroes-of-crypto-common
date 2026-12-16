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

import { a19OpponentMeleeProbability } from "./a19_striker_matchup";
import { creatureInfo } from "./creature_score";
import MODEL_V1 from "./draft_models/a19_counter_draft_v1.json";
import MODEL_V2 from "./draft_models/a19_counter_draft_v2.json";
import MODEL_V5 from "./draft_models/a19_counter_draft_v5.json";
import { assertNoLegacySeatEnv, seatEnvName } from "../seat_env";

/**
 * a19-counter-draft-v1 (owner, 2026-11-22: "read what opponent is doing, what units are available to counter that ...
 * Or build something that is very hard to counter"). Once a seat sees at least two opposing creatures and their melee
 * probability is at least one half, it drafts with a matchup model instead of the striker heads: creature strength
 * plus creature-vs-creature counter terms, fitted on 40,040 production games. Each creature on offer is scored by
 * completing both armies: the opponent's unseen slots are filled from how often each creature appears in armies
 * (32 samples, "read") and by the opponent's best counter to this seat's army ("robust"); this seat's later picks are
 * its best answers. The score is the mean of the two. Only creatures this seat may legally see are used.
 * Against shooter armies the gate stays closed and the striker draft keeps the rush. See docs/counter_draft_adoption.md.
 */
export const A19_COUNTER_DRAFT_ID = "a19-counter-draft-v1";
/**
 * The model the counter draft and the closing pick score with by default. Profile v37 refits it on November 25 games
 * (a19-counter-model-v2, draft_models/a19_counter_draft_v2.json; docs/counter_model_v2_adoption.md);
 * A19_COUNTER_MODEL=v1 restores the v1 model for every seat of the process. Profile v59's rush keep (below) lets the
 * server's draft decider score those two decisions with v5 per decision.
 */
export const A19_COUNTER_MODEL_ENV = "A19_COUNTER_MODEL";
export const A19_COUNTER_MODEL_IDS = Object.freeze({
    v1: "a19-counter-draft-v1",
    v2: "a19-counter-model-v2",
    v5: "a19-counter-model-v5",
} as const);
type CounterModelVersion = keyof typeof A19_COUNTER_MODEL_IDS;
/** The fields the counter draft reads from a model file. */
interface IA19CounterModel {
    readonly policyId: string;
    readonly creatureIds: readonly number[];
    readonly strength: readonly number[];
    readonly counter: readonly (readonly number[])[];
    readonly prior: readonly number[];
}
const MODELS: Readonly<Record<CounterModelVersion, IA19CounterModel>> = { v1: MODEL_V1, v2: MODEL_V2, v5: MODEL_V5 };
/**
 * The counter model for a selection ("v1", "v2" or "v5"; empty means the default, v2). v5 is counter model v2 refit
 * toward its own values on 23,817 v57/v58 AI fights (server docs/ai_counter_model_v5_research.md); profile v59 scores
 * with it where the opponent does not read as a rush (a19CounterRushKeepModel).
 */
export function a19CounterModelFor(selection: string | undefined): { id: string; model: IA19CounterModel } {
    const version = (selection?.trim().toLowerCase() || "v2") as CounterModelVersion;
    if (!(version in A19_COUNTER_MODEL_IDS)) throw new Error(`invalid_a19_counter_model:${selection}`);
    return { id: A19_COUNTER_MODEL_IDS[version], model: MODELS[version] };
}
const selected = a19CounterModelFor(typeof process === "undefined" ? undefined : process.env[A19_COUNTER_MODEL_ENV]);
/** The counter model this process scores with. */
export const A19_COUNTER_MODEL_ID: string = selected.id;
export const A19_COUNTER_DRAFT_ENV = "A19_COUNTER_DRAFT";
export const A19_COUNTER_DRAFT_MELEE_GATE = 0.5;
export const A19_COUNTER_DRAFT_MIN_SEEN = 2;
const ROLLOUTS = 32;
const QUOTA: Readonly<Record<number, number>> = { 1: 2, 2: 2, 3: 1, 4: 1 };

/** A counter model ready to score: its fields indexed by creature id. */
export interface IA19CounterScorer {
    readonly id: string;
    readonly col: ReadonlyMap<number, number>;
    readonly strength: readonly number[];
    readonly counter: readonly (readonly number[])[];
    readonly prior: readonly number[];
    readonly byLevel: ReadonlyMap<number, readonly number[]>;
}

function scorerOf(id: string, model: IA19CounterModel): IA19CounterScorer {
    const byLevel = new Map<number, number[]>();
    for (const creature of model.creatureIds) {
        const level = creatureInfo(creature)?.level;
        if (level) byLevel.set(level, [...(byLevel.get(level) ?? []), creature]);
    }
    return {
        id,
        col: new Map<number, number>(model.creatureIds.map((creature, index) => [creature, index])),
        strength: model.strength,
        counter: model.counter,
        prior: model.prior,
        byLevel,
    };
}

/** The scorer of the process's counter model (A19_COUNTER_MODEL, else v2). */
const DEFAULT_SCORER = scorerOf(selected.id, selected.model);
const SCORERS = new Map<string, IA19CounterScorer>([[DEFAULT_SCORER.id, DEFAULT_SCORER]]);

/**
 * The scorer for a selection ("v1", "v2" or "v5"); undefined is the process's counter model. A caller passes a
 * selection to score one seat's decisions with another model than the process's.
 */
export function a19CounterScorer(selection?: string): IA19CounterScorer {
    if (selection === undefined) return DEFAULT_SCORER;
    const { id, model } = a19CounterModelFor(selection);
    let scorer = SCORERS.get(id);
    if (!scorer) SCORERS.set(id, (scorer = scorerOf(id, model)));
    return scorer;
}

export function a19CounterDraftEnabled(team: number): boolean {
    assertNoLegacySeatEnv(A19_COUNTER_DRAFT_ENV);
    return process.env[seatEnvName(A19_COUNTER_DRAFT_ENV, team)] !== "0";
}

/** The read that opens the gate: enough visible opposing creatures, and the opponent probably ends melee. */
export function a19CounterDraftGateOpen(knownOpponentIds: readonly number[]): boolean {
    const known = [...new Set(knownOpponentIds)];
    return (
        known.length >= A19_COUNTER_DRAFT_MIN_SEEN && a19OpponentMeleeProbability(known) >= A19_COUNTER_DRAFT_MELEE_GATE
    );
}

/**
 * Profile v59, the rush keep (server docs/ai_counter_model_v5_rush_keep_research.md): a counter-draft or closing-pick
 * decision whose visible opponent reads as a rush keeps v2, and any other scores with v5. The read is production's own:
 * at least one opposing creature the seat may legally see, and a19OpponentMeleeProbability at least the counter draft's
 * gate (the striker matchup head's chance of a four-striker melee army). The counter draft's open gate always reads as a
 * rush, so only the closing pick changes. Registered screen RK1 +8.66 points per changed draft (95% +4.27 to +13.05),
 * owner-game floor RKG +3.12 per changed game, confirmation RK2 (see the server doc).
 */
export const A19_COUNTER_RUSH_KEEP_ID = "a19-counter-model-v5-rush-keep-v1";

/** Whether the opposing creatures a seat may legally see read as a rush (profile v59's rush keep). */
export function a19OpponentReadsRush(knownOpponentIds: readonly number[]): boolean {
    const seen = [...new Set(knownOpponentIds)];
    return seen.length > 0 && a19OpponentMeleeProbability(seen) >= A19_COUNTER_DRAFT_MELEE_GATE;
}

/** The counter model profile v59 scores a counter-draft or closing-pick decision with: v2 against a rush, else v5. */
export function a19CounterRushKeepModel(knownOpponentIds: readonly number[]): "v2" | "v5" {
    return a19OpponentReadsRush(knownOpponentIds) ? "v2" : "v5";
}

const pair = (scorer: IA19CounterScorer, a: number, b: number): number =>
    scorer.counter[scorer.col.get(a)!][scorer.col.get(b)!];

/** The model's logit that army `own` beats army `opp` (the process's counter model unless `scorer` is given). */
export function a19CounterDraftLogit(
    own: readonly number[],
    opp: readonly number[],
    scorer: IA19CounterScorer = DEFAULT_SCORER,
): number {
    let z = 0;
    for (const a of own) z += scorer.strength[scorer.col.get(a)!];
    for (const b of opp) z -= scorer.strength[scorer.col.get(b)!];
    for (const a of own) for (const b of opp) z += pair(scorer, a, b);
    return z;
}

const bestAgainst = (scorer: IA19CounterScorer, pool: readonly number[], against: readonly number[]): number => {
    let best = pool[0];
    let bestValue = -Infinity;
    for (const id of pool) {
        let value = scorer.strength[scorer.col.get(id)!];
        for (const other of against) value += pair(scorer, id, other);
        if (value > bestValue + 1e-12) {
            best = id;
            bestValue = value;
        }
    }
    return best;
};

function complete(
    scorer: IA19CounterScorer,
    ownStart: readonly number[],
    seen: readonly number[],
    banned: ReadonlySet<number>,
    ourFuture: readonly number[],
    robust: boolean,
    random: () => number,
): number {
    const taken = new Set<number>([...ownStart, ...seen, ...banned]);
    const opp = [...seen];
    const known = new Map<number, number>();
    for (const id of seen) {
        const level = creatureInfo(id)!.level;
        known.set(level, (known.get(level) ?? 0) + 1);
    }
    for (const level of [1, 2, 3, 4]) {
        for (let k = known.get(level) ?? 0; k < QUOTA[level]; k++) {
            const pool = (scorer.byLevel.get(level) ?? []).filter((id) => !taken.has(id));
            if (!pool.length) continue;
            let chosen: number;
            if (robust) chosen = bestAgainst(scorer, pool, ownStart);
            else {
                const weights = pool.map((id) => scorer.prior[scorer.col.get(id)!] || 1);
                let r = random() * weights.reduce((a, b) => a + b, 0);
                chosen = pool[pool.length - 1];
                for (let x = 0; x < pool.length; x++) {
                    r -= weights[x];
                    if (r <= 0) {
                        chosen = pool[x];
                        break;
                    }
                }
            }
            opp.push(chosen);
            taken.add(chosen);
        }
    }
    const own = [...ownStart];
    for (const level of ourFuture) {
        const pool = (scorer.byLevel.get(level) ?? []).filter((id) => !taken.has(id));
        if (!pool.length) continue;
        const chosen = bestAgainst(scorer, pool, opp);
        own.push(chosen);
        taken.add(chosen);
    }
    return a19CounterDraftLogit(own, opp, scorer);
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

function seedOf(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    return hash || 1;
}

/** Mean of the read value (32 prior samples) and the robust value (the opponent's best counters). */
export function a19CounterDraftScore(
    ownStart: readonly number[],
    seen: readonly number[],
    banned: ReadonlySet<number>,
    ourFuture: readonly number[],
    seedText: string,
    scorer: IA19CounterScorer = DEFAULT_SCORER,
): number {
    let state = seedOf(seedText);
    const random = (): number => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        return state / 4294967296;
    };
    let read = 0;
    for (let r = 0; r < ROLLOUTS; r++)
        read += sigmoid(complete(scorer, ownStart, seen, banned, ourFuture, false, random));
    return 0.5 * (read / ROLLOUTS) + 0.5 * sigmoid(complete(scorer, ownStart, seen, banned, ourFuture, true, () => 0));
}

export interface IA19CounterDraftInput {
    available: readonly number[];
    ownCreatureIds: readonly number[];
    knownOpponentCreatureIds: readonly number[];
    bannedCreatureIds?: readonly number[];
    /** This seat's remaining pick levels, the current one included (draft scouting context). */
    remainingPickLevels?: readonly number[];
    level: number;
    /** Stable per decision (game id, team): seeds the read samples. */
    seed: string;
    /** The counter model to score with ("v1", "v2" or "v5"); absent: the process's counter model. */
    counterModel?: string;
}

/**
 * The counter-draft pick, or undefined when the gate is closed (the caller keeps its own choice). Picks only from
 * `available` and reads only the opposing creatures the seat may legally see.
 */
export function a19CounterDraftCreature(input: IA19CounterDraftInput): number | undefined {
    if (!a19CounterDraftGateOpen(input.knownOpponentCreatureIds)) return undefined;
    const scorer = a19CounterScorer(input.counterModel);
    const banned = new Set<number>(input.bannedCreatureIds ?? []);
    const remaining = [...(input.remainingPickLevels ?? [])];
    const at = remaining.indexOf(input.level);
    const future = at >= 0 ? remaining.slice(at + 1) : remaining;
    let best: number | undefined;
    let bestValue = -Infinity;
    for (const id of [...input.available].sort((a, b) => a - b)) {
        if (!scorer.col.has(id)) continue;
        const value = a19CounterDraftScore(
            [...input.ownCreatureIds, id],
            input.knownOpponentCreatureIds,
            banned,
            future,
            `${input.seed}:${input.level}:${id}`,
            scorer,
        );
        if (value > bestValue + 1e-12) {
            best = id;
            bestValue = value;
        }
    }
    return best;
}
