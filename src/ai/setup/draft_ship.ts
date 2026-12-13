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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IDraftScoutingContext } from "../../picks/draft_visibility";

import {
    createLeagueGenome,
    createMeleeLeagueGenome,
    LEAGUE_ANCHOR_GENOME,
    LEAGUE_GENOME_DIM,
    LEAGUE_GENOME_LAYOUT,
    LEAGUE_SCHEMA_VERSION,
    isRankedSpellRangedDraftPolicy,
    scoreLeagueGenomeCreature,
    type ILeagueGenome,
    type ILeagueGenomeOptions,
} from "../../simulation/league_genome";
import {
    DRAFT_FEATURE_DIM,
    applyCreatureRoleFitMultiplier,
    creatureInfo,
    creatureRoleFitMultiplier,
    eligibleBacklineProtectorChoices,
} from "./creature_score";
import { pickCoherentDraftBundle, pickCoherentDraftCreature, type DraftBundle } from "./draft_coherence";
import {
    tier1ArtifactFitScore,
    tier1ArtifactFitScoreV2,
    tier1ArtifactFitScoreV3,
    tier1ArtifactFitScoreV4,
    tier1ArtifactFitScoreV7,
    type ArtifactFitVersion,
} from "./artifact_fit";
import {
    applyRankedDraftRangedFloor,
    isRankedDraftStrengthPolicy,
    RANKED_DRAFT_RELAXED_FACTION_TAX_FREE_STACKS,
    rankedDraftStrengthRelaxesFactionTax,
    rankedDraftUsesCorrectedTier1Table,
    type RankedDraftStrengthPolicyId,
} from "./draft_strength_prior";
import { TIER1_ARTIFACT_WINRATE, TIER1_ARTIFACT_WINRATE_COMPOSITION_CORRECTED } from "./setup_strategy";
import type { RankedDraftSynergyVariants } from "./draft_synergy_variants";
import {
    isRankedDraftInteractionPrior,
    RANKED_DRAFT_INTERACTION_PRIOR_ID,
    type RankedDraftInteractionPriorId,
} from "./draft_interaction_prior";
import {
    isRankedDraftVarietyPolicy,
    RANKED_DRAFT_VARIETY_POLICY_ID,
    type RankedDraftVarietyPolicyId,
} from "./draft_variety";
import leagueRound1CandidateGenome from "./draft_genomes/league_round1_br_57de5a2d_candidate.json";
import leagueRound3ProjectedGenome from "./draft_genomes/league_round3_br_52752642_projected.json";
import v07NonfightDraftGenome from "./draft_genomes/v07_nonfight_draft_48d23ac4461_projected.json";

/**
 * DRAFT SHIP-PATH: turn a config/env value into the deployable draft genome the ranked server consumes.
 *
 * This is the consumption seam for whatever the league training produces — a champion ships by flipping
 * config (HOC_DRAFT_WEIGHTS on the server), never by editing policy code. Node-only (reads files); the
 * browser bundle must not import this module, so it is deliberately NOT re-exported from the package index.
 */

/** Server env var carrying the draft genome spec (see parseDraftGenome for the accepted forms). */
export const DRAFT_GENOME_ENV = "HOC_DRAFT_WEIGHTS";

/** Fresh v0.7-accepted, projected League round-1 candidate. Preferred stable opt-in name. */
export const LEAGUE_ROUND1_DRAFT_SPEC = "league-r1-br-57de5a2d";

/** Pre-acceptance research name retained so frozen jobs keep resolving to the same immutable weights. */
export const LEAGUE_ROUND1_DRAFT_CANDIDATE_SPEC = "league-r1-br-57de5a2d-candidate";

/** Fresh v0.7-accepted, projected League round-3 candidate. Explicit opt-in; not the fallback default. */
export const LEAGUE_ROUND3_DRAFT_SPEC = "league-r3-br-52752642";

/** Fresh overnight non-fight candidate. Explicit opt-in; not the fallback default. */
export const V07_NONFIGHT_DRAFT_SPEC = "v07-nonfight-draft-48d23ac4461";

/** Candidate that layers live-ranked co-play/counter evidence over the current ranked incumbent. */
export const RANKED_INTERACTION_DRAFT_SPEC = "ranked-interactions-a19-ranked-draft-10008-v1";

/** Candidate that combines public co-play/counters with bounded, deterministic close-offer variety. */
export const RANKED_VERSATILE_DRAFT_SPEC = "ranked-versatile-a19-v3";

/**
 * Embed either the legacy 11-weight creature score or the full 15-weight intrinsic draft head into the league
 * anchor. With the legacy shape, the four extra intrinsic features stay at the anchor's zeros. Counter-draft
 * interactions and every setup head always keep the measured-table anchor values.
 */
export function embedIntrinsicDraftWeights(intrinsic: readonly number[]): number[] {
    const fullIntrinsicDimension = LEAGUE_GENOME_LAYOUT.draftIntrinsic.length;
    if (intrinsic.length !== DRAFT_FEATURE_DIM && intrinsic.length !== fullIntrinsicDimension) {
        throw new RangeError(
            `Intrinsic draft vector has ${intrinsic.length} weights; expected ${DRAFT_FEATURE_DIM} (legacy) or ${fullIntrinsicDimension} (full intrinsic)`,
        );
    }
    if (!intrinsic.every((weight) => typeof weight === "number" && Number.isFinite(weight))) {
        throw new TypeError("Intrinsic draft weights must all be finite numbers");
    }
    const weights = [...LEAGUE_ANCHOR_GENOME];
    weights.splice(LEAGUE_GENOME_LAYOUT.draftIntrinsic.offset, intrinsic.length, ...intrinsic);
    return weights;
}

const genomeFromParsedJson = (parsed: unknown, id: string, options: ILeagueGenomeOptions = {}): ILeagueGenome => {
    if (Array.isArray(parsed)) {
        const weights = parsed as number[];
        if (weights.length === DRAFT_FEATURE_DIM || weights.length === LEAGUE_GENOME_LAYOUT.draftIntrinsic.length) {
            return createLeagueGenome(id, embedIntrinsicDraftWeights(weights), false, options);
        }
        if (weights.length === LEAGUE_GENOME_DIM) {
            return createLeagueGenome(id, weights, false, options);
        }
        throw new RangeError(
            `Draft weights array has ${weights.length} entries; expected ${DRAFT_FEATURE_DIM} (legacy intrinsic), ${LEAGUE_GENOME_LAYOUT.draftIntrinsic.length} (full intrinsic), or ${LEAGUE_GENOME_DIM} (league genome)`,
        );
    }
    if (parsed && typeof parsed === "object") {
        const value = parsed as {
            id?: unknown;
            omniscientDraft?: unknown;
            schemaVersion?: unknown;
            draftInteractionPrior?: unknown;
            draftVarietyPolicy?: unknown;
            draftSpellRangedPolicy?: unknown;
            draftStrengthPolicy?: unknown;
            weights?: unknown;
        };
        if (value.schemaVersion !== undefined && value.schemaVersion !== LEAGUE_SCHEMA_VERSION) {
            throw new Error(`Unsupported draft genome schema ${String(value.schemaVersion)}`);
        }
        if (value.omniscientDraft) {
            throw new TypeError("A deployable draft genome cannot use omniscientDraft");
        }
        if (value.id !== undefined && (typeof value.id !== "string" || !value.id.trim())) {
            throw new TypeError("Draft genome id must be a non-empty string when provided");
        }
        if (value.draftInteractionPrior !== undefined && !isRankedDraftInteractionPrior(value.draftInteractionPrior)) {
            throw new TypeError(`Unsupported ranked draft interaction prior ${String(value.draftInteractionPrior)}`);
        }
        if (value.draftVarietyPolicy !== undefined && !isRankedDraftVarietyPolicy(value.draftVarietyPolicy)) {
            throw new TypeError(`Unsupported ranked draft variety policy ${String(value.draftVarietyPolicy)}`);
        }
        if (
            value.draftSpellRangedPolicy !== undefined &&
            !isRankedSpellRangedDraftPolicy(value.draftSpellRangedPolicy)
        ) {
            throw new TypeError(`Unsupported ranked spell-ranged draft policy ${String(value.draftSpellRangedPolicy)}`);
        }
        if (value.draftStrengthPolicy !== undefined && !isRankedDraftStrengthPolicy(value.draftStrengthPolicy)) {
            throw new TypeError(`Unsupported ranked draft strength policy ${String(value.draftStrengthPolicy)}`);
        }
        if (Array.isArray(value.weights)) {
            return genomeFromParsedJson(value.weights, typeof value.id === "string" ? value.id : id, {
                ...options,
                ...(value.draftInteractionPrior
                    ? { draftInteractionPrior: value.draftInteractionPrior as RankedDraftInteractionPriorId }
                    : {}),
                ...(value.draftVarietyPolicy
                    ? { draftVarietyPolicy: value.draftVarietyPolicy as RankedDraftVarietyPolicyId }
                    : {}),
                ...(value.draftSpellRangedPolicy ? { draftSpellRangedPolicy: value.draftSpellRangedPolicy } : {}),
                ...(value.draftStrengthPolicy
                    ? { draftStrengthPolicy: value.draftStrengthPolicy as RankedDraftStrengthPolicyId }
                    : {}),
            });
        }
    }
    throw new TypeError("Draft genome JSON must be a weights array or an object with a weights array");
};

/**
 * Parse a draft genome spec (env HOC_DRAFT_WEIGHTS / server config.ai.draftWeights). Accepted forms:
 * - "anchor" | "heuristic": the untrained setup-v0 heuristic reproduced as a genome (A/B reference);
 * - "default" | "melee" | "melee_coevo": the baked DEFAULT_DRAFT_W melee co-evolution champion;
 * - "league-r1-br-57de5a2d": fresh-v0.7-accepted projected League round-1 candidate;
 * - "league-r1-br-57de5a2d-candidate": compatibility alias for the same immutable round-1 weights;
 * - "league-r3-br-52752642": the fresh-v0.7-accepted projected League round-3 candidate;
 * - "v07-nonfight-draft-48d23ac4461": the fresh overnight non-fight candidate;
 * - "ranked-interactions-a19-ranked-draft-10008-v1": incumbent plus a confidence-gated live-ranked prior;
 * - "ranked-versatile-a19-v1": co-play/counters plus score-bounded public-context variety;
 * - "ranked-unit-strength-a19-side-v1-w<N>": the versatile draft plus battle-fitted unit strength at weight N;
 * - inline JSON array of 11 legacy or 15 full intrinsic weights (embedded into the anchor genome);
 * - inline JSON array of 95 league-genome weights, or an object with { id?, weights } of any accepted length;
 * - anything else: path to a JSON file containing one of the above (a league champion artifact).
 */
export function parseDraftGenome(
    spec: string,
    id: string = "draft-config",
    // Resolved only when the spec names a file: a browser has no working directory (nor process.cwd).
    cwd?: string,
): ILeagueGenome {
    const trimmed = spec.trim();
    if (!trimmed) {
        throw new TypeError("Draft genome spec must not be empty");
    }
    if (trimmed === "anchor" || trimmed === "heuristic") {
        return createLeagueGenome("anchor", LEAGUE_ANCHOR_GENOME);
    }
    if (trimmed === "default" || trimmed === "melee" || trimmed === "melee_coevo") {
        return createMeleeLeagueGenome();
    }
    if (trimmed === LEAGUE_ROUND1_DRAFT_SPEC || trimmed === LEAGUE_ROUND1_DRAFT_CANDIDATE_SPEC) {
        return genomeFromParsedJson(leagueRound1CandidateGenome, LEAGUE_ROUND1_DRAFT_SPEC);
    }
    if (trimmed === LEAGUE_ROUND3_DRAFT_SPEC) {
        return genomeFromParsedJson(leagueRound3ProjectedGenome, LEAGUE_ROUND3_DRAFT_SPEC);
    }
    if (trimmed === V07_NONFIGHT_DRAFT_SPEC) {
        return genomeFromParsedJson(v07NonfightDraftGenome, V07_NONFIGHT_DRAFT_SPEC);
    }
    if (trimmed === RANKED_INTERACTION_DRAFT_SPEC) {
        return genomeFromParsedJson(
            {
                ...leagueRound1CandidateGenome,
                id: RANKED_INTERACTION_DRAFT_SPEC,
                draftInteractionPrior: RANKED_DRAFT_INTERACTION_PRIOR_ID,
            },
            RANKED_INTERACTION_DRAFT_SPEC,
        );
    }
    if (trimmed === RANKED_VERSATILE_DRAFT_SPEC) {
        return genomeFromParsedJson(
            {
                ...leagueRound1CandidateGenome,
                id: RANKED_VERSATILE_DRAFT_SPEC,
                draftInteractionPrior: RANKED_DRAFT_INTERACTION_PRIOR_ID,
                draftVarietyPolicy: RANKED_DRAFT_VARIETY_POLICY_ID,
            },
            RANKED_VERSATILE_DRAFT_SPEC,
        );
    }
    if (isRankedDraftStrengthPolicy(trimmed)) {
        return genomeFromParsedJson(
            {
                ...leagueRound1CandidateGenome,
                id: trimmed,
                draftInteractionPrior: RANKED_DRAFT_INTERACTION_PRIOR_ID,
                draftVarietyPolicy: RANKED_DRAFT_VARIETY_POLICY_ID,
                draftStrengthPolicy: trimmed,
            },
            trimmed,
        );
    }
    const raw =
        trimmed.startsWith("[") || trimmed.startsWith("{")
            ? trimmed
            : readFileSync(resolve(cwd ?? process.cwd(), trimmed), "utf8");
    return genomeFromParsedJson(JSON.parse(raw) as unknown, id);
}

/**
 * Freeze a league artifact to the surface the ranked server consumes for draft decisions. Only the intrinsic
 * creature head survives; counter-draft, doctrine, artifact, augment and placement heads are reset to setup-v0.
 * This projection is also applied by the acceptance harness, preventing an unused head from earning a pass.
 */
export function projectDraftGenomeForShipping(genome: ILeagueGenome): ILeagueGenome {
    const validated = createLeagueGenome(genome.id, genome.weights, !!genome.omniscientDraft, {
        ...(genome.draftInteractionPrior ? { draftInteractionPrior: genome.draftInteractionPrior } : {}),
        ...(genome.draftVarietyPolicy ? { draftVarietyPolicy: genome.draftVarietyPolicy } : {}),
        ...(genome.draftSpellRangedPolicy ? { draftSpellRangedPolicy: genome.draftSpellRangedPolicy } : {}),
        ...(genome.draftStrengthPolicy ? { draftStrengthPolicy: genome.draftStrengthPolicy } : {}),
    });
    if (validated.omniscientDraft) {
        throw new TypeError("A deployable draft genome cannot use omniscientDraft");
    }
    const weights = [...LEAGUE_ANCHOR_GENOME];
    const { offset, length } = LEAGUE_GENOME_LAYOUT.draftIntrinsic;
    weights.splice(offset, length, ...validated.weights.slice(offset, offset + length));
    return createLeagueGenome(validated.id, weights, false, {
        ...(validated.draftInteractionPrior ? { draftInteractionPrior: validated.draftInteractionPrior } : {}),
        ...(validated.draftVarietyPolicy ? { draftVarietyPolicy: validated.draftVarietyPolicy } : {}),
        ...(validated.draftSpellRangedPolicy ? { draftSpellRangedPolicy: validated.draftSpellRangedPolicy } : {}),
        ...(validated.draftStrengthPolicy ? { draftStrengthPolicy: validated.draftStrengthPolicy } : {}),
    });
}

/**
 * Composition-independent draft value of a creature under a genome. The ranked server uses this same intrinsic
 * score for bundle creature terms and legal-creature argmax; live auto-bans remain random.
 */
export function draftGenomeCreatureScore(genome: ILeagueGenome, creatureId: number): number {
    return scoreLeagueGenomeCreature(creatureId, [], [], genome);
}

/**
 * Live-ranked creature argmax with the same role-safety gate used by league training. Genome scores remain
 * immutable; the post-score coherence overlay consumes only the acting seat's own roster/artifact, while fair
 * revealed-opponent context only gates an inapplicable Queen/Abomination when an ordinary choice exists.
 */
export function pickDraftGenomeCreature(
    genome: ILeagueGenome,
    available: readonly number[],
    ownCreatureIds: readonly number[],
    knownOpponentCreatureIds: readonly number[],
    tier1ArtifactId?: number,
    revealedGridType?: number,
): number | undefined {
    const eligible = eligibleBacklineProtectorChoices(available, ownCreatureIds, knownOpponentCreatureIds);
    return pickCoherentDraftCreature(
        eligible,
        (creatureId) =>
            applyCreatureRoleFitMultiplier(
                draftGenomeCreatureScore(genome, creatureId),
                creatureRoleFitMultiplier(creatureId, ownCreatureIds, knownOpponentCreatureIds),
            ),
        {
            ownCreatureIds,
            tier1ArtifactId,
            knownOpponentCreatureIds,
            ...(revealedGridType === undefined ? {} : { revealedGridType }),
            ...(genome.draftInteractionPrior ? { draftInteractionPrior: genome.draftInteractionPrior } : {}),
            ...(genome.draftVarietyPolicy ? { draftVarietyPolicy: genome.draftVarietyPolicy } : {}),
            ...(genome.draftSpellRangedPolicy ? { draftSpellRangedPolicy: genome.draftSpellRangedPolicy } : {}),
            ...(genome.draftStrengthPolicy ? { draftStrengthPolicy: genome.draftStrengthPolicy } : {}),
        },
    );
}

/**
 * Faction-diversity tax, per already-drafted same-faction stack, in the offer's own base-score scale. The ranked
 * counter-draft interaction prior sums anti-opponent lift across every revealed enemy with no own-roster
 * diversity term, so against a ubiquitous opponent every level's argmax used to be dragged onto the same counter
 * faction until the army was mono-faction. The tax grows with same-faction stacks already on the roster, so a
 * strong counter still wins the first pick or two while a runaway monoculture is stopped.
 *
 * It lived only in the server's draft_policy.ts, which left every simulated "live" draft one rule short of the
 * bot. Both now share this definition.
 */
export const RANKED_FACTION_DIVERSITY_PENALTY = 0.16;
export const RANKED_FACTION_DIVERSITY_MAX_STACKS = 3;
/** A single same-faction pairing is legitimate coherence (e.g. an ELF ward for an anti-flyer Arachna Queen). */
export const RANKED_FACTION_DIVERSITY_FREE_STACKS = 1;

/** Tax units a pick pays: same-faction stacks already drafted, less the free ones, capped. */
export function rankedFactionDiversityTaxUnits(
    creatureId: number,
    ownCreatureIds: readonly number[],
    freeStacks: number = RANKED_FACTION_DIVERSITY_FREE_STACKS,
): number {
    const faction = creatureInfo(creatureId)?.faction ?? 0;
    if (!faction) {
        return 0;
    }
    const sameFaction = ownCreatureIds.reduce(
        (count, ownCreatureId) => count + (creatureInfo(ownCreatureId)?.faction === faction ? 1 : 0),
        0,
    );
    return Math.min(RANKED_FACTION_DIVERSITY_MAX_STACKS, Math.max(0, sameFaction - freeStacks));
}

/**
 * The live ranked bot's creature pick: the role-safety gate and role-fit multiplier of pickDraftGenomeCreature,
 * then the faction-diversity tax scaled to the eligible offer's largest role-fit score, then the coherence,
 * interaction and variety overlays the genome carries.
 */
export function pickRankedLiveDraftCreature(
    genome: ILeagueGenome,
    available: readonly number[],
    ownCreatureIds: readonly number[],
    knownOpponentCreatureIds: readonly number[],
    tier1ArtifactId?: number,
    revealedGridType?: number,
    synergyVariants?: RankedDraftSynergyVariants,
    tier2ArtifactId?: number,
    artifactFitVersion: ArtifactFitVersion = 6,
    scouting?: Readonly<IDraftScoutingContext>,
): number | undefined {
    const eligible = applyRankedDraftRangedFloor(
        genome.draftStrengthPolicy,
        eligibleBacklineProtectorChoices(available, ownCreatureIds, knownOpponentCreatureIds),
        ownCreatureIds,
        scouting,
        knownOpponentCreatureIds,
    );
    const roleFitScore = (creatureId: number): number =>
        applyCreatureRoleFitMultiplier(
            draftGenomeCreatureScore(genome, creatureId),
            creatureRoleFitMultiplier(creatureId, ownCreatureIds, knownOpponentCreatureIds),
        );
    const baseScoreScale = Math.max(1, ...eligible.map((creatureId) => Math.abs(roleFitScore(creatureId))));
    const freeStacks = rankedDraftStrengthRelaxesFactionTax(genome.draftStrengthPolicy)
        ? RANKED_DRAFT_RELAXED_FACTION_TAX_FREE_STACKS
        : RANKED_FACTION_DIVERSITY_FREE_STACKS;
    return pickCoherentDraftCreature(
        eligible,
        (creatureId) =>
            roleFitScore(creatureId) -
            RANKED_FACTION_DIVERSITY_PENALTY *
                rankedFactionDiversityTaxUnits(creatureId, ownCreatureIds, freeStacks) *
                baseScoreScale,
        {
            ownCreatureIds,
            tier1ArtifactId,
            artifactFitVersion,
            ...(scouting === undefined ? {} : { scouting }),
            ...(tier2ArtifactId === undefined ? {} : { tier2ArtifactId }),
            knownOpponentCreatureIds,
            ...(revealedGridType === undefined ? {} : { revealedGridType }),
            ...(synergyVariants === undefined ? {} : { synergyVariants }),
            ...(genome.draftInteractionPrior ? { draftInteractionPrior: genome.draftInteractionPrior } : {}),
            ...(genome.draftVarietyPolicy ? { draftVarietyPolicy: genome.draftVarietyPolicy } : {}),
            ...(genome.draftSpellRangedPolicy ? { draftSpellRangedPolicy: genome.draftSpellRangedPolicy } : {}),
            ...(genome.draftStrengthPolicy ? { draftStrengthPolicy: genome.draftStrengthPolicy } : {}),
        },
        (creatureId) => draftGenomeCreatureScore(genome, creatureId),
    );
}

/**
 * The live ranked bot's opening bundle pick: both creatures' genome scores plus the Tier-1 artifact's measured
 * win rate, then the bundle coherence overlay and whichever per-creature overlays the genome carries.
 */
export function pickRankedLiveDraftBundle(
    genome: ILeagueGenome,
    bundles: readonly DraftBundle[],
    synergyVariants?: RankedDraftSynergyVariants,
    artifactFitVersion: ArtifactFitVersion = 6,
    scouting?: Readonly<IDraftScoutingContext>,
): number {
    return pickCoherentDraftBundle(
        bundles,
        (creatureId) => draftGenomeCreatureScore(genome, creatureId),
        (artifactId, ownCreatureIds) =>
            (artifactFitVersion === 1
                ? tier1ArtifactFitScore
                : artifactFitVersion === 2
                  ? tier1ArtifactFitScoreV2
                  : artifactFitVersion === 3
                    ? tier1ArtifactFitScoreV3
                    : artifactFitVersion >= 7
                      ? tier1ArtifactFitScoreV7
                      : tier1ArtifactFitScoreV4)(
                artifactId,
                ownCreatureIds,
                (rankedDraftUsesCorrectedTier1Table(genome.draftStrengthPolicy)
                    ? TIER1_ARTIFACT_WINRATE_COMPOSITION_CORRECTED
                    : TIER1_ARTIFACT_WINRATE)[artifactId] ?? 50,
            ),
        {
            artifactFitVersion,
            ...(scouting === undefined ? {} : { scouting }),
            ...(genome.draftSpellRangedPolicy ? { draftSpellRangedPolicy: genome.draftSpellRangedPolicy } : {}),
            ...(genome.draftStrengthPolicy ? { draftStrengthPolicy: genome.draftStrengthPolicy } : {}),
            ...(synergyVariants === undefined ? {} : { synergyVariants }),
        },
    );
}
