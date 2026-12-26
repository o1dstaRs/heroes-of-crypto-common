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

import { readAiMetaFrozenSource, type IAiMetaFrozenSource } from "./ai_meta_frozen_source";
import {
    aiMetaStudyFromEnvironment,
    premiumStudyEvidenceSchema,
    PREMIUM_META_DRAFT_SPEC,
    PREMIUM_META_POLICY_LEARNING_STUDY,
    isFullAugmentStudy,
    isPublicSetupStudy,
} from "./ai_meta_study";
import {
    enumeratePremiumAugmentPlans,
    premiumAugmentPlanId,
    type IPremiumAugmentPlan,
} from "../ai/setup/premium_augment_plans";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { arch, availableParallelism, cpus, platform, release, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { createGzip, type Gzip } from "node:zlib";

import { TIER1_ARTIFACT_LIST, TIER2_ARTIFACT_LIST } from "../artifacts/artifact_properties";
import { V08_A13_PROFILE } from "../ai/versions/v0_8_a13_profile";
import { buildV08A19SearchEnvironment, V08_A19_PROFILE } from "../ai/versions/v0_8_a19_profile";
import {
    AI_META_COHORT_DESCRIPTIONS,
    AI_META_COHORTS,
    AI_META_EXPLORATION_RATE,
    AI_META_FIGHT_PROFILE,
    AI_META_FIGHT_VERSION,
    AI_META_GAMES_PER_MATCHUP,
    AI_META_MAPS,
    AI_META_POLICY,
    AI_META_RANKED_DRAFT_POLICY_SPEC,
    AI_META_RECORDED_MAPS,
    AI_META_SCHEMA_VERSION,
    AI_META_SYNERGY_DEFINITIONS,
    AI_META_SYNERGY_POLICY_SHA256,
    AI_META_SYNERGY_POLICY_SPEC,
    AI_META_SYNERGY_TRACKING,
    aiMetaSynergyDefinition,
    aiMetaSynergyKey,
    aiMetaSynergyLevel,
    allAugmentPlans,
    artifactImageKey,
    artifactName,
    rosterSignature,
    rostersAreStrictlyDistinct,
    type AiMetaCohort,
    type AiMetaRecordedMap,
    type IAiMetaArmy,
    type IAiMetaGameOutcome,
    type IAiMetaPairRecord,
    type IAiMetaRunOptions,
} from "./ai_meta_cohorts_core";
import { AI_META_REGISTERED_VERSION_STRATEGY_PROFILE, type AiMetaStrategyProfileId } from "./ai_meta_strategy_profile";
import {
    AI_META_UNIT_INTERACTION_SCHEMA,
    AiMetaUnitInteractionCollector,
    type IAiMetaUnitInteractionAnalysis,
} from "./ai_meta_unit_interactions";
import { creaturesByLevel, DEFAULT_ROSTER_COMPOSITION } from "./army";
import { captureGitSourceStatus } from "./git_source_status";
import { fingerprintSourceTree } from "./source_tree_fingerprint";
import { AI_META_EVIDENCE_SCHEMA } from "./ai_meta_evidence";
import { AI_META_OFFLINE_SEARCH_ENVIRONMENT } from "./ai_meta_search_budget";
import {
    A19_BOT_SEAT_SEARCH_DRIVER,
    A19_BOT_SEAT_SEARCH_ENVIRONMENT,
    type A19BotSeatSearchDriverId,
} from "./a19_bot_seat_search";
import { aiMetaOutputContract, finalizeAiMetaOutputs } from "./ai_meta_outputs";
import { AiMetaPairCheckpoints, openAiMetaRun } from "./ai_meta_checkpoint";
import { AiMetaDoctrineCollector } from "./ai_meta_doctrines";
import { aiMetaActualArmy } from "./ai_meta_actual_setup";
import { aiMetaAuthoritativeSource, aiMetaServerRoot } from "./ai_meta_authoritative_source";

interface ICountedOutcome {
    score: number;
    wins: number;
    losses: number;
    draws: number;
    hpMargin: number;
    survivorMargin: number;
}

class ClusterTally {
    public pairs = 0;
    public games = 0;
    public wins = 0;
    public losses = 0;
    public draws = 0;
    public scoreSum = 0;
    public scoreSquareSum = 0;
    public hpMarginSum = 0;
    public survivorMarginSum = 0;
    public add(outcome: ICountedOutcome): void {
        this.addCluster([outcome]);
    }
    public addCluster(outcomes: readonly ICountedOutcome[]): void {
        if (!outcomes.length) return;
        const clusterScore = outcomes.reduce((sum, outcome) => sum + outcome.score, 0) / outcomes.length;
        this.pairs += 1;
        this.games += outcomes.reduce((sum, outcome) => sum + outcome.wins + outcome.losses + outcome.draws, 0);
        this.wins += outcomes.reduce((sum, outcome) => sum + outcome.wins, 0);
        this.losses += outcomes.reduce((sum, outcome) => sum + outcome.losses, 0);
        this.draws += outcomes.reduce((sum, outcome) => sum + outcome.draws, 0);
        this.scoreSum += clusterScore;
        this.scoreSquareSum += clusterScore * clusterScore;
        this.hpMarginSum += outcomes.reduce((sum, outcome) => sum + outcome.hpMargin, 0) / outcomes.length;
        this.survivorMarginSum += outcomes.reduce((sum, outcome) => sum + outcome.survivorMargin, 0) / outcomes.length;
    }
    public row(): Pick<
        IAiMetaMetricRow,
        | "pairs"
        | "games"
        | "wins"
        | "losses"
        | "draws"
        | "scoreRate"
        | "winRate"
        | "ciLow"
        | "ciHigh"
        | "decisiveCiLow"
        | "decisiveCiHigh"
        | "liftPp"
        | "avgHpMargin"
        | "avgSurvivorMargin"
    > {
        const scoreRate = this.pairs ? this.scoreSum / this.pairs : 0.5;
        let standardError = 0;
        if (this.pairs > 1) {
            const variance = Math.max(
                0,
                (this.scoreSquareSum - (this.scoreSum * this.scoreSum) / this.pairs) / (this.pairs - 1),
            );
            standardError = Math.sqrt(variance / this.pairs);
        }
        const z = 1.959963984540054;
        const decisive = this.wins + this.losses;
        const winRate = decisive ? this.wins / decisive : 0.5;
        const [decisiveCiLow, decisiveCiHigh] = wilson(this.wins, decisive);
        const [ciLow, ciHigh] =
            this.pairs >= 2
                ? [Math.max(0, scoreRate - z * standardError), Math.min(1, scoreRate + z * standardError)]
                : [0, 1];
        return {
            pairs: this.pairs,
            games: this.games,
            wins: this.wins,
            losses: this.losses,
            draws: this.draws,
            scoreRate,
            winRate,
            ciLow,
            ciHigh,
            decisiveCiLow,
            decisiveCiHigh,
            liftPp: (scoreRate - 0.5) * 100,
            avgHpMargin: this.pairs ? this.hpMarginSum / this.pairs : 0,
            avgSurvivorMargin: this.pairs ? this.survivorMarginSum / this.pairs : 0,
        };
    }
}

interface IMetricBucket {
    strength: ClusterTally;
    policy: ClusterTally;
    selections: number;
    exploitSelections: number;
    exploreSelections: number;
}

export interface IAiMetaMetricRow {
    cohort: string;
    map: AiMetaMapDimension;
    key: string;
    name: string;
    imageKey?: string;
    kind?: string;
    level?: number;
    tier?: number;
    faction?: number;
    synergy?: number;
    pairs: number;
    games: number;
    wins: number;
    losses: number;
    draws: number;
    scoreRate: number;
    winRate: number;
    ciLow: number;
    ciHigh: number;
    decisiveCiLow: number;
    decisiveCiHigh: number;
    liftPp: number;
    avgHpMargin: number;
    avgSurvivorMargin: number;
    selected: number;
    pickRate: number;
    exploitSelections: number;
    exploreSelections: number;
    policyPairs: number;
    policyScoreRate: number;
    policyWinRate: number;
    policyCiLow: number;
    policyCiHigh: number;
}

export type AiMetaMapDimension = "all" | "live" | AiMetaRecordedMap;

export interface ICohortQuality {
    cohort: string;
    description: string;
    pairs: number;
    games: number;
    greenWins: number;
    redWins: number;
    draws: number;
    armageddonDecided: number;
    rejectedActions: number;
    distinctRosterViolations: number;
    overlappingCreatureViolations: number;
    mapGames: Record<string, number>;
    endReasons: Record<string, number>;
    seconds: number;
    gamesPerSecond: number;
    newlySimulatedGames?: number;
    reusedGames?: number;
    rawPath: string;
}

export interface IAiMetaRankings {
    units: IAiMetaMetricRow[];
    artifactsT1: IAiMetaMetricRow[];
    artifactsT2: IAiMetaMetricRow[];
    augmentPlans: IAiMetaMetricRow[];
    augmentLevels: IAiMetaMetricRow[];
    synergies: IAiMetaMetricRow[];
}

export interface IAiMetaSummary {
    schemaVersion: typeof AI_META_SCHEMA_VERSION;
    complete: boolean;
    generatedAt: string;
    provenance: Record<string, unknown>;
    cohorts: ICohortQuality[];
    rankings: IAiMetaRankings;
    interactions?: IAiMetaUnitInteractionAnalysis;
    doctrines?: ReturnType<AiMetaDoctrineCollector["result"]>;
}

const emptyBucket = (): IMetricBucket => ({
    strength: new ClusterTally(),
    policy: new ClusterTally(),
    selections: 0,
    exploitSelections: 0,
    exploreSelections: 0,
});

const wilson = (wins: number, n: number, z = 1.959963984540054): [number, number] => {
    if (!n) return [0, 1];
    const p = wins / n;
    const denominator = 1 + (z * z) / n;
    const center = (p + (z * z) / (2 * n)) / denominator;
    const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
    return [Math.max(0, center - margin), Math.min(1, center + margin)];
};

const slug = (name: string): string =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");

const sideOutcome = (games: readonly IAiMetaGameOutcome[], side: "a" | "b"): ICountedOutcome => {
    let wins = 0;
    let losses = 0;
    let draws = 0;
    let hpMargin = 0;
    let survivorMargin = 0;
    for (const game of games) {
        if (game.winner === side) wins += 1;
        else if (game.winner === "draw") draws += 1;
        else losses += 1;
        const direction = side === "a" ? 1 : -1;
        hpMargin += direction * (game.hpA - game.hpB);
        survivorMargin += direction * (game.survivorsA - game.survivorsB);
    }
    return {
        score: (wins + draws * 0.5) / Math.max(1, games.length),
        wins,
        losses,
        draws,
        hpMargin: hpMargin / Math.max(1, games.length),
        survivorMargin: survivorMargin / Math.max(1, games.length),
    };
};

function bucketFor(map: Map<string, IMetricBucket>, key: string): IMetricBucket {
    let bucket = map.get(key);
    if (!bucket) {
        bucket = emptyBucket();
        map.set(key, bucket);
    }
    return bucket;
}

export class AiMetaAccumulator {
    private setupAssignments = 0;
    private readonly units = new Map<string, IMetricBucket>();
    private readonly artifactsT1 = new Map<string, IMetricBucket>();
    private readonly artifactsT2 = new Map<string, IMetricBucket>();
    private readonly augmentPlans = new Map<string, IMetricBucket>();
    private readonly augmentLevels = new Map<string, IMetricBucket>();
    private readonly synergies = new Map<string, IMetricBucket>();
    public pairs = 0;
    public games = 0;
    public greenWins = 0;
    public redWins = 0;
    public draws = 0;
    public armageddonDecided = 0;
    public rejectedActions = 0;
    public distinctRosterViolations = 0;
    public overlappingCreatureViolations = 0;
    public readonly mapGames: Record<string, number> = {};
    public readonly endReasons: Record<string, number> = {};
    public constructor(
        public readonly cohort: string,
        public readonly map: AiMetaMapDimension = "all",
    ) {
        for (const { level } of DEFAULT_ROSTER_COMPOSITION) {
            for (const creature of creaturesByLevel(level)) {
                this.units.set(creature.creatureName, emptyBucket());
            }
        }
        for (const artifact of TIER1_ARTIFACT_LIST) this.artifactsT1.set(String(artifact.id), emptyBucket());
        for (const artifact of TIER2_ARTIFACT_LIST) this.artifactsT2.set(String(artifact.id), emptyBucket());
        for (const plan of allAugmentPlans()) this.augmentPlans.set(planKey(plan), emptyBucket());
        for (const definition of AI_META_SYNERGY_DEFINITIONS) {
            for (const level of [1, 2, 3] as const) {
                this.synergies.set(aiMetaSynergyKey(definition.faction, definition.synergy, level), emptyBucket());
            }
        }
        for (const [kind, cap] of [
            ["Placement", 2],
            ["Armor", 3],
            ["Might", 3],
            ["Sniper", 3],
            ["Movement", 2],
        ] as const) {
            for (let level = 0; level <= cap; level += 1) {
                this.augmentLevels.set(`${kind}:${level}`, emptyBucket());
            }
        }
    }
    public add(record: IAiMetaPairRecord): void {
        if (record.evidence?.studyProfile)
            for (const budget of [5, 6, 7])
                for (const plan of isFullAugmentStudy(record.evidence.studyProfile)
                    ? enumeratePremiumAugmentPlans(budget)
                    : allAugmentPlans(budget)) {
                    if (!this.augmentPlans.has(planKey(plan))) this.augmentPlans.set(planKey(plan), emptyBucket());
                }
        if (isFullAugmentStudy(record.evidence?.studyProfile))
            for (let level = 0; level <= 3; level++)
                if (!this.augmentLevels.has(`Empower:${level}`))
                    this.augmentLevels.set(`Empower:${level}`, emptyBucket());
        this.pairs += 1;
        this.setupAssignments +=
            record.evidence?.studyProfile === "premium-ranked-current-v1" ? record.games.length * 2 : 2;
        this.games += record.games.length;
        this.mapGames[String(record.map)] = (this.mapGames[String(record.map)] ?? 0) + record.games.length;
        if (rosterSignature(record.armyA.roster) === rosterSignature(record.armyB.roster)) {
            this.distinctRosterViolations += 1;
        }
        if (!rostersAreStrictlyDistinct(record.armyA.roster, record.armyB.roster)) {
            this.overlappingCreatureViolations += 1;
        }
        for (const game of record.games) {
            if (game.winner === "draw") this.draws += 1;
            else if ((game.winner === "a") === game.aIsGreen) this.greenWins += 1;
            else this.redWins += 1;
            this.armageddonDecided += Number(game.armageddonDecided);
            this.rejectedActions += game.rejectedA + game.rejectedB;
            this.endReasons[game.endReason] = (this.endReasons[game.endReason] ?? 0) + 1;
        }
        const outcomeA = sideOutcome(record.games, "a");
        const outcomeB = sideOutcome(record.games, "b");
        this.addUnits(record.armyA, record.armyB, outcomeA, outcomeB);
        const observational = record.evidence?.studyProfile === "premium-ranked-current-v1";
        this.addArtifact(this.artifactsT1, record.armyA, record.armyB, outcomeA, outcomeB, 1, observational);
        this.addArtifact(this.artifactsT2, record.armyA, record.armyB, outcomeA, outcomeB, 2, observational);
        if (record.evidence?.studyProfile === "premium-ranked-current-v1") this.addActualSetups(record);
        else {
            this.addAugmentPlans(record.armyA, record.armyB, outcomeA, outcomeB);
            this.addAugmentLevels(record.armyA, record.armyB, outcomeA, outcomeB);
        }
        this.addSynergies(record.armyA, record.armyB, outcomeA, outcomeB);
    }
    private addActualSetups(record: IAiMetaPairRecord): void {
        const clusters = new Map<IMetricBucket, ICountedOutcome[]>();
        for (const [index, game] of record.games.entries())
            for (const side of ["a", "b"] as const) {
                const army = aiMetaActualArmy(record, index, side);
                const buckets = [bucketFor(this.augmentPlans, army.augment.planId)];
                for (const kind of ["Placement", "Armor", "Might", "Sniper", "Movement", "Empower"] as const)
                    buckets.push(
                        bucketFor(
                            this.augmentLevels,
                            `${kind}:${army.augment.plan[kind.toLowerCase() as keyof IPremiumAugmentPlan] ?? 0}`,
                        ),
                    );
                for (const bucket of buckets) {
                    bucket.selections++;
                    bucket.exploitSelections++;
                    const outcomes = clusters.get(bucket) ?? [];
                    outcomes.push(sideOutcome([game], side));
                    clusters.set(bucket, outcomes);
                }
            }
        // Every selected observation from both physical seats stays in the same independent family.
        for (const [bucket, outcomes] of clusters) {
            bucket.policy.addCluster(outcomes);
            bucket.strength.addCluster(outcomes);
        }
    }
    private addUnits(
        armyA: IAiMetaArmy,
        armyB: IAiMetaArmy,
        outcomeA: ICountedOutcome,
        outcomeB: ICountedOutcome,
    ): void {
        const namesA = new Set(armyA.roster.map((unit) => unit.creatureName));
        const namesB = new Set(armyB.roster.map((unit) => unit.creatureName));
        for (const name of namesA) {
            const bucket = bucketFor(this.units, name);
            bucket.selections += 1;
            if (!namesB.has(name)) {
                bucket.strength.add(outcomeA);
                bucket.policy.add(outcomeA);
            }
        }
        for (const name of namesB) {
            const bucket = bucketFor(this.units, name);
            bucket.selections += 1;
            if (!namesA.has(name)) {
                bucket.strength.add(outcomeB);
                bucket.policy.add(outcomeB);
            }
        }
    }
    private addArtifact(
        buckets: Map<string, IMetricBucket>,
        armyA: IAiMetaArmy,
        armyB: IAiMetaArmy,
        outcomeA: ICountedOutcome,
        outcomeB: ICountedOutcome,
        tier: 1 | 2,
        observational = false,
    ): void {
        const choiceA = tier === 1 ? armyA.artifactT1 : armyA.artifactT2;
        const choiceB = tier === 1 ? armyB.artifactT1 : armyB.artifactT2;
        const bucketA = bucketFor(buckets, String(choiceA.id));
        const bucketB = bucketFor(buckets, String(choiceB.id));
        for (const [bucket, mode] of [
            [bucketA, choiceA.mode],
            [bucketB, choiceB.mode],
        ] as const) {
            bucket.selections += 1;
            if (mode === "explore") bucket.exploreSelections += 1;
            else bucket.exploitSelections += 1;
        }
        if (choiceA.id === choiceB.id) {
            bucketA.policy.addCluster([outcomeA, outcomeB]);
            const randomized = [
                ...(choiceA.mode === "explore" ? [outcomeA] : []),
                ...(choiceB.mode === "explore" ? [outcomeB] : []),
            ];
            bucketA.strength.addCluster(observational ? [outcomeA, outcomeB] : randomized);
            return;
        }
        bucketA.policy.add(outcomeA);
        bucketB.policy.add(outcomeB);
        if (observational || choiceA.mode === "explore") bucketA.strength.add(outcomeA);
        if (observational || choiceB.mode === "explore") bucketB.strength.add(outcomeB);
    }
    private addAugmentPlans(
        armyA: IAiMetaArmy,
        armyB: IAiMetaArmy,
        outcomeA: ICountedOutcome,
        outcomeB: ICountedOutcome,
    ): void {
        const bucketA = bucketFor(this.augmentPlans, armyA.augment.planId);
        const bucketB = bucketFor(this.augmentPlans, armyB.augment.planId);
        for (const [bucket, mode] of [
            [bucketA, armyA.augment.mode],
            [bucketB, armyB.augment.mode],
        ] as const) {
            bucket.selections += 1;
            if (mode === "explore") bucket.exploreSelections += 1;
            else bucket.exploitSelections += 1;
        }
        if (armyA.augment.planId === armyB.augment.planId) {
            bucketA.policy.addCluster([outcomeA, outcomeB]);
            const randomized = [
                ...(armyA.augment.mode === "explore" ? [outcomeA] : []),
                ...(armyB.augment.mode === "explore" ? [outcomeB] : []),
            ];
            bucketA.strength.addCluster(randomized);
            return;
        }
        bucketA.policy.add(outcomeA);
        bucketB.policy.add(outcomeB);
        if (armyA.augment.mode === "explore") bucketA.strength.add(outcomeA);
        if (armyB.augment.mode === "explore") bucketB.strength.add(outcomeB);
    }
    private addAugmentLevels(
        armyA: IAiMetaArmy,
        armyB: IAiMetaArmy,
        outcomeA: ICountedOutcome,
        outcomeB: ICountedOutcome,
    ): void {
        for (const kind of ["Placement", "Armor", "Might", "Sniper", "Movement", "Empower"] as const) {
            if (
                kind === "Empower" &&
                armyA.augment.plan.empower === undefined &&
                armyB.augment.plan.empower === undefined
            )
                continue;
            const key = kind.toLowerCase() as keyof IPremiumAugmentPlan;
            const levelA = armyA.augment.plan[key] ?? 0;
            const levelB = armyB.augment.plan[key] ?? 0;
            const bucketA = bucketFor(this.augmentLevels, `${kind}:${levelA}`);
            const bucketB = bucketFor(this.augmentLevels, `${kind}:${levelB}`);
            for (const [bucket, mode] of [
                [bucketA, armyA.augment.mode],
                [bucketB, armyB.augment.mode],
            ] as const) {
                bucket.selections += 1;
                if (mode === "explore") bucket.exploreSelections += 1;
                else bucket.exploitSelections += 1;
            }
            if (levelA === levelB) {
                bucketA.policy.addCluster([outcomeA, outcomeB]);
                const randomized = [
                    ...(armyA.augment.mode === "explore" ? [outcomeA] : []),
                    ...(armyB.augment.mode === "explore" ? [outcomeB] : []),
                ];
                bucketA.strength.addCluster(randomized);
                continue;
            }
            bucketA.policy.add(outcomeA);
            bucketB.policy.add(outcomeB);
            if (armyA.augment.mode === "explore") bucketA.strength.add(outcomeA);
            if (armyB.augment.mode === "explore") bucketB.strength.add(outcomeB);
        }
    }
    private exactSynergies(army: IAiMetaArmy): Map<string, { faction: number; synergy: number; level: 1 | 2 | 3 }> {
        const exact = new Map<string, { faction: number; synergy: number; level: 1 | 2 | 3 }>();
        for (const choice of army.synergies) {
            if (!aiMetaSynergyDefinition(choice.faction, choice.synergy)) {
                throw new Error(`Unknown AI meta synergy ${choice.faction}:${choice.synergy}`);
            }
            const level = aiMetaSynergyLevel(army.creatureIds, choice.faction);
            if (!level) {
                throw new Error(`Inactive AI meta synergy ${choice.faction}:${choice.synergy}`);
            }
            const key = aiMetaSynergyKey(choice.faction, choice.synergy, level);
            if (exact.has(key)) throw new Error(`Duplicate AI meta synergy ${key}`);
            exact.set(key, { ...choice, level });
        }
        return exact;
    }
    /**
     * Synergies are deterministic and composition-linked, not randomized treatments. The primary tally uses
     * exact-key-exclusive matchups; policyScoreRate retains every selected-army outcome, including same-vs-same.
     */
    private addSynergies(
        armyA: IAiMetaArmy,
        armyB: IAiMetaArmy,
        outcomeA: ICountedOutcome,
        outcomeB: ICountedOutcome,
    ): void {
        const choicesA = this.exactSynergies(armyA);
        const choicesB = this.exactSynergies(armyB);
        for (const key of new Set([...choicesA.keys(), ...choicesB.keys()])) {
            const selectedA = choicesA.has(key);
            const selectedB = choicesB.has(key);
            const bucket = bucketFor(this.synergies, key);
            bucket.selections += Number(selectedA) + Number(selectedB);
            bucket.exploitSelections += Number(selectedA) + Number(selectedB);
            if (selectedA && selectedB) {
                bucket.policy.addCluster([outcomeA, outcomeB]);
                continue;
            }
            const outcome = selectedA ? outcomeA : outcomeB;
            bucket.strength.add(outcome);
            bucket.policy.add(outcome);
        }
    }
    private metricRow(
        key: string,
        name: string,
        bucket: IMetricBucket,
        extra: Partial<IAiMetaMetricRow> = {},
    ): IAiMetaMetricRow {
        const strength = bucket.strength.row();
        const policy = bucket.policy.row();
        return {
            cohort: this.cohort,
            map: this.map,
            key,
            name,
            ...strength,
            selected: bucket.selections,
            pickRate: this.pairs ? bucket.selections / (this.pairs * 2) : 0,
            exploitSelections: bucket.exploitSelections,
            exploreSelections: bucket.exploreSelections,
            policyPairs: policy.pairs,
            policyScoreRate: policy.scoreRate,
            policyWinRate: policy.winRate,
            policyCiLow: policy.ciLow,
            policyCiHigh: policy.ciHigh,
            ...extra,
        };
    }
    public rows(): IAiMetaSummary["rankings"] {
        const units = [...this.units.entries()].map(([name, bucket]) => {
            const level = UNIT_LEVEL_BY_NAME.get(name) ?? 0;
            return this.metricRow(name, name, bucket, { imageKey: `${slug(name)}_512`, kind: "unit", level });
        });
        const artifactsT1 = [...this.artifactsT1.entries()].map(([key, bucket]) =>
            this.metricRow(key, artifactName(1, Number(key)), bucket, {
                imageKey: artifactImageKey(1, Number(key)),
                kind: "artifact",
                tier: 1,
            }),
        );
        const artifactsT2 = [...this.artifactsT2.entries()].map(([key, bucket]) =>
            this.metricRow(key, artifactName(2, Number(key)), bucket, {
                imageKey: artifactImageKey(2, Number(key)),
                kind: "artifact",
                tier: 2,
            }),
        );
        const augmentPlans = [...this.augmentPlans.entries()].map(([key, bucket]) =>
            this.metricRow(key, key, bucket, {
                kind: "plan",
                imageKey: "board_augment_256",
                pickRate: this.setupAssignments ? bucket.selections / this.setupAssignments : 0,
            }),
        );
        const augmentLevels = [...this.augmentLevels.entries()].map(([key, bucket]) => {
            const [kind, level] = key.split(":");
            return this.metricRow(key, `${kind} L${level}`, bucket, {
                kind,
                pickRate: this.setupAssignments ? bucket.selections / this.setupAssignments : 0,
                level: Number(level),
                imageKey: `${kind.toLowerCase() === "placement" ? "board" : kind.toLowerCase()}_augment_256`,
            });
        });
        const synergies = [...this.synergies.entries()].map(([key, bucket]) => {
            const [factionName, synergyText, levelText] = key.split(":");
            const synergy = Number(synergyText);
            const level = Number(levelText);
            const definition = AI_META_SYNERGY_DEFINITIONS.find(
                (candidate) => candidate.factionName === factionName && candidate.synergy === synergy,
            );
            if (!definition || (level !== 1 && level !== 2 && level !== 3)) {
                throw new Error(`Invalid AI meta synergy ranking key ${key}`);
            }
            return this.metricRow(key, `${definition.factionName} · ${definition.synergyName} · L${level}`, bucket, {
                kind: "synergy",
                level,
                faction: definition.faction,
                synergy: definition.synergy,
                imageKey: definition.imageKey,
            });
        });
        for (const rows of [units, artifactsT1, artifactsT2, augmentPlans, augmentLevels, synergies]) {
            rows.sort((left, right) => right.scoreRate - left.scoreRate || right.pairs - left.pairs);
        }
        return { units, artifactsT1, artifactsT2, augmentPlans, augmentLevels, synergies };
    }
}

const UNIT_LEVEL_BY_NAME = new Map<string, number>();

function planKey(plan: IPremiumAugmentPlan): string {
    return premiumAugmentPlanId(plan);
}

function primeUnitLevels(record: IAiMetaPairRecord): void {
    for (const army of [record.armyA, record.armyB]) {
        for (const unit of army.roster) UNIT_LEVEL_BY_NAME.set(unit.creatureName, unit.level);
    }
}

export function isAiMetaRecordedMap(map: number): map is AiMetaRecordedMap {
    return (AI_META_RECORDED_MAPS as readonly number[]).includes(map);
}

export function isAiMetaLiveMap(map: number): map is (typeof AI_META_MAPS)[number] {
    return (AI_META_MAPS as readonly number[]).includes(map);
}

const dimensionKey = (cohort: string, map: AiMetaMapDimension): string => `${cohort}\u0000${map}`;

/** Aggregate every record across cohort and map dimensions without changing the pair-cluster statistics. */
export class AiMetaAggregation {
    public readonly doctrines = new AiMetaDoctrineCollector();
    private readonly dimensions = new Map<string, AiMetaAccumulator>();
    private readonly unitInteractions = new AiMetaUnitInteractionCollector();
    private accumulator(cohort: string, map: AiMetaMapDimension): AiMetaAccumulator {
        const key = dimensionKey(cohort, map);
        let accumulator = this.dimensions.get(key);
        if (!accumulator) {
            accumulator = new AiMetaAccumulator(cohort, map);
            this.dimensions.set(key, accumulator);
        }
        return accumulator;
    }
    public add(record: IAiMetaPairRecord): void {
        if (!AI_META_COHORTS.includes(record.cohort)) {
            throw new Error(`Unknown AI meta cohort in pair record: ${record.cohort}`);
        }
        if (!isAiMetaRecordedMap(record.map)) {
            throw new Error(`Unknown AI meta map in pair record: ${record.map}`);
        }
        primeUnitLevels(record);
        this.doctrines.add(record);
        this.unitInteractions.add(record);
        for (const [cohort, map] of [
            ["all", "all"],
            [record.cohort, "all"],
            ["all", record.map],
            [record.cohort, record.map],
        ] as const) {
            this.accumulator(cohort, map).add(record);
        }
        if (isAiMetaLiveMap(record.map)) {
            this.accumulator("all", "live").add(record);
            this.accumulator(record.cohort, "live").add(record);
        }
    }
    public get(cohort: string, map: AiMetaMapDimension): AiMetaAccumulator | undefined {
        return this.dimensions.get(dimensionKey(cohort, map));
    }
    public accumulators(): AiMetaAccumulator[] {
        const cohortOrder = (cohort: string): number =>
            cohort === "all" ? -1 : AI_META_COHORTS.indexOf(cohort as AiMetaCohort);
        const mapOrder = (map: AiMetaMapDimension): number =>
            map === "all"
                ? -2
                : map === "live"
                  ? -1
                  : AI_META_RECORDED_MAPS.indexOf(map as (typeof AI_META_RECORDED_MAPS)[number]);
        return [...this.dimensions.values()].sort(
            (left, right) =>
                mapOrder(left.map) - mapOrder(right.map) || cohortOrder(left.cohort) - cohortOrder(right.cohort),
        );
    }
    public rows(): IAiMetaRankings {
        return mergeRankings(this.accumulators());
    }
    public interactions(): IAiMetaUnitInteractionAnalysis {
        return this.unitInteractions.analyze();
    }
}

interface IWorkerReady {
    type: "ready";
}

interface IWorkerResult {
    type: "result";
    record: IAiMetaPairRecord;
}

interface IWorkerError {
    type: "error";
    error: string;
}

type WorkerReply = IWorkerReady | IWorkerResult | IWorkerError;

export type AiMetaFightProfileId =
    | "a13"
    | "a19"
    | "a19-work"
    | "a19-bot-seat"
    | "ranked-current-a19-work"
    | "ranked-current-zig-work"
    | "ranked-current-live-work";

/**
 * The profile an invocation that names none plays (owner, 2026-11-26: newly sealed research plans default to the
 * production bot-seat driver). A named profile, and every study that recorded one, keeps its own driver.
 */
export const AI_META_DEFAULT_FIGHT_PROFILE: AiMetaFightProfileId = "a19-bot-seat";

export interface IAiMetaFightProfile {
    id: AiMetaFightProfileId;
    title: string;
    provenance: Readonly<Record<string, unknown>>;
    workerEnvironment: Readonly<Record<string, string>>;
    strategyProfileId: AiMetaStrategyProfileId;
    fightVersion?: string;
    authoritativeRanked?: boolean;
    /** Finite search operation budgets decide every move instead of wall-clock deadlines (host-independent). */
    offlineDeterministicWork?: boolean;
    /** The searched seats' driver; omitted: the stock A19 search the profile's environment builds. */
    searchDriver?: A19BotSeatSearchDriverId;
}

const definedEnvironment = (
    environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> =>
    Object.freeze(
        Object.fromEntries(
            Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
    );

const AI_META_FIGHT_PROFILES: Readonly<Record<AiMetaFightProfileId, IAiMetaFightProfile>> = Object.freeze({
    /** The server's default bot seat as it plays when the source is frozen; every fight records the parts it played. */
    "ranked-current-live-work": Object.freeze({
        id: "ranked-current-live-work",
        title: "Heroes of Crypto — The Live Ranked AI: Learned Draft, Learned Setup and Live Search",
        fightVersion: "v0.8",
        authoritativeRanked: true,
        provenance: Object.freeze({
            ...V08_A19_PROFILE,
            name: "ranked-current+v0.8-live-work",
            searchBudget: "offline-deterministic-work",
            searchBackend: "verified-zig-live",
            livePlay: Object.freeze({
                draft: "learned draft; optional bans are skipped",
                setup: "learned setup judged by 24 short fights, the live rule while another game waits",
                swappedSeats: "maps 1 and 3 mirror the first fight's setups; on map 4 every seat chooses anew",
                search: "the live search of both seats without a clock",
            }),
            collectionPopulation:
                "current-ranked-draft-and-native-setup; prescribed cohorts use synthetic artifact assignments",
        }),
        workerEnvironment: definedEnvironment({
            ...buildV08A19SearchEnvironment(),
            V08_A19_SEARCH: "1",
            HOC_A19_CONTEXT_POLICY: "on",
            HOC_NATIVE_ROLLOUTS: "on",
            AI_META_RANKED_LIVE: "1",
        }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
        offlineDeterministicWork: true,
    }),
    "ranked-current-zig-work": Object.freeze({
        id: "ranked-current-zig-work",
        title: "Heroes of Crypto — Current Ranked Draft and Native Setup / Zig Deepening",
        fightVersion: "v0.8",
        authoritativeRanked: true,
        provenance: Object.freeze({
            ...V08_A19_PROFILE,
            name: "ranked-current+v0.8-zig-work",
            searchBudget: "offline-deterministic-work",
            searchBackend: "verified-zig-deepening",
            collectionPopulation:
                "current-ranked-draft-and-native-setup; prescribed cohorts use synthetic artifact assignments",
        }),
        workerEnvironment: definedEnvironment({
            ...buildV08A19SearchEnvironment(),
            V08_A19_SEARCH: "1",
            HOC_A19_CONTEXT_POLICY: "on",
            HOC_NATIVE_ROLLOUTS: "1",
            AI_META_RANKED_ZIG: "1",
        }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
        offlineDeterministicWork: true,
    }),
    "ranked-current-a19-work": Object.freeze({
        id: "ranked-current-a19-work",
        title: "Heroes of Crypto — Current Ranked Draft and Native Setup / A19 Combat",
        fightVersion: "v0.8",
        authoritativeRanked: true,
        provenance: Object.freeze({
            ...V08_A19_PROFILE,
            name: "ranked-current+v0.8-a19-work",
            searchBudget: "offline-deterministic-work",
            collectionPopulation:
                "current-ranked-draft-and-native-setup; prescribed cohorts use synthetic artifact assignments",
        }),
        workerEnvironment: definedEnvironment({
            ...buildV08A19SearchEnvironment(),
            V08_A19_SEARCH: "1",
            HOC_A19_CONTEXT_POLICY: "on",
        }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
        offlineDeterministicWork: true,
    }),
    a13: Object.freeze({
        id: "a13",
        title: "Heroes of Crypto — v0.8+a13 AI Meta Balance Cohorts",
        provenance: Object.freeze({
            name: AI_META_FIGHT_PROFILE,
            schema: V08_A13_PROFILE.schema,
            candidateId: V08_A13_PROFILE.candidateId,
            genomeSha256: V08_A13_PROFILE.genomeSha256,
            sourceBindingSha256: V08_A13_PROFILE.sourceBindingSha256,
            sourceBehaviorEnvironmentSha256: V08_A13_PROFILE.sourceBehaviorEnvironmentSha256,
            search: V08_A13_PROFILE.search,
            policy: V08_A13_PROFILE.policy,
            workerOverride: "V08_A13_SEARCH=1",
        }),
        workerEnvironment: definedEnvironment({ V08_A13_SEARCH: "1" }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
    }),
    a19: Object.freeze({
        id: "a19",
        title: "Heroes of Crypto — v0.8+a19 AI Meta Balance Cohorts",
        provenance: Object.freeze({
            name: "v0.8+a19",
            schema: V08_A19_PROFILE.schema,
            candidateId: V08_A19_PROFILE.candidateId,
            researchOnly: V08_A19_PROFILE.researchOnly,
            productionVersion: V08_A19_PROFILE.productionVersion,
            genomeSha256: V08_A19_PROFILE.genomeSha256,
            behaviorEnvironmentSha256: V08_A19_PROFILE.behaviorEnvironmentSha256,
            search: V08_A19_PROFILE.search,
            policy: V08_A19_PROFILE.policy,
            searchRules: V08_A19_PROFILE.searchRules,
            placementPolicy: V08_A19_PROFILE.placementPolicy,
            workerOverride: "V08_A19_SEARCH=1",
        }),
        workerEnvironment: definedEnvironment({
            ...buildV08A19SearchEnvironment(),
            V08_A19_SEARCH: "1",
        }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
    }),
    "a19-bot-seat": Object.freeze({
        id: "a19-bot-seat",
        title: "Heroes of Crypto — v0.8+a19 Production Bot-Seat Search AI Meta Balance Cohorts",
        provenance: Object.freeze({
            name: "v0.8+a19-bot-seat",
            schema: V08_A19_PROFILE.schema,
            candidateId: V08_A19_PROFILE.candidateId,
            researchOnly: true,
            productionVersion: V08_A19_PROFILE.productionVersion,
            genomeSha256: V08_A19_PROFILE.genomeSha256,
            behaviorEnvironmentSha256: V08_A19_PROFILE.behaviorEnvironmentSha256,
            search: V08_A19_PROFILE.search,
            policy: V08_A19_PROFILE.policy,
            searchRules: V08_A19_PROFILE.searchRules,
            placementPolicy: V08_A19_PROFILE.placementPolicy,
            searchBudget: "offline-deterministic-work",
            searchDriver: A19_BOT_SEAT_SEARCH_DRIVER,
            workerOverride: "server bot-search environment; V08_A19_SEARCH=1; searchOfflineDeterministicWork=true",
        }),
        workerEnvironment: definedEnvironment({ ...A19_BOT_SEAT_SEARCH_ENVIRONMENT, V08_A19_SEARCH: "1" }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
        offlineDeterministicWork: true,
        searchDriver: A19_BOT_SEAT_SEARCH_DRIVER.id,
    }),
    // a19-work keeps its name and budget. Its outputs from before 2026-11-26 played the A19 neural primary-tie
    // correction, which engaged on this 1,000 / 1,500 ms offline stock budget; it was removed that day by owner
    // decision, so later outputs play the native choice (its recorded searchRules no longer carry SEARCH_A19_NEURAL_TIES).
    "a19-work": Object.freeze({
        id: "a19-work",
        title: "Heroes of Crypto — v0.8+a19 Full-Search AI Meta Balance Cohorts",
        provenance: Object.freeze({
            name: "v0.8+a19-work",
            schema: V08_A19_PROFILE.schema,
            candidateId: V08_A19_PROFILE.candidateId,
            researchOnly: true,
            productionVersion: V08_A19_PROFILE.productionVersion,
            genomeSha256: V08_A19_PROFILE.genomeSha256,
            behaviorEnvironmentSha256: V08_A19_PROFILE.behaviorEnvironmentSha256,
            search: V08_A19_PROFILE.search,
            policy: V08_A19_PROFILE.policy,
            searchRules: V08_A19_PROFILE.searchRules,
            placementPolicy: V08_A19_PROFILE.placementPolicy,
            searchBudget: "offline-deterministic-work",
            offlineSearchEnvironment: AI_META_OFFLINE_SEARCH_ENVIRONMENT,
            workerOverride: "V08_A19_SEARCH=1; searchOfflineDeterministicWork=true",
        }),
        workerEnvironment: definedEnvironment({
            ...buildV08A19SearchEnvironment(),
            V08_A19_SEARCH: "1",
        }),
        strategyProfileId: AI_META_REGISTERED_VERSION_STRATEGY_PROFILE,
        offlineDeterministicWork: true,
    }),
});

export function resolveAiMetaFightProfile(profileId: string | undefined): IAiMetaFightProfile {
    const normalized = profileId?.trim();
    if (!normalized) {
        throw new Error(
            `AI meta fight profile is required; expected ${Object.keys(AI_META_FIGHT_PROFILES).join(", ")}`,
        );
    }
    const profile = AI_META_FIGHT_PROFILES[normalized as AiMetaFightProfileId];
    if (!profile) {
        throw new Error(
            `Unknown AI meta fight profile ${normalized}; expected ${Object.keys(AI_META_FIGHT_PROFILES).join(", ")}`,
        );
    }
    return profile.authoritativeRanked
        ? {
              ...profile,
              provenance: { ...profile.provenance, authoritativeSource: aiMetaAuthoritativeSource() },
              workerEnvironment: { ...profile.workerEnvironment, HOC_SERVER_LOC: aiMetaServerRoot() },
          }
        : profile;
}

const AI_META_FIXED_ENVIRONMENT = {
    SIM_NO_ACTIONS: "1",
    LIVETWIN: "1",
    FIGHT_MELEE_ROSTERS: "0",
} as const;

/** Remove simulation and model experiment flags before a worker statically imports fight-policy modules. */
export function sanitizedAiMetaEnvironment(
    source: NodeJS.ProcessEnv,
    fightProfile: IAiMetaFightProfile,
): NodeJS.ProcessEnv {
    const environment = { ...source };
    const exact = new Set([
        "AI_META_RANKED_LIVE",
        "AI_META_RANKED_ZIG",
        "COHORT",
        "FORCE_CREATURES",
        "GRID_MATRIX_CACHE_VERIFY",
        "MAPS",
        "PHASE_B_RUN_FINGERPRINT",
        "RANDOM",
        "SIM_NO_ACTIONS",
        "SIM_GRID_MATRIX_CACHE",
        "TEAM_WR_RANDOM",
        "VALUE_DATA",
        "VALUE_DATA_FEATURES",
    ]);
    for (const key of Object.keys(environment)) {
        if (/^(?:V\d+_|SEARCH_|Q\d+_|CEM_|FIGHT_|ROSTER_|AUGCA_)/.test(key) || exact.has(key)) {
            delete environment[key];
        }
    }
    return { ...environment, ...AI_META_FIXED_ENVIRONMENT, ...fightProfile.workerEnvironment };
}

export const AI_META_WORKER_RECYCLE_PAIRS = 500;

export interface IAiMetaWorkerPoolStats {
    workersStarted: number;
    workersRecycled: number;
}

export interface IAiMetaWorkerPoolOptions {
    recycleAfterPairs?: number;
    beforeWorkerStart?: () => void;
    /** Inclusive global pair index. Used by process-level cohort sharding without changing pair seeds. */
    pairStart?: number;
    /** Number of global pair indexes to dispatch. Defaults to the remainder of the cohort. */
    pairCount?: number;
    /** Verified missing fixed cases; never renumber their seeds on recovery. */
    pairIndexes?: readonly number[];
    /** Alternate worker entry used by lifecycle tests; production always uses the real cohort worker. */
    workerUrl?: URL;
}

export async function runAiMetaWorkerPool(
    options: IAiMetaRunOptions,
    concurrency: number,
    fightProfile: IAiMetaFightProfile,
    onRecord: (record: IAiMetaPairRecord, completed: number, total: number) => unknown | Promise<unknown>,
    workerPoolOptions: IAiMetaWorkerPoolOptions = {},
): Promise<IAiMetaWorkerPoolStats> {
    const recycleAfterPairs = workerPoolOptions.recycleAfterPairs ?? AI_META_WORKER_RECYCLE_PAIRS;
    if (!Number.isSafeInteger(recycleAfterPairs) || recycleAfterPairs < 1) {
        throw new RangeError(`recycleAfterPairs must be a positive safe integer; got ${recycleAfterPairs}`);
    }
    const fullPairCount = options.games / AI_META_GAMES_PER_MATCHUP;
    const pairStart = workerPoolOptions.pairStart ?? 0;
    const windowCount = workerPoolOptions.pairCount ?? fullPairCount - pairStart;
    if (
        !Number.isSafeInteger(pairStart) ||
        pairStart < 0 ||
        !Number.isSafeInteger(windowCount) ||
        windowCount < 1 ||
        pairStart + windowCount > fullPairCount
    ) {
        throw new RangeError(
            `pair window must be inside [0, ${fullPairCount}); got start ${pairStart}, count ${windowCount}`,
        );
    }
    const indexes = workerPoolOptions.pairIndexes ?? Array.from({ length: windowCount }, (_, i) => pairStart + i);
    if (
        new Set(indexes).size !== indexes.length ||
        indexes.some((pair) => !Number.isSafeInteger(pair) || pair < pairStart || pair >= pairStart + windowCount)
    )
        throw new Error("Missing-case schedule contains duplicate or out-of-window pair indexes");
    const total = indexes.length;
    if (!total) return { workersStarted: 0, workersRecycled: 0 };
    const poolSize = Math.max(1, Math.min(Math.floor(concurrency), total));
    const workerUrl = workerPoolOptions.workerUrl ?? new URL("./ai_meta_cohorts_worker.ts", import.meta.url);
    const workerEnvironment = sanitizedAiMetaEnvironment(process.env, fightProfile);
    return new Promise<IAiMetaWorkerPoolStats>((resolvePromise, rejectPromise) => {
        const workers = new Set<Worker>();
        let dispatched = 0;
        let completed = 0;
        let settled = false;
        let workersStarted = 0;
        let workersRecycled = 0;
        const cleanup = (): void => {
            for (const worker of workers) void worker.terminate();
            workers.clear();
        };
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            cleanup();
            rejectPromise(error instanceof Error ? error : new Error(String(error)));
        };

        const startWorker = (recycled = false): void => {
            if (settled) return;
            try {
                workerPoolOptions.beforeWorkerStart?.();
            } catch (error) {
                fail(error);
                return;
            }
            const worker = new Worker(workerUrl, {
                workerData: {
                    options: {
                        ...options,
                        authoritativeRanked: fightProfile.authoritativeRanked ?? options.authoritativeRanked,
                    },
                    strategyProfileId: fightProfile.strategyProfileId,
                    offlineDeterministicWork: fightProfile.offlineDeterministicWork === true,
                    ...(fightProfile.searchDriver ? { searchDriver: fightProfile.searchDriver } : {}),
                },
                env: workerEnvironment,
            });
            workers.add(worker);
            workersStarted += 1;
            workersRecycled += Number(recycled);
            let pairsHandled = 0;
            let expectedExit = false;
            let recycleOnExit = false;
            let assignedPair: number | undefined;
            const stop = (recycle = false): void => {
                if (expectedExit) return;
                expectedExit = true;
                recycleOnExit = recycle;
                void worker.terminate();
            };
            const dispatch = (): void => {
                if (dispatched >= total) {
                    stop();
                    return;
                }
                assignedPair = indexes[dispatched];
                worker.postMessage({ type: "pair", pair: assignedPair });
                dispatched += 1;
            };
            const handleMessage = async (message: WorkerReply) => {
                if (settled) return;
                if (message.type === "ready") {
                    dispatch();
                    return;
                }
                if (message.type === "error") {
                    fail(new Error(message.error));
                    return;
                }
                if (assignedPair === undefined || message.record.pair !== assignedPair) {
                    fail(new Error("Worker returned an unexpected or duplicate fixed pair"));
                    return;
                }
                assignedPair = undefined;
                pairsHandled += 1;
                try {
                    await onRecord(message.record, completed + 1, total);
                } catch (error) {
                    fail(error);
                    return;
                }
                if (settled) return;
                completed += 1;
                if (completed === total) {
                    settled = true;
                    cleanup();
                    resolvePromise({ workersStarted, workersRecycled });
                } else if (pairsHandled >= recycleAfterPairs && dispatched < total) {
                    stop(true);
                } else {
                    dispatch();
                }
            };
            worker.on("message", (message: WorkerReply) => {
                void handleMessage(message).catch(fail);
            });
            worker.on("error", fail);
            worker.on("exit", (code) => {
                workers.delete(worker);
                if (settled) return;
                if (expectedExit) {
                    if (recycleOnExit && dispatched < total) startWorker(true);
                    return;
                }
                fail(new Error(`AI meta worker exited with code ${code}`));
            });
        };
        for (let index = 0; index < poolSize; index += 1) startWorker();
    });
}

function finishGzip(gzip: Gzip, output: ReturnType<typeof createWriteStream>): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
        output.on("finish", resolvePromise);
        output.on("error", rejectPromise);
        gzip.on("error", rejectPromise);
        gzip.end();
    });
}

/** A failed worker must not discard the last completed pair still buffered by gzip. */
export async function preserveAiMetaRawCapture(
    gzip: Gzip,
    output: ReturnType<typeof createWriteStream>,
    collect: () => Promise<unknown>,
): Promise<void> {
    let collectionError: unknown;
    let failed = false;
    try {
        await collect();
    } catch (error) {
        failed = true;
        collectionError = error;
    }
    try {
        await finishGzip(gzip, output);
    } catch (flushError) {
        if (failed) throw new AggregateError([collectionError, flushError], "Collection and raw capture both failed");
        throw flushError;
    }
    if (failed) throw collectionError;
}

function sourceFingerprint(): string {
    return fingerprintSourceTree(process.cwd(), ["src"], ["package.json"]);
}

/** Set in a compiled program (build_ai_meta_program.ts): the sources it was built from. */
declare const AI_META_PROGRAM_SOURCES: string | undefined;

/** The sources of a compiled program as they are on disk, the server's too when the program holds it. */
export const aiMetaProgramSources = (server: boolean): string =>
    [sourceFingerprint(), ...(server ? [aiMetaAuthoritativeSource().serverSha256] : [])].join(" ");

/** A run records the sources on disk, so a program built from others must not play it. */
function assertProgramSources(): void {
    if (typeof AI_META_PROGRAM_SOURCES === "undefined") return;
    if (aiMetaProgramSources(AI_META_PROGRAM_SOURCES.includes(" ")) !== AI_META_PROGRAM_SOURCES)
        throw new Error("The compiled collector was built from other sources: run build_ai_meta_program.ts again");
}

export interface IAiMetaSourceIdentity {
    commonCommit: string;
    commonDirty: boolean;
    commonStatus: string[];
    sourceSha256: string;
    dependencySha256?: string;
    frozenSource?: IAiMetaFrozenSource;
    runtime: string;
    executionHost: {
        platform: string;
        architecture: string;
        osRelease: string;
        cpuModel: string;
        logicalCpus: number;
        availableParallelism: number;
        totalMemoryBytes: number;
    };
}

export function captureAiMetaSourceIdentity(): IAiMetaSourceIdentity {
    const { commit, status } = captureGitSourceStatus();
    const processors = cpus();
    const sourceSha256 = sourceFingerprint();
    const frozenSource = readAiMetaFrozenSource(process.cwd(), sourceSha256);
    return {
        commonCommit: frozenSource?.commonCommit ?? commit,
        commonDirty: frozenSource?.commonDirty ?? Boolean(status),
        commonStatus: frozenSource?.commonStatus ?? status.split("\n").filter(Boolean),
        sourceSha256,
        dependencySha256: fingerprintSourceTree(process.cwd(), [], ["package.json", "bun.lock"]),
        ...(frozenSource ? { frozenSource } : {}),
        runtime: `bun ${process.versions.bun ?? "unknown"}`,
        executionHost: {
            platform: platform(),
            architecture: arch(),
            osRelease: release(),
            cpuModel: processors[0]?.model ?? "unknown",
            logicalCpus: processors.length,
            availableParallelism: availableParallelism(),
            // In whole GiB: the kernel's own share changes a little at every restart, which may resume a run.
            totalMemoryBytes: Math.round(totalmem() / 2 ** 30) * 2 ** 30,
        },
    };
}

function assertAiMetaSourceIdentity(expected: IAiMetaSourceIdentity): void {
    const current = captureAiMetaSourceIdentity();
    if (
        current.commonCommit !== expected.commonCommit ||
        current.sourceSha256 !== expected.sourceSha256 ||
        current.dependencySha256 !== expected.dependencySha256
    ) {
        throw new Error(
            "AI meta source changed between cohort worker waves; preserving the partial run instead of mixing source identities",
        );
    }
}

function mergeRankings(accumulators: readonly AiMetaAccumulator[]): IAiMetaRankings {
    const merged: IAiMetaRankings = {
        units: [],
        artifactsT1: [],
        artifactsT2: [],
        augmentPlans: [],
        augmentLevels: [],
        synergies: [],
    };
    for (const accumulator of accumulators) {
        const rows = accumulator.rows();
        merged.units.push(...rows.units);
        merged.artifactsT1.push(...rows.artifactsT1);
        merged.artifactsT2.push(...rows.artifactsT2);
        merged.augmentPlans.push(...rows.augmentPlans);
        merged.augmentLevels.push(...rows.augmentLevels);
        merged.synergies.push(...rows.synergies);
    }
    return merged;
}

function writeSummary(
    path: string,
    complete: boolean,
    startedAt: string,
    requestedCohorts: readonly AiMetaCohort[],
    gamesPerCohort: number,
    pairStart: number,
    pairCount: number,
    baseSeed: number,
    concurrency: number,
    parallelCohorts: number,
    fightProfile: IAiMetaFightProfile,
    runIdentity: IAiMetaSourceIdentity,
    qualities: ICohortQuality[],
    aggregation: AiMetaAggregation,
): void {
    const summary: IAiMetaSummary = {
        schemaVersion: AI_META_SCHEMA_VERSION,
        complete,
        generatedAt: new Date().toISOString(),
        provenance: {
            title: fightProfile.title,
            startedAt,
            gamesPerCohort,
            pairWindow: {
                start: pairStart,
                count: pairCount,
                fullPairCount: gamesPerCohort / AI_META_GAMES_PER_MATCHUP,
            },
            requestedCohorts,
            totalGames: qualities.reduce((sum, quality) => sum + quality.games, 0),
            totalPairs: qualities.reduce((sum, quality) => sum + quality.pairs, 0),
            outputContract: {
                schema: "ai-meta-outputs-v1",
                mode: process.env.AI_META_OUTPUT_MODE ?? "premium",
                required:
                    (process.env.AI_META_OUTPUT_MODE ?? "premium") === "premium"
                        ? ["premium.sqlite", "premium-readiness.json", "ai-meta.outputs.json"]
                        : [],
            },
            baseSeed,
            concurrency,
            parallelCohorts,
            fightVersion: fightProfile.fightVersion ?? AI_META_FIGHT_VERSION,
            fightProfile: {
                ...fightProfile.provenance,
                // The sharded merger compares this object: captures and legacy runs must not be mixed.
                evidenceSchema: aiMetaStudyFromEnvironment()
                    ? premiumStudyEvidenceSchema(aiMetaStudyFromEnvironment()!)
                    : process.env.AI_META_COLLECT_EVIDENCE === "1"
                      ? AI_META_EVIDENCE_SCHEMA
                      : null,
                studyProfile: aiMetaStudyFromEnvironment() ?? "legacy-oracle",
                draftExplorationRate:
                    aiMetaStudyFromEnvironment() &&
                    (aiMetaStudyFromEnvironment() === PREMIUM_META_POLICY_LEARNING_STUDY ||
                        !fightProfile.authoritativeRanked)
                        ? 0.2
                        : 0,
                ...(aiMetaStudyFromEnvironment() === PREMIUM_META_POLICY_LEARNING_STUDY
                    ? {
                          collectionContract: "policy-learning-v1",
                          formationExplorationRate: 0.2,
                          formationProposalPolicy: "incumbent-and-deduplicated-zone-reflections-v1",
                          setupExecutionContract: "headless-meta-ranked-sides-not-server-qualified",
                          splitPolicy: "existing-tactical-splits-not-randomized",
                          decisionLabels: "logged-policy-outcome-not-paired-alternative",
                      }
                    : {}),
                artifactExplorationRate: process.env.AI_META_ARTIFACT_UNIFORM === "1" ? 1 : AI_META_EXPLORATION_RATE,
                ...(fightProfile.authoritativeRanked
                    ? {
                          draftExplorationRate: 0,
                          setupExecutionContract: "native-current-public-ranked-setup",
                          setupAttribution: "per-fight-actual-purchases",
                          rankedArtifactExplorationRate: 0,
                          prescribedArtifactExplorationRate: 0.2,
                          decisionLabels: "observational-not-paired-alternatives",
                      }
                    : {}),
            },
            selectionPolicy: aiMetaStudyFromEnvironment() ?? AI_META_POLICY,
            rankedDraftPolicy: {
                spec: aiMetaStudyFromEnvironment() ? PREMIUM_META_DRAFT_SPEC : AI_META_RANKED_DRAFT_POLICY_SPEC,
                sequence: "live-ranked-pick-v1",
                visibility: "own prior picks plus legitimately revealed opponent identities",
            },
            explorationRate: AI_META_EXPLORATION_RATE,
            evidenceCollection:
                process.env.AI_META_COLLECT_EVIDENCE === "1"
                    ? {
                          schema: aiMetaStudyFromEnvironment()
                              ? premiumStudyEvidenceSchema(aiMetaStudyFromEnvironment()!)
                              : AI_META_EVIDENCE_SCHEMA,
                          lane: "baseline",
                          partition: "scenario-family-hash-80-10-10-v1",
                          records: [
                              "viewer-safe-draft-decisions",
                              "selection-distributions",
                              "split-ancestry",
                              "seat-formations",
                              "accepted-action-traces",
                              "attrition",
                          ],
                          telemetryScope: "accepted-action-events-not-complete-damage-attribution",
                          effectiveStartingUnits: Boolean(aiMetaStudyFromEnvironment()),
                          effectiveStartingBoard: Boolean(aiMetaStudyFromEnvironment()),
                          committedFightEvents: Boolean(aiMetaStudyFromEnvironment()),
                          terminalUnitsAndDisplayDamage: Boolean(aiMetaStudyFromEnvironment()),
                          turnExecutionTraces: Boolean(aiMetaStudyFromEnvironment()),
                          geometry: aiMetaStudyFromEnvironment() ? "ranked-sides" : "legacy-corners",
                          setupVisibility: aiMetaStudyFromEnvironment()
                              ? isPublicSetupStudy(aiMetaStudyFromEnvironment())
                                  ? "post-draft-public-roster"
                                  : "draft-reveals-only"
                              : "post-draft-full-roster-oracle",
                          liveAdvisorEvaluation: false,
                      }
                    : null,
            rankingDimensions: ["units", "artifactsT1", "artifactsT2", "augmentPlans", "augmentLevels", "synergies"],
            synergyTracking: {
                schema: AI_META_SYNERGY_TRACKING,
                policySpec: AI_META_SYNERGY_POLICY_SPEC,
                policySha256: AI_META_SYNERGY_POLICY_SHA256,
                catalogRows: AI_META_SYNERGY_DEFINITIONS.length * 3,
                estimand:
                    "Exact active faction/choice/level associative performance; same-key mirrors excluded from scoreRate.",
            },
            unitInteractionTracking: {
                schema: AI_META_UNIT_INTERACTION_SCHEMA,
                scope: "Pooled live-map ally pairs, ally trios, and directional unit counters.",
                estimator: "Five-fold cross-fitted ridge residuals with unit and setup controls per cohort/map.",
            },
            maps: AI_META_MAPS,
            mapAllocation: aiMetaStudyFromEnvironment()
                ? "deterministic-pair-cycle-with-recorded-remainder"
                : "exact-three-map-seat-balance",
            rosterSlots: "2xL1, 2xL2, 1xL3, 1xL4",
            stackSizing: "expBudget (1000 XP per stack)",
            doctrineAndSynergies: `${aiMetaStudyFromEnvironment() ? "uniform doctrines (5/6/7 points)" : "SEE_NONE (7 points)"} with ${AI_META_SYNERGY_POLICY_SPEC} faction synergy picks`,
            nonMirroredGuarantee: "Opposing rosters have distinct signatures and no shared creature identities.",
            seatControl: fightProfile.authoritativeRanked
                ? "Each distinct army pair swaps physical seats; native terrain-sensitive purchases and formation are re-evaluated and recorded per fight."
                : "Each distinct matchup is fought twice with the complete armies and setups swapping seats.",
            interpretation: fightProfile.authoritativeRanked
                ? "Current native ranked draft and public Setup; prescribed cohorts bypass drafting and use synthetic artifacts. All rates are observational associations, with actual per-fight purchases and whole-family uncertainty. Independent uniform doctrines do not imply counterfactual outcome labels."
                : aiMetaStudyFromEnvironment()
                  ? "Premium coverage study: ranked-draft retains draft artifacts; synthetic artifact sampling uses no enemy roster. Augment setup visibility follows the recorded study profile. Draft actions explore visible attempts, including collisions. Results are associations under the recorded continuation, not proven advisor improvements."
                  : "Artifact and augment strength uses uniform exploration assignments; policyScoreRate describes all contextual-policy selections. Synergy rows are exact active choice/level associations confounded by faction composition, not randomized causal effects. Tier-1/Tier-2 contextual selection is a post-draft oracle, not deployable live timing.",
            ...runIdentity,
        },
        cohorts: qualities,
        rankings: aggregation.rows(),
        doctrines: aggregation.doctrines.result(),
        ...(complete ? { interactions: aggregation.interactions() } : {}),
    };
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`);
}

interface ICohortRunResult {
    accumulator: AiMetaAccumulator;
    quality: ICohortQuality;
}

async function runCohort(
    cohort: AiMetaCohort,
    gamesPerCohort: number,
    baseSeed: number,
    pairStart: number,
    pairCount: number,
    workers: number,
    fightProfile: IAiMetaFightProfile,
    outDir: string,
    aggregation: AiMetaAggregation,
    runIdentity: IAiMetaSourceIdentity,
    registrationHash: string,
): Promise<ICohortRunResult> {
    const options: IAiMetaRunOptions = {
        cohort,
        games: gamesPerCohort,
        baseSeed,
        collectEvidence: process.env.AI_META_COLLECT_EVIDENCE === "1",
        studyProfile: aiMetaStudyFromEnvironment(),
        authoritativeRanked: fightProfile.authoritativeRanked,
    };
    const accumulator = new AiMetaAccumulator(cohort);
    const rawPath = join(outDir, `${cohort}.pairs.jsonl.gz`);
    const checkpoints = new AiMetaPairCheckpoints(outDir, registrationHash, options);
    const indexes = Array.from({ length: pairCount }, (_, i) => pairStart + i);
    const missing = indexes.filter((pair) => !checkpoints.read(pair));
    const cohortStarted = Date.now();
    const windowGames = pairCount * AI_META_GAMES_PER_MATCHUP;
    let lastPrinted = 0;
    console.log(`\n[${cohort}] ${AI_META_COHORT_DESCRIPTIONS[cohort]} (${workers} workers)`);
    await runAiMetaWorkerPool(
        options,
        workers,
        fightProfile,
        (record, completed, total) => {
            checkpoints.save(record);
            const now = Date.now();
            if (completed === total || now - lastPrinted >= 10_000) {
                const games = completed * AI_META_GAMES_PER_MATCHUP;
                const elapsed = Math.max(0.001, (now - cohortStarted) / 1000);
                console.log(
                    `  [${cohort}] ${games.toLocaleString()}/${windowGames.toLocaleString()} games ` +
                        `(${(games / elapsed).toFixed(1)}/s, ${Math.floor((100 * completed) / total)}%)`,
                );
                lastPrinted = now;
            }
        },
        {
            beforeWorkerStart: () => {
                assertAiMetaSourceIdentity(runIdentity);
                if (
                    fightProfile.authoritativeRanked &&
                    JSON.stringify(aiMetaAuthoritativeSource()) !==
                        JSON.stringify(fightProfile.provenance.authoritativeSource)
                )
                    throw new Error("Authoritative source changed; preserve the partial collection");
            },
            pairStart,
            pairCount,
            pairIndexes: missing,
        },
    );
    // Rebuild the derived archive in fixed order after every pair is durable. A killed
    // collector can lose at most its in-flight pair; completed checkpoints remain valid.
    const output = createWriteStream(`${rawPath}.pending`);
    const gzip = createGzip({ level: 6 });
    gzip.pipe(output);
    await preserveAiMetaRawCapture(gzip, output, async () => {
        for (const pair of indexes) {
            const record = checkpoints.read(pair);
            if (!record) throw new Error(`Missing fixed pair ${cohort}/${pair}`);
            accumulator.add(record);
            aggregation.add(record);
            if (!gzip.write(`${JSON.stringify(record)}\n`)) await once(gzip, "drain");
        }
    });
    renameSync(`${rawPath}.pending`, rawPath);
    const seconds = (Date.now() - cohortStarted) / 1000;
    const quality: ICohortQuality = {
        cohort,
        description: AI_META_COHORT_DESCRIPTIONS[cohort],
        pairs: accumulator.pairs,
        games: accumulator.games,
        greenWins: accumulator.greenWins,
        redWins: accumulator.redWins,
        draws: accumulator.draws,
        armageddonDecided: accumulator.armageddonDecided,
        rejectedActions: accumulator.rejectedActions,
        distinctRosterViolations: accumulator.distinctRosterViolations,
        overlappingCreatureViolations: accumulator.overlappingCreatureViolations,
        mapGames: accumulator.mapGames,
        endReasons: accumulator.endReasons,
        seconds,
        gamesPerSecond: (missing.length * 2) / Math.max(0.001, seconds),
        newlySimulatedGames: missing.length * 2,
        reusedGames: (pairCount - missing.length) * 2,
        rawPath: basename(rawPath),
    };
    console.log(
        `  [${cohort}] complete in ${(seconds / 60).toFixed(1)}m; draws ${quality.draws}; ` +
            `rejections ${quality.rejectedActions}; roster violations ` +
            `${quality.distinctRosterViolations + quality.overlappingCreatureViolations}`,
    );
    console.log(`  [${cohort}] simulated ${missing.length * 2}; reused ${(pairCount - missing.length) * 2} fights`);
    return { accumulator, quality };
}

const AI_META_USAGE =
    "Usage: bun src/simulation/measure_ai_meta_cohorts.ts " +
    "[games-per-cohort=150000] [base-seed=85000717] [out-dir] [concurrency] [cohorts-csv] [parallel-cohorts] " +
    "[fight-profile=a19-bot-seat|a13|a19|a19-work|ranked-current-a19-work|ranked-current-zig-work|" +
    "ranked-current-live-work] [pair-start=0] [pair-count=all]. " +
    "An empty or omitted fight profile plays a19-bot-seat (the production bot seat's deep-fit search, neural off, " +
    "offline deterministic work); a named profile keeps its own driver. " +
    "Defaults to premium-ranked-v4 learning capture and an audited premium.sqlite (a19-bot-seat or a19-work). " +
    "Outcome-only research requires AI_META_OUTPUT_MODE=legacy-oracle explicitly. " +
    "Sharded drivers set AI_META_SHARD=1 and finalize the merged study with ai_meta_outputs.ts.";

export function validateAiMetaGamesPerCohort(games: number, premiumStudy = false): void {
    const mapCycleGames = premiumStudy ? AI_META_GAMES_PER_MATCHUP : AI_META_GAMES_PER_MATCHUP * AI_META_MAPS.length;
    if (!Number.isSafeInteger(games) || games < mapCycleGames || games % mapCycleGames !== 0) {
        throw new RangeError(
            `gamesPerCohort must be a positive safe integer divisible by ${mapCycleGames}; got ${games}`,
        );
    }
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    if (argv[0] === "--help" || argv[0] === "-h") {
        console.log(AI_META_USAGE);
        return;
    }
    if (argv.length > 9) throw new Error(AI_META_USAGE);
    const fightProfile = resolveAiMetaFightProfile(argv[6]?.trim() ? argv[6] : AI_META_DEFAULT_FIGHT_PROFILE);
    const outputContract = aiMetaOutputContract(fightProfile.id, process.env);
    if (outputContract.studyProfile) process.env.AI_META_STUDY_PROFILE = outputContract.studyProfile;
    if (outputContract.collectEvidence) process.env.AI_META_COLLECT_EVIDENCE = "1";
    const gamesPerCohort = Number(argv[0] ?? 150_000);
    validateAiMetaGamesPerCohort(gamesPerCohort, Boolean(aiMetaStudyFromEnvironment()));
    const baseSeed = Number(argv[1] ?? 85_000_717);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = resolve(argv[2] ?? join(process.cwd(), "sim-out", `ai-meta-${stamp}`));
    const fullPairCount = gamesPerCohort / AI_META_GAMES_PER_MATCHUP;
    const pairStart = Number(argv[7] ?? 0);
    const pairCount = Number(argv[8] ?? fullPairCount - pairStart);
    const concurrency = Math.min(Number(argv[3] ?? Math.min(12, availableParallelism())), Math.max(1, pairCount));
    const requested = (argv[4] ? argv[4].split(",") : [...AI_META_COHORTS]).map((value) => value.trim());
    const cohorts = requested.map((value) => {
        if (!AI_META_COHORTS.includes(value as AiMetaCohort)) {
            throw new Error(`Unknown cohort ${value}; expected ${AI_META_COHORTS.join(", ")}`);
        }
        return value as AiMetaCohort;
    });
    if (new Set(cohorts).size !== cohorts.length) throw new Error("Duplicate cohorts are not allowed");
    const parallelCohorts = Math.min(Number(argv[5] ?? Math.min(3, cohorts.length)), cohorts.length, concurrency);
    if (process.env.AI_META_COLLECT_EVIDENCE === "1" && !fightProfile.offlineDeterministicWork) {
        throw new Error("AI_META_COLLECT_EVIDENCE=1 requires the a19-work fight profile");
    }
    const completePairWindow = pairStart === 0 && pairCount === fullPairCount;
    if (!Number.isSafeInteger(baseSeed)) throw new RangeError(`baseSeed must be a safe integer; got ${baseSeed}`);
    if (
        !Number.isSafeInteger(pairStart) ||
        pairStart < 0 ||
        !Number.isSafeInteger(pairCount) ||
        pairCount < 1 ||
        pairStart + pairCount > fullPairCount
    ) {
        throw new RangeError(
            `pair window must be inside [0, ${fullPairCount}); got start ${pairStart}, count ${pairCount}`,
        );
    }
    if (!Number.isInteger(concurrency) || concurrency < 1) {
        throw new RangeError(`concurrency must be a positive integer; got ${concurrency}`);
    }
    if (!Number.isInteger(parallelCohorts) || parallelCohorts < 1) {
        throw new RangeError(`parallelCohorts must be a positive integer; got ${parallelCohorts}`);
    }
    if (!completePairWindow && (cohorts.length !== 1 || parallelCohorts !== 1)) {
        throw new Error("A sliced AI-meta invocation must contain exactly one cohort and parallelCohorts=1");
    }
    const resume = process.env.AI_META_RESUME === "1";
    if (existsSync(outDir) && (lstatSync(outDir).isSymbolicLink() || (!resume && readdirSync(outDir).length)))
        throw new Error(`Refusing non-empty or symlink output directory: ${outDir}`);
    mkdirSync(outDir, { recursive: true });
    const summaryPath = join(outDir, "ai-meta.summary.json");
    // Freeze identity before workers load the simulation. A shared main working tree may
    // keep changing while this multi-hour run is in progress.
    assertProgramSources();
    const runIdentity = captureAiMetaSourceIdentity();
    const run = openAiMetaRun(
        outDir,
        {
            gamesPerCohort,
            baseSeed,
            cohorts,
            pairStart,
            pairCount,
            concurrency,
            parallelCohorts,
            fightProfile,
            outputContract,
            runIdentity,
        },
        resume,
    );
    try {
        const startedAt: string = run.registration.startedAt;
        const existingCapture = join(outDir, "ai-meta.captured-summary.json");
        if (resume && existsSync(existingCapture)) {
            await finalizeAiMetaOutputs(existingCapture, { publishSummaryPath: summaryPath });
            console.log("Completed artifact-only recovery; zero simulations.");
            return;
        }
        const aggregation = new AiMetaAggregation();
        const qualities: ICohortQuality[] = [];

        console.log(
            `AI meta: ${cohorts.length} cohorts x ${gamesPerCohort.toLocaleString()} non-mirrored fights, ` +
                `${concurrency} total workers across ${parallelCohorts} parallel cohorts, seed ${baseSeed}, ` +
                `profile ${fightProfile.id} -> ${outDir}`,
        );
        if (!completePairWindow) {
            console.log(
                `Pair window [${pairStart.toLocaleString()}, ${(pairStart + pairCount).toLocaleString()}) of ` +
                    `${fullPairCount.toLocaleString()} (${(pairCount * AI_META_GAMES_PER_MATCHUP).toLocaleString()} fights).`,
            );
        }
        console.log(
            `Policy ${aiMetaStudyFromEnvironment() ?? AI_META_POLICY}; exploration ${(AI_META_EXPLORATION_RATE * 100).toFixed(0)}% per setup component.`,
        );
        if (outputContract.mode === "legacy-oracle")
            console.log("Explicit legacy-oracle run: no Premium SQLite will be generated.");

        for (let offset = 0; offset < cohorts.length; offset += parallelCohorts) {
            assertAiMetaSourceIdentity(runIdentity);
            const wave = cohorts.slice(offset, offset + parallelCohorts);
            const workersBase = Math.floor(concurrency / wave.length);
            const extraWorkers = concurrency % wave.length;
            const results = await Promise.all(
                wave.map((cohort, index) =>
                    runCohort(
                        cohort,
                        gamesPerCohort,
                        baseSeed,
                        pairStart,
                        pairCount,
                        workersBase + Number(index < extraWorkers),
                        fightProfile,
                        outDir,
                        aggregation,
                        runIdentity,
                        run.registration.identitySha256,
                    ),
                ),
            );
            for (const result of results) {
                qualities.push(result.quality);
            }
            writeSummary(
                summaryPath,
                false,
                startedAt,
                cohorts,
                gamesPerCohort,
                pairStart,
                pairCount,
                baseSeed,
                concurrency,
                parallelCohorts,
                fightProfile,
                runIdentity,
                qualities,
                aggregation,
            );
        }

        const shard = process.env.AI_META_SHARD === "1" || !completePairWindow;
        const finalizePremium = !shard && outputContract.mode === "premium";
        const capturedPath = finalizePremium ? join(outDir, "ai-meta.captured-summary.json") : summaryPath;
        writeSummary(
            capturedPath,
            !shard,
            startedAt,
            cohorts,
            gamesPerCohort,
            pairStart,
            pairCount,
            baseSeed,
            concurrency,
            parallelCohorts,
            fightProfile,
            runIdentity,
            qualities,
            aggregation,
        );
        if (finalizePremium) {
            console.log("Capture finished; building and auditing Premium SQLite before completing the batch.");
            const outputs = await finalizeAiMetaOutputs(capturedPath, { publishSummaryPath: summaryPath });
            console.log(`Premium snapshot: ${join(outDir, outputs.snapshot.path)} (${outputs.snapshot.status})`);
        }
        console.log(
            `\n${shard ? "Shard captured (merge/finalization required)" : "Complete"}: ` +
                `${qualities.reduce((sum, quality) => sum + quality.games, 0).toLocaleString()} fights.`,
        );
        console.log(`Summary: ${summaryPath}`);
    } finally {
        run.close();
    }
}

if ((import.meta as unknown as { main?: boolean }).main) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
