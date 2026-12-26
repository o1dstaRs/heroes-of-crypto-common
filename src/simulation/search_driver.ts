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

import { friendlyShotBlockingBarrels } from "../ai/artifact_barrel_tactics";
import { getCellForPosition } from "../grid/grid_math";
import { A19_WANDERING_MAGE_SUPPORT_POLICY } from "../ai/wandering_mage_support";
import { reserveGravechainShortlistCandidate } from "../ai/gravechain_shortlist";
import { includeImprovingLastFuseTrade, reserveLastFuseShortlistCandidate } from "../ai/last_fuse_tactics";
import { canWaitOnHourglass } from "../engine/hourglass";
import {
    selectV08A19MaterialCandidateIndex,
    type A19MaterialArbitrationMode,
} from "../ai/versions/v0_8_a19_material_arbitration";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
    exactSelectionTailMargin,
    SearchSelectionBounds,
    type ISearchSelectionBoundPlan,
} from "./search_selection_bounds";
import {
    parseSearchRolloutAllocation,
    selectSearchRolloutSurvivors,
    type SearchRolloutAllocation,
} from "./search_rollout_allocation";

import {
    enumerateCandidates,
    getAIStrategy,
    type CandidateKind,
    type IAIStrategy,
    type IDecisionContext,
    type IEnumeratedCandidate,
    type IEnumerateOptions,
} from "../ai";
import {
    appendNightmareGroundWall,
    proposeNightmareGroundWall,
    reserveNightmareWallMovement,
} from "../ai/nightmare_wall_movement";
import { throughShotLineEnabled } from "../ai/through_shot_line";
import { battleMageTargetsEnabled } from "../ai/battle_mage_targets";
import { isMindlessAiUnit, MINDLESS_AI_VERSION } from "../ai/unit_ai_overrides";
import {
    consumeWaitReplacement,
    canWaitOnHourglassMirror,
    extractWaitFeatures,
    extractWaitFeaturesV2Raw,
    waitIncumbentKindOf,
} from "../ai/versions/wait_scorer";
import {
    isV08StrongerRangedPostureWait,
    selectV08DamageSpellCandidate,
    selectV08DirectCombatCandidate,
    selectV08VineThrowCandidate,
    v08TeamRangedOutput,
} from "../ai/versions/v0_8";
import {
    buildV08BacklineProtectorIntent,
    buildV08BacklineWardIntent,
    isV08BacklineProtectorDecisionHardRisk,
    isV08BacklineProtectorPureMoveMeaningful,
    isV08BacklineWardPureMoveMeaningful,
    preservesV08BacklineProtectorIntent,
    preservesV08BacklineWardIntent,
} from "../ai/versions/v0_8_backline_protector";
import { v08ArmageddonPreservationOpportunity } from "../ai/versions/v0_8_armageddon_endgame";
import {
    selectV08A19ScoredCandidateIndex,
    V08_A19_SCORED_ARBITRATION_POLICY,
} from "../ai/versions/v0_8_a19_scored_arbitration";
import {
    applyV08FlyerBacklinePriority,
    isV08FlyerBacklinePriorityOn,
} from "../ai/versions/v0_8_flyer_backline_priority";
import { isV08DirectCombatDecision, v08DominantFinishState } from "../ai/versions/v0_8_dominant_finish";
import {
    reserveV08ReplayLeafChallenger,
    selectV08ReplayNearTieCandidateIndex,
    selectV08ReplayShortlistFocusCandidate,
    v08ReplayNativeRangedMatchupEligible,
    v08RankedReplayTiebreakSupportsGrid,
    V08_RANKED_REPLAY_TIEBREAK_EPSILON_ENV,
    V08_RANKED_REPLAY_TIEBREAK_VERSIONS_ENV,
} from "../ai/versions/v0_8_ranked_replay_tactics";

import {
    selectV08STargetPressureCandidate,
    V08S_URGENT_FINISH_START_LAP,
    V08_TARGET_PRESSURE_START_LAP,
} from "../ai/versions/v0_8s_finish";
import { createDecisionPathCatalog, DecisionPathCatalog } from "../ai/decision_path_catalog";
import type { GameAction } from "../engine/actions";
import type { GameEvent } from "../engine/events";
import { PBTypes } from "../generated/protobuf/v1/types";
import type { TeamType } from "../generated/protobuf/v1/types_gen";
import type { Unit } from "../units/unit";
import {
    captureDeterministicRandomState,
    getDeterministicRandomSource,
    type RandomSource,
    restoreDeterministicRandomState,
    setDeterministicRandomSource,
} from "../utils/lib";
import { hashSimulationParts, makeRng } from "./army";
import {
    compareNativeShadowBank,
    countNativeReason,
    disableNativeRollouts,
    emptyNativeRolloutStatistics,
    enterNativeRoot,
    getNativeRolloutBackend,
    type INativeArmyProfile,
    type INativeBankInput,
    type INativeCallResult,
    type INativeRolloutBackend,
    type INativeRolloutStatistics,
    type INativeShadowRollout,
    installNativeActiveUnitSentinel,
    nativeArmyProfile,
    nativeEnvironmentRefusal,
    nativeFixtureExpected,
    nativeLeafKind,
    nativePolicyHook,
    nativeReason,
    type NativeRolloutMode,
    nativeRolloutModeFromEnv,
    NativeRootScope,
    nativeSentinelsThrow,
    nativeShadowRateFromEnv,
    nativeTeamPolicy,
    offerNativeFixtureBank,
    reportNativeShadowMismatch,
    runNativeBank,
    runNativeTree,
} from "./native_rollouts";
import type { NativeRolloutReuse } from "./native_rollout_reuse";
import { makeSearchChanceStream } from "./search_chance_sampling";
import { BattleRollbackJournal, restoreBattle, snapshotBattle } from "./battle_snapshot";
import {
    IL_DATASET_VERSION,
    IL_FEATURE_FINGERPRINTS,
    IL_GAME_ROW_TYPE,
    IL_ROW_TYPE,
    ilActionSignature,
    ilCandidateFeatureVector,
    requireIlRunFingerprint,
    type IIlSearchConfig,
} from "./il_dataset";
import { ilCandidateActionEncoding } from "./il_action_features";
import type { ISearchLeafNet } from "./fight_net";
import type { ILookaheadDeps } from "./lookahead";
import { rankPureRangedDeadlineFinisherCandidates } from "./pure_ranged_deadline_finisher";
import {
    isPureRangedJitNoMeleeFocusStationaryIncumbent,
    PURE_RANGED_JIT_NO_MELEE_FOCUS_ACTIVATION_BUFFER,
    PURE_RANGED_JIT_NO_MELEE_FOCUS_DAMAGE_FLOOR,
    PURE_RANGED_JIT_NO_MELEE_FOCUS_END_LAP,
    PURE_RANGED_JIT_NO_MELEE_FOCUS_LAST_LAP,
    PURE_RANGED_JIT_NO_MELEE_FOCUS_START_LAP,
    pureRangedJitNoMeleeFocusActorEligible,
    pureRangedJitNoMeleeFocusLapEligible,
    rankPureRangedJitNoMeleeFocusCandidates,
} from "./pure_ranged_jit_no_melee_focus";
import {
    anyBoardParetoNoMeleeFocusActorAbility,
    DEFAULT_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE,
    isParetoNoMeleeFocusStationaryIncumbent,
    MIXED_SUPPORTED_PARETO_NO_MELEE_FOCUS_FUNNEL_STAGES,
    mixedSupportedParetoNoMeleeFocusContext,
    probeMixedSupportedParetoNoMeleeFocusFunnel,
    PURE_RANGED_PARETO_NO_MELEE_FOCUS_END_LAP,
    pureRangedParetoNoMeleeFocusLapEligible,
    pureRangedParetoNoMeleeFocusActorAbility,
    rankPureRangedParetoNoMeleeFocusCandidates,
    type MixedSupportedParetoNoMeleeFocusFunnelStage,
    type PureRangedParetoNoMeleeFocusScope,
} from "./pure_ranged_pareto_no_melee_focus";
import { rankPureRangedNoMeleePressureCandidates } from "./pure_ranged_no_melee_pressure";
import {
    canonicalPhaseBSeed,
    PHASE_B_DATASET_VERSION,
    PHASE_B_Q2_ROW_TYPE,
    type PhaseBLeafKind,
    requirePhaseBRunFingerprint,
} from "./phase_b_dataset";
import { advanceTowardEnemyAction, forceStalledLap } from "./turn_recovery";
import {
    captureFinishPressureState,
    finishPressureForSide,
    finishPressureProximity,
    type FinishPressureState,
} from "./v0_7_finish_pressure";
import {
    capturePureRangedTerminalState,
    pureRangedTerminalAdvantage,
    type PureRangedTerminalState,
} from "./v0_7_pure_ranged_terminal";
import { DEFAULT_V07_VALUE_WEIGHTS } from "./v0_7_value_weights";
import {
    createValueFeatureScratch,
    extractValueFeaturesV2,
    fillValueFeatures,
    fillValueFeaturesV2,
    VALUE_FEATURE_NAMES,
    VALUE_FEATURE_NAMES_V2,
} from "./value_features";
import { a19CarrierCohesionHoldsBack, a19IsEarlyIsolatingCarrierMove } from "../ai/carrier_cohesion";
import { applyA19KeepAttack, preferA19ShooterPin } from "../ai/keep_attack";
import { assertNoLegacySeatEnv, seatEnvName } from "../ai/seat_env";
import {
    REPLY_ENUMERATION,
    REPLY_GATE,
    REPLY_ROLLOUTS,
    REPLY_SHORTLIST,
    replySeed,
    type ISearchReplyModel,
} from "./search_reply_model";
import type { ISearchReplyTree, ISearchReplyTreeResult } from "./search_reply_tree";

/**
 * Search reads its switches at construction and again on a few later decisions. Node tests seal those
 * switches by writing process.env. The browser bundle replaces process.env with a fresh empty object, so
 * those writes never stick and production search stays off. An active overlay wins; otherwise the read
 * falls through to process.env, which keeps every existing Node scope byte-identical.
 */
let searchEnvOverlay: Readonly<Record<string, string | undefined>> | null = null;

function searchEnv(name: string): string | undefined {
    if (searchEnvOverlay !== null && Object.prototype.hasOwnProperty.call(searchEnvOverlay, name)) {
        return searchEnvOverlay[name];
    }
    return process.env[name];
}

/** A reply model replaces only the v0.8 script's moves (rollout.zig: decide == decideV08). */
function isNativeV08Strategy(strategy: IAIStrategy): boolean {
    const policy = nativeTeamPolicy(strategy);
    return typeof policy !== "string" && policy.version === "v0.8";
}

/** Bind SearchDriver's env reads to `environment` for `run`, then restore the previous overlay. */
export function withSearchEnvironment<T>(environment: Readonly<Record<string, string | undefined>>, run: () => T): T {
    const previous = searchEnvOverlay;
    searchEnvOverlay = environment;
    try {
        return run();
    } finally {
        searchEnvOverlay = previous;
    }
}

export const V08_RAPID_CHARGE_RESERVATION_ENV = "SEARCH_V08_RAPID_CHARGE_RESERVATION";
export const V08_RAPID_CHARGE_RESERVATION_VERSIONS_ENV = "SEARCH_V08_RAPID_CHARGE_RESERVATION_VERSIONS";
export const SEARCH_RESEARCH_HORIZON_ENV = "SEARCH_RESEARCH_HORIZON";
export const SEARCH_RESEARCH_HORIZON_VERSIONS_ENV = "SEARCH_RESEARCH_HORIZON_VERSIONS";
export const SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES_ENV = "SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES";
export const SEARCH_RESEARCH_SHORTLIST_ENV = "SEARCH_RESEARCH_SHORTLIST";
export const SEARCH_RESEARCH_SHORTLIST_VERSIONS_ENV = "SEARCH_RESEARCH_SHORTLIST_VERSIONS";
export const SEARCH_A19_SOLE_ABOMINATION_ARMAGEDDON_DEFEND_POLICY_ENV =
    "SEARCH_A19_SOLE_ABOMINATION_ARMAGEDDON_DEFEND_POLICY";

/** Keep one marked charger alternative beside the ordinary leaf winner; option-off is an exact identity. */
export function reserveResearchRapidChargeShortlist(
    candidates: readonly IEnumeratedCandidate[],
    challengers: readonly IEnumeratedCandidate[],
): readonly IEnumeratedCandidate[] {
    const reserved = candidates.find((candidate) => candidate.researchRapidChargeDifferentTargetReserved === true);
    return reserved && !challengers.includes(reserved) ? [...challengers, reserved] : challengers;
}

/**
 * B2 / RAWS — the WIDE-CANDIDATE ROLLOUT SEARCH driver (v0.7 roadmap).
 *
 * Generalizes lookahead.ts (2-ply, <=5 melee-only candidates, single-sample scoring) into a SearchDriver
 * over the F4 enumerated candidate generator (ai/candidates.ts): alternative melee (target x stand-cell)
 * pairs, alternative shot aims, area throws, every castable spell, defend and wait — for EVERY unit type.
 * Candidate 0 is always the incumbent policy decision (the anchor). For pre-v0.8 versions, plain MOVE
 * (kite/retreat-cell) candidates are EXCLUDED by default — that candidate class is ledger-dead twice (crude
 * hold and safe-frontier kiting both regressed). v0.8 always retains the nearest legal move for scored search
 * and hard-passive fallback; SEARCH_INCLUDE_MOVES=1 expands either policy to the configured move set.
 * SEARCH_ACTIVE_CHALLENGERS=1 is a research-only attrition probe: the incumbent anchor is always retained,
 * but generated wait/defend challengers are excluded so search cannot introduce a new passive action.
 * V08_AGGRESSIVE=1 is the a13 v0.8/v0.8s policy constraint. It preserves v0.8's hard exclusion of generated
 * Luck Shield/mountain challengers and its productive override for incumbent Luck Shield/mountain/no-op turns.
 * An incumbent strategic wait remains scored and is replaced only when an engine-valid attack, spell, or move
 * scores at least as well (a local zero gate). The explicit stronger-ranged posture wait keeps the normal rollout
 * gate so a numerical tie cannot make its melee screen abandon superior shooters. Late combat retains v0.8's
 * pre-Armageddon two-to-one-HP dominant-finish rule and forces an advance when no direct attack exists. The flag
 * is deliberately scoped to the two a13-compatible version names; historical versions are exact.
 * v0.8 goes further regardless of that probe: generated defend and mountain challengers are excluded. An
 * inherited defend/mountain remains candidate zero for fail-closed and observe-only semantics; normal active
 * search replaces it when an engine-valid productive challenger exists. Tactical wait remains a scored action.
 * The a13 policy (production v0.8 and its frozen-training v0.8s alias) adds target pressure at lap 6: an
 * inherited attack is retargeted to the
 * least-deadline-slack enemy. Ordinary/balanced stronger-ranged waits remain legal through lap 8; the inherited
 * >=2:1 dominant finish may press from lap 7. At lap 9 it universally forces a positive-damage attack and otherwise
 * the nearest advance. Coverage-preserving attack caps, shortlist, deadline, and circuit fallbacks all use the same
 * selector; historical decisions are unchanged. Production a13 also carries one legal Vine Throw through its
 * immediate-leaf shortlist: terrain/snare value only appears after future movement, so a leaf-only pre-pass cannot
 * safely prove the cast is dominated.
 * SEARCH_OBSERVE_ONLY=1 is a research-only shadow mode: search still scores candidates but always returns
 * the exact incumbent action-array reference. SEARCH_INCUMBENT_KINDS limits which incumbent action classes
 * enter shadow search (the filter runs before enumeration), and SEARCH_CHALLENGER_KINDS limits the generated
 * challenger classes. SEARCH_VALIDATION_ROLLOUTS independently re-scores the incumbent and discovery-best
 * challenger under a domain-separated paired-seed bank and reports through SEARCH_AUDIT_TURNS; its leaf delta
 * is diagnostic, not terminal proof. Validation is rejected with SEARCH_IL_DATASET so v3 IL rows stay exact.
 * SEARCH_SHORTLIST=<K> is an opt-in research cost control: score every candidate once at the immediate
 * post-action leaf, then run the configured horizon only for the incumbent plus the best K-1 legal
 * challengers. K includes the incumbent and must be >=2. Unset keeps the original full-candidate search.
 * SEARCH_DECISION_DEADLINE_MS=<positive ms> is an opt-in fail-closed rollout-comparison deadline. It is checked
 * between candidates, rollout actions, and simulated turns; an incomplete comparison restores the battle.
 * Historical versions return the exact incumbent. A v0.8 hard passive or dominant-finish turn first runs one
 * bounded immediate-action validity probe and returns that prevalidated fallback when one exists. The probe is
 * outside the comparison deadline but inside the circuit timer. The deadline must be strictly below the circuit
 * breaker, leaving restore and call-site headroom. SEARCH_WAIT_DEADLINE_POLICY=operation_bounded disables only
 * the wall-clock comparison deadline for aggressive v0.8/v0.8s wait incumbents; their finite shortlist, rollout
 * count, and turn horizon remain the deterministic operation bound. The default `profile` preserves all prior
 * versions and research configurations.
 * SEARCH_LATE_RANGED_FINISH_WEIGHT=<0..16> is a default-zero research overlay on the leaf logit. It rewards
 * late damage to the enemy's original army in proportion to the post-setup board's HP-weighted rangedness,
 * ramping from zero through lap 3 to full strength at the first Armageddon lap. Summons are excluded.
 * SEARCH_PURE_RANGED_TERMINAL_WEIGHT=<0..16> is a default-zero leaf-logit overlay restricted to battles in
 * which every original stack on both teams is RANGE. It compares the two armies' capped pre-Armageddon ammo
 * and post-ammo melee budgets, plus the HP barrier of No Melee stacks. Summons are excluded.
 * SEARCH_PURE_RANGED_NO_MELEE_PRESSURE=1 is a default-off, version-scoped terminal-barrier intervention for
 * those same all-ranged original boards. From lap one, a No Melee shooter keeps a legal stationary ranged kill
 * first; otherwise it pressures a living enemy No Melee stack before both terminal barriers exhaust ammunition.
 * SEARCH_PURE_RANGED_DEADLINE_FINISHER=1 is a separate default-off, version-scoped deadline arm. On the same
 * all-ranged boards, an Endless Quiver shooter preserves its normal opening targets until the enemy No Melee
 * barrier needs every remaining pre-Armageddon activation, then takes an engine-valid stationary barrier shot.
 * SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS=1 is a separate default-off, version-scoped target-focus arm. Before
 * lap nine on the same all-ranged boards, an exact Through Shot or Large Caliber shooter may redirect a positive
 * stationary shot to a living original No Melee target only when the aimed-primary kill estimate, total enemy/net
 * damage, friendly fire, and shot spend clear the configured safeguards. The optional
 * SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_DAMAGE_FLOOR is restricted to 0.9..1 and defaults to exact Pareto at
 * one. Both measured seats receive the same catalog; the scoped candidate seat may select the engine-validated
 * redirect. SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE defaults to `pure_ranged`; `any_board` widens catalog
 * collection to mixed boards but requires exact Pareto, native/current actor and target cards, original stacks,
 * and production v0.8 selection. `mixed_supported` is the narrower fixed-cohort arm: it structurally excludes
 * pure boards, admits only native Cyclops/Large-Caliber or Tsar-Cannon/Through-Shot actors, requires a nearby
 * original native melee ally and every reachable melee threat to be screened by one, and targets native Tsar
 * Cannons only. An empty reachable-threat set is safe only while that nearby native guard remains.
 * Each mixed-supported proposal emits a sparse v13 audit row even when SEARCH_AUDIT_TURNS is disabled.
 * SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS=1 is an independent default-off, version-scoped scheduler for ordinary
 * original shooters on those all-ranged boards. During laps 1..11 it locks an inherited stationary shot already
 * aimed at an armed original No Melee barrier, or redirects another stationary shot when the barrier has at most
 * one spare activation under the current-ammo optimistic upper bound (negative slack remains eligible). A
 * redirect preserves primary-target kill, at least 80% of enemy/net aggregate damage, and friendly-fire safety,
 * then passes the real engine probe. Both seats receive the same target-covered catalog; only the scoped
 * treatment seat may lock or redirect. This arm is mutually exclusive with every earlier pure-ranged
 * intervention, including the Pareto arm.
 * SEARCH_MAX_MOVE_SHOTS=<0..2> is a default-zero action-space probe. It adds at most one/two ordinary
 * move-then-range-shot challengers whose hypothetical origin crosses a damage band while preserving the exact
 * aimed target and interception. Sniper, piercing, AOE/throw, pinned destinations, and hazardous routes are
 * excluded; each surviving ordered action list is still applied through the real engine before it can win.
 * SEARCH_MOVE_SHOT_VERSIONS=<csv> scopes that probe to selected seats (for example `v0.8` while an identical
 * `v0.8s` seat remains the control). Unset defaults to SEARCH_VERSIONS; it is ignored while the max is zero.
 * SEARCH_RESEARCH_HORIZON=<positive integer> is a research-only override for normal full-turn rollouts.
 * SEARCH_RESEARCH_HORIZON_VERSIONS=<csv> is required with it and scopes the override to selected searched
 * versions, so one seat can test H18 while an otherwise identical control keeps SEARCH_HORIZON=12. Discovery
 * and domain-separated validation use the same seat-local cap; leaf, lap, and first-reply horizons are unchanged.
 * SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES=<positive integer> optionally narrows that override to acting teams
 * whose immutable post-setup army contains at least that many distinct, living, non-summoned native RANGE
 * creature names. Unset preserves the broad version-scoped override exactly; the key is invalid without the
 * research horizon pair.
 * SEARCH_RESEARCH_SHORTLIST=<integer >= 2> is a research-only override for SEARCH_SHORTLIST and requires an
 * explicit production shortlist. SEARCH_RESEARCH_SHORTLIST_VERSIONS=<csv> is required with it and scopes the
 * override to selected searched versions, so a candidate seat can score three finalists while its otherwise
 * identical control retains SEARCH_SHORTLIST=2. Immediate-leaf ranking and every full-turn shortlist consumer
 * use the acting seat's version; unset preserves the production shortlist exactly.
 * SEARCH_V08_RANKED_REPLAY_TIEBREAK_EPSILON=<0..0.05> adds a default-zero post-score preference among the
 * existing shortlist only. A replay-qualified focus/dive candidate may replace the raw best only when both
 * challengers independently clear SEARCH_GATE and their rollout means differ by no more than epsilon. It never
 * changes candidate enumeration, shortlisting, rollouts, incumbent gates, or search-disabled decisions.
 * SEARCH_V08_RANKED_REPLAY_TIEBREAK_VERSIONS=<csv> scopes that preference; unset inherits SEARCH_VERSIONS.
 * SEARCH_V08_RANKED_REPLAY_TIEBREAK_GRIDS=<numeric GridVals csv> scopes it by map; unset preserves all maps.
 * SEARCH_CIRCUIT_BREAKER_MS=<positive ms> provides a lower-bound research emulation of the ranked server's
 * outer per-match circuit: the first over-budget result still applies, then historical versions retain each later
 * incumbent. Under the operation-bounded wait policy, every later aggressive v0.8/v0.8s wait (ordinary or
 * stronger-ranged) gets a complete finite scored arbitration; the shortlist, rollout count, and horizon bound
 * each decision independently. v0.8 still engine-validates a bounded fallback for no-ops, Luck Shields, mountain
 * attacks, and dominant-finish turns. The live wrapper adds call-site overhead outside this timer.
 * v0.8 additionally treats a legal direct attack as lexicographically stronger than every non-combat action from
 * lap 9 onward while its living, non-summoned army has at least twice the enemy's HP. This narrow dominant-finish
 * tier bypasses probability saturation but still uses normal rollouts to choose among legal attacks.
 *
 * SCORING: each candidate is played through the REAL engine on the live battle state (battle_snapshot
 * save/restore around every rollout), then the game rolls forward — both sides playing their real
 * policies — to a fixed horizon of SEARCH_HORIZON unit-turns (default 12, roughly one lap). The leaf is
 * the LEARNED VALUE function (fit_value.mjs logistic weights over value_features.ts; the committed
 * LiveTwin fit is the default, V07_VALUE_WEIGHTS={b,w:[...]} overrides it, and `material` selects the
 * normalized-material fallback) expressed as P(win) for the acting team. Each candidate is scored by
 * SEARCH_ROLLOUTS (default 3)
 * PAIRED-SEED rollouts: rollout r uses the same private RNG seed for every candidate, so candidates are
 * compared on identical luck and the tournament's seeded stream is never advanced (same RNG hygiene as
 * lookahead.ts — source swapped around the whole search and restored in `finally`).
 *
 * OVERRIDE GATE: the incumbent is only overridden when the best challenger's MEAN leaf value exceeds the
 * incumbent's mean by at least SEARCH_GATE (default 0.01, i.e. one point of win probability). An
 * incumbent that is ILLEGAL in simulation (the engine rejects every real action — the case battle_engine
 * papers over with its advance/defend recovery) is always overridden by the best legal candidate.
 *
 * MODES (all default OFF -> byte-identical default behaviour):
 *   V07_SEARCH=1        — the search mode above, applied to strategy versions in SEARCH_VERSIONS
 *                         (default "v0.6s", the registered search-alias of v0.6 — so `run_tournament
 *                         v0.6s v0.6` measures exactly "v0.6 + search vs v0.6").
 *   Q2_WAIT_ABLATION=1  — the Q2 Tempo-Commander GATE-0 ablation (observational; never overrides): at
 *                         every decision point where the hourglass WAIT is available, score the same
 *                         candidate set under (a) a FIRST-ENEMY-REPLY horizon (what the shelved 2-ply
 *                         lookahead saw) and (b) a FULL-LAP horizon (rolls through hourglass-queue
 *                         resolution, so the wait branch actually sees its payoff), and log whether the
 *                         wait-vs-act choice FLIPS between horizons. Default SEARCH_VERSIONS "v0.6"
 *                         (both sides of a v0.6 mirror contribute on-policy decision points).
 *   Q2_ORACLE=1         — the Q2 Tempo-Commander GATE-1 act-vs-wait ORACLE (overriding): at every
 *                         decision point where the hourglass wait is engine-legal for the acting unit,
 *                         score ONLY {incumbent action, wait} — each by SEARCH_ROLLOUTS paired-seed
 *                         rollouts to the END-OF-LAP horizon (rolled THROUGH hourglass-queue
 *                         resolution, so the wait branch sees its second-mover payoff; a first-reply
 *                         horizon structurally undervalues wait — Gate-0 measured 40.5% verdict flips
 *                         between the two) — and take the wait when it beats the incumbent's mean by
 *                         SEARCH_GATE. NO other candidate class is generated or scored: this isolates
 *                         the tempo axis from B2's full wide-candidate search. An incumbent that
 *                         already waits is a degenerate {wait, wait} point and is kept unchanged (the
 *                         oracle only arbitrates act->wait; re-litigating policy waits is B2's job).
 *                         Default SEARCH_VERSIONS "v0.6s" (so `run_tournament v0.6s v0.6` measures
 *                         exactly "v0.6 + wait-oracle vs plain v0.6"). SEARCH_HORIZON is ignored — the
 *                         horizon is always the lap boundary (capped at MAX_LAP_HORIZON_TURNS).
 *
 * AUDIT (SEARCH_AUDIT=<jsonl path, or "1" for ./search_audit.jsonl>): one summary line per game with the
 * override/flip counters, per-class distributions and wall-clock cost; SEARCH_AUDIT_TURNS=1 adds one line
 * per searched turn. Every turn row carries a stable in-game identity (`seed`, `side`, `unitId`, `lap`,
 * `decisionOrdinal`) so replayed games can be deduplicated after a worker restart. Lines are buffered per
 * game and appended once; use search_audit_reducer.ts when multiple workers share an append-only path.
 *
 * IMITATION-LEARNING DATASET (SEARCH_IL_DATASET=<jsonl path>, search mode only, default OFF): one line
 * per SEARCHED decision with the state feature vectors already computed elsewhere in the pipeline (the
 * 41-dim wait-scorer vector + the 60-dim deployed V2 value basis), the full scored candidate set (kind,
 * action class, semantic signature, F4 enumeration-time features, canonical action metadata/features,
 * mean rollout leaf value),
 * the index the search finally chose (0 = incumbent kept) and the chosen action list verbatim. Row
 * schema and the validation/extraction consumer (optimizer/extract_il.mjs) live in ./il_dataset.ts;
 * v3 deliberately does not invoke or update the legacy fitter. Rows are buffered per game and appended
 * once in onMatchEnd, like the audit. Decisions abandoned by SEARCH_DECISION_DEADLINE_MS produce no row.
 *
 * Q2 GATE-2 DATASET (Q2_DATASET=<jsonl path>, oracle mode only): one line per wait-eligible decision
 * point with the FULL wait-scorer feature vector (ai/versions/wait_scorer.ts WAIT_FEATURE_NAMES — the 20
 * LiveTwin value features + tempo/hourglass context + unit-class flags + fmExposure + narrowing phase +
 * the incumbent rule's verdict + fixed crosses), the oracle's decision (y: 1 = wait) and the rollout
 * value delta (d, null on degenerate/rejected points). Rows: {t:"q2d", s: seed, g/r: versions, lap, u,
 * k: incumbent kind, iw: incumbent-already-waits, rej: engine-rejected-wait, y, d, f: [...]}. Buffered
 * per game and appended once in onMatchEnd, like the audit. Features are extracted with the SAME pure
 * extractor the deployed scorer uses, so fit weights wire into V07_WAIT_WEIGHTS unchanged.
 *
 * OPPONENT-MODEL MISMATCH (SEARCH_OPP_MODEL=<version>, experiment-only): inside rollouts, the ENEMY of the
 * searched unit is simulated with this strategy instead of its true one (the acting side keeps its real
 * policy, and the LIVE opponent still plays its true policy — only the search's internal model changes).
 * Quantifies how much of the search gain is perfect-opponent-model knowledge that live opponents won't
 * grant. Unknown version strings throw at construction — a silently ignored knob would fake the A/B.
 */

const MAX_LAP_HORIZON_TURNS = 64;
const MAX_REPLY_HORIZON_TURNS = 12;
const MIXED_SUPPORTED_PARETO_AUDIT_SCHEMA = "hoc.search.pareto_focus.v13";

type SearchMode = "off" | "search" | "ablation" | "oracle";
type HorizonMode = "leaf" | "turns" | "reply" | "lap";
type IncumbentKind = "idle" | "defend" | "wait" | "move" | "melee" | "shot" | "area_throw" | "spell" | "mine";
type WaitDeadlinePolicy = "profile" | "operation_bounded";

/** The slice of a candidate the rollout scorer actually consumes (lets the oracle skip enumeration). */
type ISearchCandidate = Pick<IEnumeratedCandidate, "kind" | "actions">;

interface ICachedSearchRollout {
    readonly score: number;
    readonly material?: number;
}

type SearchRolloutCache = Map<ISearchCandidate, Map<number, ICachedSearchRollout>>;

interface IIndexedCandidateScore {
    score: number;
    index: number;
}

export type SearchRollbackStrategy = "checkpoint" | "snapshot";

function resolveRollbackStrategy(value: string | undefined): SearchRollbackStrategy {
    const strategy = value?.trim();
    if (!strategy || strategy === "checkpoint") {
        return "checkpoint";
    }
    if (strategy === "snapshot") {
        return "snapshot";
    }
    throw new Error("SEARCH_ROLLBACK_STRATEGY must be checkpoint or snapshot");
}

class SearchDecisionDeadlineExceeded extends Error {
    public constructor() {
        super("Search decision deadline exceeded");
    }
}

/** Per-decision work limits for {@link SearchDriver.chooseDecisionWithinBudget}. */
export interface ISearchDecisionBudget {
    /** Rollout turns the decision may simulate (the deterministic work clock); more ends it as a deadline does. */
    readonly rolloutTurns?: number;
    /** Wall-clock deadline from the start of this decision's search; ignored under offline deterministic work. */
    readonly deadlineMs?: number;
    /** Shared only by the consecutive native search passes for one live action. */
    readonly nativeRolloutReuse?: NativeRolloutReuse;
    /** Report the decision's scored candidates (ISearchBudgetedDecision.scored) for a finalist pass. */
    readonly keepScored?: boolean;
}

/** The scored candidates of a budgeted decision, for a finalist pass (./bot_seat/finalist_pass.ts). */
export interface ISearchScoredCandidates {
    readonly candidates: readonly IEnumeratedCandidate[];
    /** The mean over the rollouts a candidate completed: offline tail bounds stop a hopeless candidate early. */
    readonly estimates: readonly number[];
    readonly materials: readonly number[] | undefined;
    /** What the selection could choose, without the candidates the keep-attack rule lowered. */
    readonly selectable: readonly number[];
}

/** Rollouts of chosen candidates in a pass of their own. */
export interface ISearchFinalistRequest {
    readonly rollouts: number;
    /** The opponent looks ahead in them; absent: the scripts play them. */
    readonly reply?: ISearchReplyModel;
    /** Turns the pass may spend; absent: as many as its rollouts take. */
    readonly rolloutTurns?: number;
    /** Wall-clock deadline from the start of the pass; absent under offline deterministic work. */
    readonly deadlineMs?: number;
    /** Asked before every finalist: true drops the pass. */
    readonly anotherDecisionWaits?: () => boolean;
}

export interface ISearchFinalistScores {
    /** Why the pass was dropped; `means` is then incomplete. */
    readonly dropped?: "clock" | "turns" | "waiting" | "refused";
    readonly rolloutTurns: number;
    readonly means: readonly number[];
    readonly materials?: readonly number[];
}

/** The native library refused a bank of a pass (SearchDriver.nativeOnly). */
class NativeBankRefused extends Error {}

export interface ISearchBudgetedDecision {
    readonly actions: GameAction[];
    /** False when the search needed more than its rollout turns or met a deadline, so `actions` is a fallback. */
    readonly withinBudget: boolean;
    readonly rolloutTurns: number;
    /** With `keepScored`: what the search compared, if it compared any candidates. */
    readonly scored?: ISearchScoredCandidates;
}

/**
 * A rollout mutated the private battle copy and at least one authoritative restore step failed. Callers
 * must quarantine the live session; returning an incumbent or running another policy is unsafe because
 * the pre-search state is no longer proven.
 */
export class SearchRollbackError extends Error {
    public readonly cleanupErrors: readonly unknown[];
    public constructor(cleanupErrors: readonly unknown[]) {
        super("Search rollout cleanup failed; the battle state is not proven restored");
        this.name = "SearchRollbackError";
        this.cleanupErrors = [...cleanupErrors];
    }
}

/** Learned leaf weights (fit_value.mjs output) aligned to VALUE_FEATURE_NAMES. */
interface ILearnedValue {
    b: number;
    w: number[];
}

function parseLearnedValueWidth(raw: string | undefined, width: number): ILearnedValue | null {
    if (!raw) {
        return null;
    }
    try {
        const m = JSON.parse(raw);
        if (
            m &&
            typeof m.b === "number" &&
            Number.isFinite(m.b) &&
            Array.isArray(m.w) &&
            m.w.length === width &&
            m.w.every((x: unknown) => typeof x === "number" && Number.isFinite(x))
        ) {
            return { b: m.b, w: m.w as number[] };
        }
    } catch {
        /* malformed -> material fallback */
    }
    return null;
}

function parseLearnedValue(raw: string | undefined): ILearnedValue | null {
    return parseLearnedValueWidth(raw, VALUE_FEATURE_NAMES.length);
}

const envNum = (name: string, fallback: number, min: number): number => {
    const v = Number(searchEnv(name));
    return Number.isFinite(v) && v >= min ? v : fallback;
};

interface ISearchResearchHorizon {
    readonly horizon: number;
    readonly versions: ReadonlySet<string>;
    readonly minRangedTypes: number | null;
}

interface ISearchResearchShortlist {
    readonly shortlist: number;
    readonly versions: ReadonlySet<string>;
}

/** Strict, fail-closed parsing prevents a typo from silently turning a causal seat comparison into identity. */
function parseSearchResearchHorizon(
    mode: SearchMode,
    searchVersions: ReadonlySet<string>,
): ISearchResearchHorizon | null {
    const rawHorizon = searchEnv(SEARCH_RESEARCH_HORIZON_ENV);
    const rawVersions = searchEnv(SEARCH_RESEARCH_HORIZON_VERSIONS_ENV);
    const rawMinRangedTypes = searchEnv(SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES_ENV);
    if (rawHorizon === undefined && rawVersions === undefined && rawMinRangedTypes === undefined) return null;
    if (rawMinRangedTypes !== undefined && rawHorizon === undefined) {
        throw new Error(`${SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES_ENV} requires ${SEARCH_RESEARCH_HORIZON_ENV}`);
    }
    if (mode !== "search") {
        throw new Error(`${SEARCH_RESEARCH_HORIZON_ENV} requires V07_SEARCH=1`);
    }
    if (rawHorizon === undefined || rawHorizon.trim() === "") {
        throw new Error(`${SEARCH_RESEARCH_HORIZON_ENV} must be a positive integer`);
    }
    const horizon = Number(rawHorizon);
    if (!Number.isSafeInteger(horizon) || horizon <= 0) {
        throw new Error(`${SEARCH_RESEARCH_HORIZON_ENV} must be a positive integer`);
    }
    if (rawVersions === undefined || rawVersions.trim() === "") {
        throw new Error(
            `${SEARCH_RESEARCH_HORIZON_VERSIONS_ENV} must be a comma-separated list of unique searched versions`,
        );
    }
    const versions = rawVersions.split(",").map((version) => version.trim());
    if (
        versions.some((version) => !version) ||
        new Set(versions).size !== versions.length ||
        versions.some((version) => !searchVersions.has(version))
    ) {
        throw new Error(
            `${SEARCH_RESEARCH_HORIZON_VERSIONS_ENV} must be a comma-separated list of unique searched versions`,
        );
    }
    let minRangedTypes: number | null = null;
    if (rawMinRangedTypes !== undefined) {
        const parsedMinRangedTypes = Number(rawMinRangedTypes);
        if (!Number.isSafeInteger(parsedMinRangedTypes) || parsedMinRangedTypes <= 0) {
            throw new Error(`${SEARCH_RESEARCH_HORIZON_MIN_RANGED_TYPES_ENV} must be a positive integer`);
        }
        minRangedTypes = parsedMinRangedTypes;
    }
    return { horizon, versions: new Set(versions), minRangedTypes };
}

/** Require an explicit baseline and a valid searched-seat scope so an A/B typo cannot silently change both arms. */
function parseSearchResearchShortlist(
    mode: SearchMode,
    searchVersions: ReadonlySet<string>,
    baseShortlist: number | null,
): ISearchResearchShortlist | null {
    const rawShortlist = searchEnv(SEARCH_RESEARCH_SHORTLIST_ENV);
    const rawVersions = searchEnv(SEARCH_RESEARCH_SHORTLIST_VERSIONS_ENV);
    if (rawShortlist === undefined && rawVersions === undefined) return null;
    if (mode !== "search") {
        throw new Error(`${SEARCH_RESEARCH_SHORTLIST_ENV} requires V07_SEARCH=1`);
    }
    if (baseShortlist === null) {
        throw new Error(`${SEARCH_RESEARCH_SHORTLIST_ENV} requires SEARCH_SHORTLIST`);
    }
    if (rawShortlist === undefined || rawShortlist.trim() === "") {
        throw new Error(`${SEARCH_RESEARCH_SHORTLIST_ENV} must be an integer >= 2`);
    }
    const shortlist = Number(rawShortlist);
    if (!Number.isSafeInteger(shortlist) || shortlist < 2) {
        throw new Error(`${SEARCH_RESEARCH_SHORTLIST_ENV} must be an integer >= 2`);
    }
    if (rawVersions === undefined || rawVersions.trim() === "") {
        throw new Error(
            `${SEARCH_RESEARCH_SHORTLIST_VERSIONS_ENV} must be a comma-separated list of unique searched versions`,
        );
    }
    const versions = rawVersions.split(",").map((version) => version.trim());
    if (
        versions.some((version) => !version) ||
        new Set(versions).size !== versions.length ||
        versions.some((version) => !searchVersions.has(version))
    ) {
        throw new Error(
            `${SEARCH_RESEARCH_SHORTLIST_VERSIONS_ENV} must be a comma-separated list of unique searched versions`,
        );
    }
    return { shortlist, versions: new Set(versions) };
}

const INCUMBENT_KINDS = new Set(["idle", "defend", "wait", "move", "melee", "shot", "area_throw", "spell", "mine"]);
const CHALLENGER_KINDS = new Set<CandidateKind>([
    "wait",
    "defend",
    "move",
    "melee",
    "shot",
    "area_throw",
    "spell",
    "mine",
]);
const V08_MOUNTAIN_CHALLENGER_VERSIONS = new Set(["v0.8", "v0.8s"]);
const V08_FORCE_PRODUCTIVE_INCUMBENT_KINDS = new Set<IncumbentKind>(["idle", "defend", "mine"]);
const V08_AGGRESSIVE_VERSIONS = new Set(["v0.8", "v0.8s"]);
const A19_SHOOTER_PIN_MIN_ROLLOUTS = 8;
// Production v0.8 bakes the v0.8s native policy used by a13, so both names must
// receive the same search-side target-pressure and urgent-finish semantics.
const V08_TARGET_PRESSURE_VERSIONS = new Set(["v0.8", "v0.8s"]);
const PARETO_ANY_BOARD_SELECTOR_VERSION = "v0.8";
const PRODUCTIVE_ACTION_KINDS = new Set<CandidateKind>(["move", "melee", "shot", "area_throw", "spell"]);
const PRODUCTIVE_ACTION_TYPES = new Set<GameAction["type"]>([
    "move_unit",
    "melee_attack",
    "range_attack",
    "area_throw_attack",
    "cast_spell",
]);
const PASSIVE_ACTION_TYPES = new Set<GameAction["type"]>(["wait_turn", "defend_turn", "obstacle_attack"]);
export type SearchPassiveActionKind = "wait" | "luck_shield" | "mountain";
export type SearchPassiveProbeResolution =
    "scored" | "deadline_fallback" | "circuit_fallback" | "single_force_tier" | "single_candidate";

const searchPassiveActionKind = (actions: readonly Readonly<GameAction>[]): SearchPassiveActionKind | undefined => {
    if (actions.some((action) => action.type === "wait_turn")) return "wait";
    if (actions.some((action) => action.type === "defend_turn")) return "luck_shield";
    if (actions.some((action) => action.type === "obstacle_attack")) return "mountain";
    return undefined;
};

/**
 * Classify whether a candidate completes real activity without also consuming the turn on a passive action.
 * Candidate zero needs action-based classification because its enumerator kind is always `incumbent`.
 */
function isProductiveCandidate(candidate: Pick<IEnumeratedCandidate, "kind" | "actions">): boolean {
    return candidate.kind === "incumbent"
        ? candidate.actions.some((action) => PRODUCTIVE_ACTION_TYPES.has(action.type)) &&
              !candidate.actions.some((action) => PASSIVE_ACTION_TYPES.has(action.type))
        : PRODUCTIVE_ACTION_KINDS.has(candidate.kind);
}

function isDirectCombatCandidate(candidate: Pick<IEnumeratedCandidate, "actions">): boolean {
    return isV08DirectCombatDecision(candidate.actions);
}

function isPositiveDirectCombatCandidate(candidate: Pick<IEnumeratedCandidate, "actions" | "features">): boolean {
    return (
        isDirectCombatCandidate(candidate) &&
        Number.isFinite(candidate.features?.expectedDamage) &&
        (candidate.features?.expectedDamage ?? 0) > 0
    );
}

/** A generated obstacle hit whose target is a deployment barrel, not a map mountain. */
function isArtifactBarrelMine(
    barrels: readonly { cell: { x: number; y: number } }[],
    candidate: Pick<IEnumeratedCandidate, "kind" | "targetCell">,
): boolean {
    const cell = candidate.targetCell;
    return (
        candidate.kind === "mine" &&
        !!cell &&
        barrels.some((barrel) => barrel.cell.x === cell.x && barrel.cell.y === cell.y)
    );
}

function isBetween(value: number, start: number, end: number): boolean {
    return (value - start) * (value - end) < 0;
}

/** True when the barrel sits on the orthogonal line between a shooter cell and an enemy cell. */
function barrelBlocksShotLine(
    barrel: { x: number; y: number },
    origins: readonly { x: number; y: number }[],
    targets: readonly { x: number; y: number }[],
): boolean {
    for (const origin of origins) {
        for (const target of targets) {
            if (barrel.y === origin.y && barrel.y === target.y && isBetween(barrel.x, origin.x, target.x)) {
                return true;
            }
            if (barrel.x === origin.x && barrel.x === target.x && isBetween(barrel.y, origin.y, target.y)) {
                return true;
            }
        }
    }
    return false;
}

function isPositiveV08DamageSpellCandidate(unit: Unit, candidate: IEnumeratedCandidate): boolean {
    if (
        !candidate.actions.some((action) => action.type === "cast_spell") ||
        !Number.isFinite(candidate.features?.expectedDamage) ||
        (candidate.features?.expectedDamage ?? 0) <= 0
    ) {
        return false;
    }
    return selectV08DamageSpellCandidate(unit, [candidate]) === candidate;
}

function isPositiveV08UrgentDamageCandidate(unit: Unit, candidate: IEnumeratedCandidate): boolean {
    return isPositiveDirectCombatCandidate(candidate) || isPositiveV08DamageSpellCandidate(unit, candidate);
}

/**
 * The final sprint keeps physical target-pressure scheduling authoritative. If no schedulable physical
 * delivery exists, retain any positive physical hit whose exact target metadata is incomplete, then spend the
 * strongest immediately damaging spell. This is an urgent eligibility order, not a general spell-vs-attack
 * value policy: the native v0.8 router has already made that broader finite-charge decision.
 */
function selectV08UrgentDamageCandidate(
    unit: Unit,
    unitsHolder: ILookaheadDeps["unitsHolder"],
    candidates: readonly IEnumeratedCandidate[],
    currentLap: number,
    fightProperties?: ILookaheadDeps["fightProperties"],
): IEnumeratedCandidate | undefined {
    const physical = candidates.filter(isPositiveDirectCombatCandidate);
    const pressured = selectV08STargetPressureCandidate(unit, unitsHolder, physical, currentLap, fightProperties);
    if (pressured) return pressured;

    let fallbackPhysical: IEnumeratedCandidate | undefined;
    for (const candidate of physical) {
        const candidateMoves = candidate.actions.some((action) => action.type === "move_unit");
        const fallbackMoves = fallbackPhysical?.actions.some((action) => action.type === "move_unit") ?? false;
        if (
            !fallbackPhysical ||
            candidate.features.expectedKill > fallbackPhysical.features.expectedKill ||
            (candidate.features.expectedKill === fallbackPhysical.features.expectedKill &&
                (candidate.features.expectedDamage > fallbackPhysical.features.expectedDamage ||
                    (candidate.features.expectedDamage === fallbackPhysical.features.expectedDamage &&
                        fallbackMoves &&
                        !candidateMoves)))
        ) {
            fallbackPhysical = candidate;
        }
    }
    if (fallbackPhysical) return fallbackPhysical;

    return selectV08DamageSpellCandidate(unit, candidates);
}

/** Productive work that a forced active tier may choose without turning self-damage or a miss into progress. */
function isForceTierProductiveCandidate(
    candidate: Pick<IEnumeratedCandidate, "kind" | "actions" | "features">,
): boolean {
    return (
        isProductiveCandidate(candidate) &&
        (!isDirectCombatCandidate(candidate) || isPositiveDirectCombatCandidate(candidate))
    );
}

function isPureMoveCandidate(candidate: Pick<IEnumeratedCandidate, "actions">): boolean {
    return candidate.actions.length > 0 && candidate.actions.every((action) => action.type === "move_unit");
}

const footprintDistance = (
    left: readonly Readonly<{ x: number; y: number }>[],
    right: readonly Readonly<{ x: number; y: number }>[],
): number => {
    let distance = Infinity;
    for (const a of left) {
        for (const b of right) {
            distance = Math.min(distance, Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)));
        }
    }
    return distance;
};

/**
 * H18 opening-tempo guard. A high-tier fast flyer that is still screened by its army should not turn a native
 * initiative wait into a move-only solo dive. Black Dragon also keeps the wait instead of an unsupported opening
 * move-and-strike: paired loss census showed that its apparent immediate damage repeatedly invites the packed
 * enemy army to surround the isolated stack. Other flyers' attacks, stationary attacks, and later turns retain
 * their historical behavior.
 */
export function isEarlyIsolatingFastFlyerWaitMove(
    unit: Unit,
    unitsHolder: ILookaheadDeps["unitsHolder"],
    currentLap: number,
    candidate: Pick<IEnumeratedCandidate, "actions">,
): boolean {
    const pureMove = isPureMoveCandidate(candidate);
    const blackDragonOpeningMove = unit.getName() === "Black Dragon" && pureMove;
    const blackDragonMoveAttack =
        unit.getName() === "Black Dragon" &&
        candidate.actions.some((action) => action.type === "move_unit") &&
        candidate.actions.some((action) => action.type === "melee_attack");
    if (
        currentLap !== 1 ||
        !unit.canFly() ||
        unit.getLevel() < PBTypes.UnitLevelVals.FOURTH ||
        unit.getSteps() < 7 ||
        (!pureMove && !blackDragonMoveAttack)
    ) {
        return false;
    }
    const move = candidate.actions.find((action) => action.type === "move_unit");
    if (move?.type !== "move_unit" || !move.targetCells?.length) return false;

    const allyCells = unitsHolder
        .getAllAllies(unit.getTeam())
        .filter((ally) => ally.getId() !== unit.getId() && !ally.isDead())
        .map((ally) => ally.getCells());
    if (!allyCells.length) return false;

    const currentDistance = Math.min(...allyCells.map((cells) => footprintDistance(unit.getCells(), cells)));
    const destinationDistance = Math.min(...allyCells.map((cells) => footprintDistance(move.targetCells!, cells)));
    // An already-isolated Black Dragon closing back toward its army is recovery, not a new solo dive.
    if (unit.getName() === "Black Dragon" && destinationDistance < currentDistance) return false;
    return (
        destinationDistance >= 4 &&
        (blackDragonOpeningMove ||
            blackDragonMoveAttack ||
            (currentDistance <= 2 && destinationDistance - currentDistance >= 2))
    );
}

/** Opening healer safety: defer an unsupported flying resurrection carry while hourglass remains legal. */
export function isEarlyUnsupportedHealerDive(
    unit: Unit,
    unitsHolder: ILookaheadDeps["unitsHolder"],
    currentLap: number,
    candidate: Pick<IEnumeratedCandidate, "actions">,
): boolean {
    if (
        currentLap !== 1 ||
        !unit.canFly() ||
        unit.getLevel() !== PBTypes.UnitLevelVals.FOURTH ||
        !unit.getAbility("Resurrection")
    )
        return false;
    if (!candidate.actions.some((action) => action.type === "melee_attack")) return false;
    const move = candidate.actions.find((action) => action.type === "move_unit");
    if (move?.type !== "move_unit" || !move.targetCells?.length) return false;
    const allies = unitsHolder
        .getAllAllies(unit.getTeam())
        .filter((ally) => ally.getId() !== unit.getId() && !ally.isDead())
        .map((ally) => ally.getCells());
    if (!allies.length) return false;
    const current = Math.min(...allies.map((cells) => footprintDistance(unit.getCells(), cells)));
    const destination = Math.min(...allies.map((cells) => footprintDistance(move.targetCells!, cells)));
    return current <= 3 && destination >= 4 && destination - current >= 2;
}

/** A narrow late-game state where preserving Abomination HP deserves an exact rollout comparison. */
/**
 * Deterministic terminal policy gate: no ally or enemy besides the two original Abominations may remain.
 * Keeping this stricter than the research candidate opportunity prevents a rollout-only multi-stack defend.
 */
export function isV08SoleAbominationArmageddonDefendOpportunity(
    unit: Unit,
    unitsHolder: ILookaheadDeps["unitsHolder"],
    currentLap: number,
): boolean {
    if (unit.getName() !== "Abomination" || unit.isDead()) return false;
    const livingAllies = unitsHolder.getAllAllies(unit.getTeam()).filter((ally) => !ally.isDead());
    if (livingAllies.length !== 1 || livingAllies[0].getId() !== unit.getId()) return false;
    const livingEnemies = unitsHolder.getAllEnemyUnits(unit.getTeam()).filter((enemy) => !enemy.isDead());
    if (livingEnemies.length !== 1 || livingEnemies[0].getName() !== "Abomination") return false;
    return v08ArmageddonPreservationOpportunity(unit, livingEnemies[0], currentLap) !== undefined;
}

/**
 * Immediate geometric progress for a pure move. The terminal mountain fallback uses footprint distance rather
 * than route length: a lateral route around BLOCK_CENTER that finishes no closer to any living enemy is exactly
 * the non-progress class that can alternate forever, while a genuinely closing move remains authoritative.
 */
function isEnemyClosingPureMove(
    unit: Unit,
    unitsHolder: ILookaheadDeps["unitsHolder"],
    candidate: Pick<IEnumeratedCandidate, "actions">,
): boolean {
    if (!isPureMoveCandidate(candidate)) return false;
    const move = candidate.actions.at(-1);
    if (move?.type !== "move_unit" || !move.targetCells?.length) return false;
    const enemyCells = unitsHolder
        .getAllEnemyUnits(unit.getTeam())
        .filter((enemy) => !enemy.isDead())
        .flatMap((enemy) => enemy.getCells());
    if (!enemyCells.length) return false;
    return footprintDistance(move.targetCells, enemyCells) < footprintDistance(unit.getCells(), enemyCells);
}

/** Exact generated in-place mountain action; move-to-mountain candidates are deliberately excluded. */
function isStationaryMountainCandidate(unit: Unit, candidate: Pick<IEnumeratedCandidate, "kind" | "actions">): boolean {
    if (candidate.kind !== "mine" || candidate.actions.length !== 1) return false;
    const obstacle = candidate.actions[0];
    const base = unit.getBaseCell();
    return (
        obstacle?.type === "obstacle_attack" &&
        obstacle.attackerId === unit.getId() &&
        obstacle.attackFrom?.x === base.x &&
        obstacle.attackFrom.y === base.y &&
        !obstacle.path?.length
    );
}

function isDominantFinishCombatReplacement(
    prioritizeDominantFinish: boolean,
    selected: Pick<IEnumeratedCandidate, "actions"> | undefined,
    incumbent: readonly GameAction[],
): boolean {
    return (
        prioritizeDominantFinish &&
        selected !== undefined &&
        isDirectCombatCandidate(selected) &&
        !isV08DirectCombatDecision(incumbent)
    );
}

function parseKindFilter<T extends string>(
    name: string,
    raw: string | undefined,
    allowed: ReadonlySet<string>,
): ReadonlySet<T> | null {
    if (raw === undefined || raw === "") return null;
    const values = raw.split(",").map((value) => value.trim());
    if (
        !values.length ||
        values.some((value) => !value || !allowed.has(value)) ||
        new Set(values).size !== values.length
    ) {
        throw new Error(`${name} must be a comma-separated list of unique supported kinds`);
    }
    return new Set(values as T[]);
}

/** Classify an arbitrary decided action list into the candidate-kind vocabulary (for audit buckets). */
export function classifyActions(actions: readonly GameAction[]): IncumbentKind {
    for (const action of actions) {
        switch (action.type) {
            case "melee_attack":
                return "melee";
            case "range_attack":
                return "shot";
            case "area_throw_attack":
                return "area_throw";
            case "cast_spell":
                return "spell";
            case "wait_turn":
                return "wait";
            case "defend_turn":
                return "defend";
            case "obstacle_attack":
                return "mine";
            default:
                break;
        }
    }
    if (actions.some((action) => action.type === "move_unit")) {
        return "move";
    }
    return "idle";
}

interface ISearchCounters {
    /** Turns the driver ran on (enabled + version matched + unit alive). */
    decisions: number;
    /** Decisions actually searched (>= 2 candidates after class filtering). */
    searched: number;
    /** Decisions where the gate fired and the incumbent was replaced. */
    overrides: number;
    /** Observe-only decisions where the normal gate would have replaced the incumbent. */
    shadowRecommendations: number;
    /** Searched decisions whose incumbent was rejected by the engine in simulation. */
    illegalIncumbent: number;
    /** Decisions skipped because only the incumbent existed after filtering. */
    singleCandidate: number;
    candidatesTotal: number;
    /** Candidates that reached the configured full rollout horizon after optional shortlisting. */
    scoredCandidatesTotal: number;
    /** Searches abandoned before every shortlisted candidate received a comparable full score. */
    deadlineFallbacks: number;
    /** Decisions searched at the reduced adaptive budget (1 rollout, shortlist 2) after a breaker trip. */
    degradedDecisions: number;
    /** H18 opening decisions where at least one move-only fast-flyer solo dive was removed from the catalog. */
    isolatingFastFlyerMoveRejects: number;
    /** Live turns where the strict sole-Abomination terminal policy deterministically defended. */
    soleAbominationArmageddonDefends: number;
    /** Finite operation-bounded wait arbitrations entered after the per-match timing circuit has opened. */
    circuitWaitArbitrations: number;
    /** v0.8 turns that entered the fixed late two-to-one-HP finish window. */
    dominantFinishTurns: number;
    /** Normal searched turns where the finish tier replaced a non-combat incumbent with direct combat. */
    dominantFinishCombatOverrides: number;
    /** Deadline/circuit fallbacks where the finish tier selected direct combat over a non-combat incumbent. */
    dominantFinishCombatFallbacks: number;
    /** Explicit v0.8 stronger-ranged initiative waits observed by the search wrapper. */
    strongerRangedPostureWaits: number;
    /** Leaf evaluations that reached the eligible late ranged finish calculation. */
    finishPressureLeaves: number;
    /** Enabled leaf evaluations whose bounded finish-pressure feature was positive. */
    finishPressureNonzeroLeaves: number;
    /** Sum of the finish-pressure logit adjustment over enabled leaf evaluations. */
    finishPressureLogitSum: number;
    /** Eligible pure-ranged leaves evaluated by the terminal-budget overlay. */
    pureRangedTerminalLeaves: number;
    /** Eligible leaves whose perspective-relative terminal advantage was non-zero. */
    pureRangedTerminalNonzeroLeaves: number;
    /** Signed sum of the pure-ranged terminal logit adjustment. */
    pureRangedTerminalLogitSum: number;
    /** Endless Quiver decisions redirected by the pure-ranged deadline finisher. */
    pureRangedDeadlineFinisherDecisions: number;
    /** Deadline-finisher decisions that replaced the inherited action list. */
    pureRangedDeadlineFinisherOverrides: number;
    /** Earliest lap where the deadline finisher found an engine-valid delivery (zero means never). */
    pureRangedDeadlineFinisherStartLap: number;
    /** Sum of expected primary No Melee damage across deadline-finisher deliveries. */
    pureRangedDeadlineFinisherPrimaryDamage: number;
    /** Turns where the aggregate-Pareto filter proposed at least one No Melee redirect. */
    pureRangedParetoNoMeleeFocusProposals: number;
    /** Proposed turns whose authoritative engine probe accepted a redirect. */
    pureRangedParetoNoMeleeFocusValidOverrides: number;
    /** Proposed turns where every authoritative engine probe rejected. */
    pureRangedParetoNoMeleeFocusRejectedProbes: number;
    /** Sum of expected primary No Melee damage across accepted redirects. */
    pureRangedParetoNoMeleeFocusExpectedDamage: number;
    /** Selected turns whose best proposal also clears the strict 1.00 floor. */
    pureRangedParetoNoMeleeFocusStrictProposals: number;
    /** Selected turns that exist only because the configured floor is below one. */
    pureRangedParetoNoMeleeFocusRelaxedOnlyProposals: number;
    /** Engine-valid overrides that exist only because the configured floor is below one. */
    pureRangedParetoNoMeleeFocusRelaxedOnlyValidOverrides: number;
    /** Sum of enemy-only aggregate damage deltas across accepted redirects. */
    pureRangedParetoNoMeleeFocusEnemyDamageDelta: number;
    /** Sum of net aggregate damage deltas across accepted redirects. */
    pureRangedParetoNoMeleeFocusNetDamageDelta: number;
    /** Lowest retained aggregate-damage ratio across accepted redirects. */
    pureRangedParetoNoMeleeFocusMinimumDamageRatio: number;
    pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio: number;
    pureRangedParetoNoMeleeFocusMinimumNetDamageRatio: number;
    /** Defensive invariant tripwire; must remain zero. */
    pureRangedParetoNoMeleeFocusBelowFloorViolations: number;
    pureRangedParetoNoMeleeFocusProposalsByActorAbility: Record<string, number>;
    pureRangedParetoNoMeleeFocusOverridesByActorAbility: Record<string, number>;
    pureRangedParetoNoMeleeFocusProposalsByActorName: Record<string, number>;
    pureRangedParetoNoMeleeFocusOverridesByActorName: Record<string, number>;
    /** In-scope production-selector decisions offered to the mixed-supported funnel. */
    mixedSupportedParetoNoMeleeFocusFunnelOpportunities: number;
    /** Production-selector decisions that cumulatively reached each mixed-supported funnel stage. */
    mixedSupportedParetoNoMeleeFocusFunnelCumulative: Record<MixedSupportedParetoNoMeleeFocusFunnelStage, number>;
    /** JIT turns whose inherited stationary shot proposes a lock on an armed original No Melee barrier. */
    pureRangedJitNoMeleeFocusIncumbentLockProposals: number;
    /** Proposed incumbent locks accepted by the authoritative engine probe. */
    pureRangedJitNoMeleeFocusIncumbentLocks: number;
    pureRangedJitNoMeleeFocusRejectedLockProbes: number;
    /** JIT turns where the hard filters proposed at least one different No Melee aim. */
    pureRangedJitNoMeleeFocusProposals: number;
    /** Proposed JIT redirects accepted by the authoritative engine probe. */
    pureRangedJitNoMeleeFocusValidOverrides: number;
    /** Proposed JIT turns where every authoritative engine probe rejected. */
    pureRangedJitNoMeleeFocusRejectedProbes: number;
    pureRangedJitNoMeleeFocusImmediateKillProposals: number;
    pureRangedJitNoMeleeFocusImmediateKillValidOverrides: number;
    pureRangedJitNoMeleeFocusNegativeSlackProposals: number;
    pureRangedJitNoMeleeFocusNegativeSlackValidOverrides: number;
    pureRangedJitNoMeleeFocusExactSlackProposals: number;
    pureRangedJitNoMeleeFocusExactSlackValidOverrides: number;
    pureRangedJitNoMeleeFocusOneBufferProposals: number;
    pureRangedJitNoMeleeFocusOneBufferValidOverrides: number;
    /** Every accepted causal selection: incumbent locks plus redirects. */
    pureRangedJitNoMeleeFocusSelections: number;
    pureRangedJitNoMeleeFocusFiniteAmmoSelections: number;
    pureRangedJitNoMeleeFocusEndlessQuiverSelections: number;
    pureRangedJitNoMeleeFocusNegativeSlackSelections: number;
    pureRangedJitNoMeleeFocusExactSlackSelections: number;
    pureRangedJitNoMeleeFocusOneBufferSelections: number;
    pureRangedJitNoMeleeFocusExpectedDamage: number;
    pureRangedJitNoMeleeFocusEnemyDamageDelta: number;
    pureRangedJitNoMeleeFocusNetDamageDelta: number;
    pureRangedJitNoMeleeFocusMinimumDeadlineSlack: number;
    pureRangedJitNoMeleeFocusMaximumDeadlineSlack: number;
    pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations: number;
    pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations: number;
    pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound: number;
    pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound: number;
    pureRangedJitNoMeleeFocusMinimumDamageRatio: number;
    pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio: number;
    pureRangedJitNoMeleeFocusMinimumNetDamageRatio: number;
    /** Defensive tripwires; all four must remain zero. */
    pureRangedJitNoMeleeFocusBelowFloorViolations: number;
    pureRangedJitNoMeleeFocusExpectedKillRegressionViolations: number;
    pureRangedJitNoMeleeFocusFriendlyFireRegressionViolations: number;
    pureRangedJitNoMeleeFocusNonSingleActivationViolations: number;
    pureRangedJitNoMeleeFocusLocksByActorName: Record<string, number>;
    pureRangedJitNoMeleeFocusLocksByTargetName: Record<string, number>;
    pureRangedJitNoMeleeFocusLocksByLap: Record<string, number>;
    pureRangedJitNoMeleeFocusLocksBySlack: Record<string, number>;
    pureRangedJitNoMeleeFocusProposalsByActorName: Record<string, number>;
    pureRangedJitNoMeleeFocusOverridesByActorName: Record<string, number>;
    pureRangedJitNoMeleeFocusProposalsByTargetName: Record<string, number>;
    pureRangedJitNoMeleeFocusOverridesByTargetName: Record<string, number>;
    pureRangedJitNoMeleeFocusProposalsByLap: Record<string, number>;
    pureRangedJitNoMeleeFocusOverridesByLap: Record<string, number>;
    rolloutTurnsTotal: number;
    /** Hard-passive decisions whose bounded, role-filtered catalog required an exact private expansion. */
    passiveCatalogExpansions: number;
    /** Exact private expansions that found an engine-valid productive candidate. */
    passiveCatalogExpansionRecoveries: number;
    /** Hard-passive decisions resolved immediately because exactly one engine-valid force-tier action existed. */
    singleForceTierFastPaths: number;
    msTotal: number;
    circuitSkipped: number;
    searchedByIncumbentKind: Record<string, number>;
    overridesByIncumbentKind: Record<string, number>;
    overridesToKind: Record<string, number>;
    // --- Q2 ablation ---
    q2Points: number;
    q2Flips: number;
    q2ReplyWaitBest: number;
    q2LapWaitBest: number;
    q2IncumbentWait: number;
    q2ReplyAgreesIncumbent: number;
    q2LapAgreesIncumbent: number;
    // --- Q2 gate-1 oracle ---
    /** Wait-eligible decision points seen (degenerate incumbent-wait points included). */
    q2oPoints: number;
    /** Points where both {incumbent, wait} were actually rollout-scored. */
    q2oScored: number;
    /** Points whose incumbent already waits (degenerate — kept, never scored). */
    q2oIncumbentWait: number;
    /** Scored points the oracle overrode to wait. */
    q2oWaits: number;
    /** Engine rejected a wait the driver-side canWaitOnHourglass mirror allowed (desync tripwire; expect 0). */
    q2oWaitRejected: number;
    /** Sum/count of (wait - incumbent) mean-leaf deltas over points where both were legal. */
    q2oDeltaSum: number;
    q2oDeltaCount: number;
}

const emptyMixedSupportedParetoNoMeleeFocusFunnel = (): Record<MixedSupportedParetoNoMeleeFocusFunnelStage, number> => {
    const counts = {} as Record<MixedSupportedParetoNoMeleeFocusFunnelStage, number>;
    for (const stage of MIXED_SUPPORTED_PARETO_NO_MELEE_FOCUS_FUNNEL_STAGES) {
        counts[stage] = 0;
    }
    return counts;
};

const emptyCounters = (): ISearchCounters => ({
    decisions: 0,
    searched: 0,
    overrides: 0,
    shadowRecommendations: 0,
    illegalIncumbent: 0,
    singleCandidate: 0,
    candidatesTotal: 0,
    scoredCandidatesTotal: 0,
    deadlineFallbacks: 0,
    degradedDecisions: 0,
    isolatingFastFlyerMoveRejects: 0,
    soleAbominationArmageddonDefends: 0,
    circuitWaitArbitrations: 0,
    dominantFinishTurns: 0,
    dominantFinishCombatOverrides: 0,
    dominantFinishCombatFallbacks: 0,
    strongerRangedPostureWaits: 0,
    finishPressureLeaves: 0,
    finishPressureNonzeroLeaves: 0,
    finishPressureLogitSum: 0,
    pureRangedTerminalLeaves: 0,
    pureRangedTerminalNonzeroLeaves: 0,
    pureRangedTerminalLogitSum: 0,
    pureRangedDeadlineFinisherDecisions: 0,
    pureRangedDeadlineFinisherOverrides: 0,
    pureRangedDeadlineFinisherStartLap: 0,
    pureRangedDeadlineFinisherPrimaryDamage: 0,
    pureRangedParetoNoMeleeFocusProposals: 0,
    pureRangedParetoNoMeleeFocusValidOverrides: 0,
    pureRangedParetoNoMeleeFocusRejectedProbes: 0,
    pureRangedParetoNoMeleeFocusExpectedDamage: 0,
    pureRangedParetoNoMeleeFocusStrictProposals: 0,
    pureRangedParetoNoMeleeFocusRelaxedOnlyProposals: 0,
    pureRangedParetoNoMeleeFocusRelaxedOnlyValidOverrides: 0,
    pureRangedParetoNoMeleeFocusEnemyDamageDelta: 0,
    pureRangedParetoNoMeleeFocusNetDamageDelta: 0,
    pureRangedParetoNoMeleeFocusMinimumDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedParetoNoMeleeFocusMinimumNetDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedParetoNoMeleeFocusBelowFloorViolations: 0,
    pureRangedParetoNoMeleeFocusProposalsByActorAbility: {},
    pureRangedParetoNoMeleeFocusOverridesByActorAbility: {},
    pureRangedParetoNoMeleeFocusProposalsByActorName: {},
    pureRangedParetoNoMeleeFocusOverridesByActorName: {},
    mixedSupportedParetoNoMeleeFocusFunnelOpportunities: 0,
    mixedSupportedParetoNoMeleeFocusFunnelCumulative: emptyMixedSupportedParetoNoMeleeFocusFunnel(),
    pureRangedJitNoMeleeFocusIncumbentLockProposals: 0,
    pureRangedJitNoMeleeFocusIncumbentLocks: 0,
    pureRangedJitNoMeleeFocusRejectedLockProbes: 0,
    pureRangedJitNoMeleeFocusProposals: 0,
    pureRangedJitNoMeleeFocusValidOverrides: 0,
    pureRangedJitNoMeleeFocusRejectedProbes: 0,
    pureRangedJitNoMeleeFocusImmediateKillProposals: 0,
    pureRangedJitNoMeleeFocusImmediateKillValidOverrides: 0,
    pureRangedJitNoMeleeFocusNegativeSlackProposals: 0,
    pureRangedJitNoMeleeFocusNegativeSlackValidOverrides: 0,
    pureRangedJitNoMeleeFocusExactSlackProposals: 0,
    pureRangedJitNoMeleeFocusExactSlackValidOverrides: 0,
    pureRangedJitNoMeleeFocusOneBufferProposals: 0,
    pureRangedJitNoMeleeFocusOneBufferValidOverrides: 0,
    pureRangedJitNoMeleeFocusSelections: 0,
    pureRangedJitNoMeleeFocusFiniteAmmoSelections: 0,
    pureRangedJitNoMeleeFocusEndlessQuiverSelections: 0,
    pureRangedJitNoMeleeFocusNegativeSlackSelections: 0,
    pureRangedJitNoMeleeFocusExactSlackSelections: 0,
    pureRangedJitNoMeleeFocusOneBufferSelections: 0,
    pureRangedJitNoMeleeFocusExpectedDamage: 0,
    pureRangedJitNoMeleeFocusEnemyDamageDelta: 0,
    pureRangedJitNoMeleeFocusNetDamageDelta: 0,
    pureRangedJitNoMeleeFocusMinimumDeadlineSlack: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusMaximumDeadlineSlack: Number.NEGATIVE_INFINITY,
    pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations: Number.NEGATIVE_INFINITY,
    pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound: Number.NEGATIVE_INFINITY,
    pureRangedJitNoMeleeFocusMinimumDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusMinimumNetDamageRatio: Number.POSITIVE_INFINITY,
    pureRangedJitNoMeleeFocusBelowFloorViolations: 0,
    pureRangedJitNoMeleeFocusExpectedKillRegressionViolations: 0,
    pureRangedJitNoMeleeFocusFriendlyFireRegressionViolations: 0,
    pureRangedJitNoMeleeFocusNonSingleActivationViolations: 0,
    pureRangedJitNoMeleeFocusLocksByActorName: {},
    pureRangedJitNoMeleeFocusLocksByTargetName: {},
    pureRangedJitNoMeleeFocusLocksByLap: {},
    pureRangedJitNoMeleeFocusLocksBySlack: {},
    pureRangedJitNoMeleeFocusProposalsByActorName: {},
    pureRangedJitNoMeleeFocusOverridesByActorName: {},
    pureRangedJitNoMeleeFocusProposalsByTargetName: {},
    pureRangedJitNoMeleeFocusOverridesByTargetName: {},
    pureRangedJitNoMeleeFocusProposalsByLap: {},
    pureRangedJitNoMeleeFocusOverridesByLap: {},
    rolloutTurnsTotal: 0,
    passiveCatalogExpansions: 0,
    passiveCatalogExpansionRecoveries: 0,
    singleForceTierFastPaths: 0,
    msTotal: 0,
    circuitSkipped: 0,
    searchedByIncumbentKind: {},
    overridesByIncumbentKind: {},
    overridesToKind: {},
    q2Points: 0,
    q2Flips: 0,
    q2ReplyWaitBest: 0,
    q2LapWaitBest: 0,
    q2IncumbentWait: 0,
    q2ReplyAgreesIncumbent: 0,
    q2LapAgreesIncumbent: 0,
    q2oPoints: 0,
    q2oScored: 0,
    q2oIncumbentWait: 0,
    q2oWaits: 0,
    q2oWaitRejected: 0,
    q2oDeltaSum: 0,
    q2oDeltaCount: 0,
});

const bump = (rec: Record<string, number>, key: string): void => {
    rec[key] = (rec[key] ?? 0) + 1;
};

/**
 * True when every unplayed leaf in [0, 1] still leaves this candidate strictly more than `margin` below
 * `bestFinishedMean`. The caller must record `sum / rolloutCount` (unplayed leaves count as 0). A partial
 * average can reorder a near tie, a gate, or scored arbitration. Do not call this once any leaf was above 1.
 */
export function remainingRolloutsCannotWin(
    sum: number,
    completedRollouts: number,
    rolloutCount: number,
    bestFinishedMean: number,
    margin: number,
): boolean {
    if (
        !Number.isFinite(sum) ||
        !Number.isFinite(bestFinishedMean) ||
        !Number.isFinite(margin) ||
        margin < 0 ||
        completedRollouts < 1 ||
        rolloutCount < 2 ||
        completedRollouts >= rolloutCount
    ) {
        return false;
    }
    const remaining = rolloutCount - completedRollouts;
    const maxMean = (sum + remaining) / rolloutCount;
    return maxMean + margin < bestFinishedMean;
}

export interface ISearchMatchInfo {
    seed?: number;
    greenVersion?: string;
    redVersion?: string;
    /**
     * Optional physical-team scope for this driver. Omission preserves the historical version-only routing;
     * an explicit scope lets a research entrant share a version label with its control without searching the
     * control seat. The battle engine must pass the acting team to appliesTo/chooseDecision when this is set.
     */
    searchTeamScope?: readonly TeamType[];
    /**
     * Offline simulations have finite candidate, shortlist, rollout, and horizon caps. When true, those fixed
     * operation bounds decide behavior and wall-clock watchdogs remain diagnostic-only. Ranked/live callers omit
     * this flag and retain the production deadline and circuit-breaker fail-safe.
     */
    offlineDeterministicWork?: boolean;
}

/**
 * Additive training seam for v0.9 teacher collection. It is inert unless explicitly supplied by an
 * offline runner; SEARCH_IL_DATASET and its frozen IL-v3 serialization continue through their original path.
 */
export interface ISearchScoredDecision {
    /**
     * Read-only by contract. The callback runs only after every candidate simulation restored the live snapshot;
     * mutating the unit or any candidate from an observer is unsupported and invalidates the offline corpus.
     */
    unit: Unit;
    /** Public root-decision context reconstructed after rollback. Treat all referenced engine objects as read-only. */
    context: Readonly<IDecisionContext>;
    candidates: readonly IEnumeratedCandidate[];
    means: readonly number[];
    valueFeatures: readonly number[];
    /** Exact rollout count behind each finite mean. No standard error is claimed because samples are not retained. */
    rolloutsPerCandidate: number;
    teacherIndex: number;
    selectedIndex: number;
    wouldOverride: boolean;
    seedBase: number;
}

export type SearchScoredDecisionObserver = (decision: ISearchScoredDecision) => void;

/**
 * Detached, scalar-only evidence for one production passive incumbent.
 *
 * The observer runs after every simulation has rolled back, the live RNG/active unit have been restored, and
 * circuit-breaker time has been captured. Consequently observing (or even mutating) this record cannot affect
 * the chosen action or a later decision. A finite score is an authoritative real-engine completion: rejected
 * candidates are represented internally by -Infinity and never appear as an engine-valid alternative here.
 */
export interface ISearchPassiveProductiveProbe {
    readonly unitId: string;
    readonly lap: number;
    readonly incumbentKind: SearchPassiveActionKind;
    readonly selectedKind: string;
    readonly retainedPassive: boolean;
    /** Any productive action proven executable, including a lexicographic fallback outside the score shortlist. */
    readonly hasEngineValidProductiveAlternative: boolean;
    /** SEARCH_SHORTLIST members that completed through the engine and received a comparable score. */
    readonly engineValidShortlistedProductiveAlternatives: number;
    readonly productiveComparisonScope: "search_shortlist";
    readonly bestShortlistedProductiveKind: string | null;
    readonly incumbentScore: number | null;
    readonly bestShortlistedProductiveScore: number | null;
    readonly shortlistedProductiveScoreDelta: number | null;
    /**
     * Whether the best scored shortlist member clears the applicable value threshold: zero for aggressive
     * ordinary waits and productiveOverrideGate for stronger-ranged waits. Hard-passive lexicographic evidence is
     * represented separately by productiveTierRequired plus hasEngineValidProductiveAlternative.
     */
    readonly betterShortlistedProductiveAlternative: boolean;
    readonly scoreComparisonComplete: boolean;
    /**
     * True when either comparable scores exist or an authoritative hard-passive/single-candidate probe makes a
     * score unnecessary. A retained passive with false here is an unresolved qualification failure.
     */
    readonly evidenceComplete: boolean;
    readonly productiveTierRequired: boolean;
    /** General (non-lexicographic) rollout delta required to override the incumbent. */
    readonly productiveOverrideGate: number;
    readonly strongerRangedPostureWait: boolean;
    readonly backlineProtectorIntent: boolean;
    readonly backlineWardIntent: boolean;
    readonly circuitOpenAtDecision: boolean;
    readonly circuitWaitArbitration: boolean;
    /** Live behavior time only; diagnostic counterfactual work is excluded. */
    readonly decisionMs: number;
    readonly resolution: SearchPassiveProbeResolution;
}

export type SearchPassiveProductiveProbeObserver = (probe: ISearchPassiveProductiveProbe) => void;

interface ISearchPassiveAuditContext {
    readonly incumbentKind: SearchPassiveActionKind;
    readonly productiveTierRequired: boolean;
    readonly productiveOverrideGate: number;
    readonly strongerRangedPostureWait: boolean;
    readonly backlineProtectorIntent: boolean;
    readonly backlineWardIntent: boolean;
    readonly circuitOpenAtDecision: boolean;
    readonly circuitWaitArbitration: boolean;
    /** Freeze live decision timing before diagnostic-only work begins. */
    readonly beforeCounterfactual: () => void;
    readonly decisionElapsedMs: () => number;
    readonly capture: (probe: ISearchPassiveProductiveProbe) => void;
}

export class SearchDriver {
    public readonly enabled: boolean;
    private readonly mode: SearchMode;
    private readonly deps: ILookaheadDeps;
    private readonly match: ISearchMatchInfo;
    private readonly scoredDecisionObserver: SearchScoredDecisionObserver | undefined;
    private readonly passiveProductiveProbeObserver: SearchPassiveProductiveProbeObserver | undefined;
    private readonly versions: ReadonlySet<string>;
    private readonly teamScope: ReadonlySet<TeamType> | null;
    private readonly gate: number;
    private readonly rankedReplayTiebreakEpsilon: number;
    private readonly rankedReplayTiebreakVersions: ReadonlySet<string>;
    private readonly rapidChargeReservationVersions: ReadonlySet<string>;
    /** Explicit A19-H18-v2 policy gate; horizon alone must never opt another profile into this rule. */
    private readonly fastFlyerCohesion: boolean;
    private readonly soleAbominationArmageddonDefendPolicy: boolean;
    private readonly abominationMirrorRelease: boolean;
    private readonly strictAggressiveWaitTies: boolean;
    private readonly nonregressiveProductiveOverride: boolean;
    private readonly exactTerminalResults: boolean;
    private readonly a19ScoredArbitration: boolean;
    private readonly a19MaterialArbitration: A19MaterialArbitrationMode | undefined;
    /** a19-keep-attack-v1 (`src/ai/keep_attack.ts`): melee units keep attacking instead of only walking up. */
    private readonly a19KeepMeleeAttack: boolean;
    private readonly a19KeepContactAttack: boolean;
    private readonly a19PreferShooterPin: boolean;
    private readonly a19MaterialLowEvidenceWinningSamples: number;
    private readonly a19ArtifactBarrelAttackCoverage: boolean;
    private readonly a19MeleeBarrelDeliberation: boolean;
    private readonly a19NeutralBarrelDeliberation: boolean;
    private readonly a19BarrelEngagementAdvance: boolean;
    private readonly a19NightmareWallMovement: boolean;
    private readonly a19GravechainCoverage: boolean;
    private readonly a19WanderingMageSupport: boolean;
    private readonly a19LastFuseTrades: boolean;
    private readonly a19LightningSpinCoverage: boolean;
    private readonly researchRangedShieldSequence: boolean;
    private readonly researchFireBreathValue: boolean;
    private readonly a19LastFusePrimaryTrades: boolean;
    private readonly a19ArtifactBarrelShotProjection: boolean;
    private readonly a19ArtifactBarrelOwnShotProjectionOnly: boolean;
    private captureA19Material = false;
    private a19MaterialEvidence:
        | {
              unitId: string;
              candidates: readonly ISearchCandidate[];
              means: number[];
              materials: number[];
              rolloutCount: number;
          }
        | undefined;
    /**
     * Per-decision budget degradation instead of the match-sticky circuit breaker. Measured on the live host
     * (2 shared vCPU): the stock breaker tripped in most games and, because `circuitOpen` never resets, the
     * seat then played the rest of the match without any search (39% of searched turns skipped). With
     * `SEARCH_A19_ADAPTIVE_BUDGET=1` a decision that overruns the breaker only degrades the NEXT few decisions
     * to one rollout and a shortlist of two (no re-score bank), and a decision that finishes under the breaker
     * counts the degradation back down. Wall-clock mode only; offline deterministic work never trips either.
     */
    private readonly adaptiveBudget: boolean;
    private degradedRemaining = 0;
    private rolloutTurnLimit: number | null = null;
    private decisionDeadlineOverrideMs: number | null = null;
    private decisionBudgetExceeded = false;
    private static readonly DEGRADED_DECISIONS = 3;
    private static readonly DEGRADED_ROLLOUTS = 1;
    private static readonly DEGRADED_SHORTLIST = 2;
    private readonly horizon: number;
    private readonly researchHorizon: number | null;
    private readonly researchHorizonVersions: ReadonlySet<string>;
    private readonly researchHorizonMinRangedTypes: number | null;
    private readonly rollouts: number;
    private readonly complementaryR2: boolean;
    private readonly chanceHashCache = { hashes: new Map<string, number>() };
    private readonly certifiedSelectionBounds: boolean;
    private readonly certifiedTightBounds: boolean;
    private readonly rolloutAllocation: SearchRolloutAllocation;
    private readonly includeMoves: boolean;
    private readonly maxMoveShotComposites: number;
    private readonly moveShotVersions: ReadonlySet<string>;
    private readonly activeChallengers: boolean;
    private readonly aggressiveV08: boolean;
    private readonly observeOnly: boolean;
    private readonly incumbentKinds: ReadonlySet<IncumbentKind> | null;
    private readonly challengerKinds: ReadonlySet<CandidateKind> | null;
    private readonly validationRollouts: number | null;
    private readonly shortlist: number | null;
    private readonly researchShortlist: number | null;
    private readonly researchShortlistVersions: ReadonlySet<string>;
    private readonly decisionDeadlineMs: number | null;
    private readonly waitDeadlinePolicy: WaitDeadlinePolicy;
    private readonly lateRangedFinishWeight: number;
    private readonly pureRangedTerminalWeight: number;
    private readonly pureRangedNoMeleePressure: boolean;
    private readonly pureRangedNoMeleePressureVersions: ReadonlySet<string>;
    private readonly pureRangedDeadlineFinisher: boolean;
    private readonly pureRangedDeadlineFinisherVersions: ReadonlySet<string>;
    private readonly pureRangedParetoNoMeleeFocus: boolean;
    private readonly pureRangedParetoNoMeleeFocusVersions: ReadonlySet<string>;
    private readonly pureRangedParetoNoMeleeFocusDamageFloor: number;
    private readonly pureRangedParetoNoMeleeFocusScope: PureRangedParetoNoMeleeFocusScope;
    private readonly pureRangedJitNoMeleeFocus: boolean;
    private readonly pureRangedJitNoMeleeFocusVersions: ReadonlySet<string>;
    private readonly circuitBreakerMs: number | null;
    private readonly learned: ILearnedValue | null;
    /** V07_VALUE_WEIGHTS_V2 (Phase-B env candidate): leaf over the deployed VALUE_FEATURE_NAMES_V2 basis
     * (raw 30 + rangedness-interaction block); a valid vector wins over the v1/default 20-dim leaf. */
    private readonly learnedV2: ILearnedValue | null;
    /** Per-team V2 leaf overrides (battery seam) — resolved before learnedV2 at scoring time. */
    private readonly learnedV2ByTeam = new Map<TeamType, ILearnedValue | null>();
    private readonly rollbackStrategy: SearchRollbackStrategy;
    private readonly leafFeatureScratch = createValueFeatureScratch();
    private readonly leafFeatures = new Array<number>(VALUE_FEATURE_NAMES_V2.length);
    private readonly shortlistRankScratch: IIndexedCandidateScore[] = [];
    /** SEARCH_OPP_MODEL — rollouts simulate the searched unit's ENEMY with this strategy (null = true policy). */
    private readonly oppModel: IAIStrategy | null;
    /** The enemy team of the rollout in flight (only meaningful while a rollout runs; null otherwise). */
    private rolloutEnemyTeam: TeamType | null = null;
    private readonly auditPath: string | undefined;
    private readonly auditTurns: boolean;
    /** Q2_DATASET (oracle mode only): per-decision wait-scorer feature/label rows for Gate-2's fit. */
    private readonly datasetPath: string | undefined;
    /** Q2_DATASET_V2=1 — dump WAIT_FEATURE_NAMES_V2_RAW rows (49 dims, marker v:2) for the Phase-B refit. */
    private readonly datasetV2: boolean;
    private readonly datasetFingerprint: string | null;
    private readonly datasetSeed: number | null;
    private readonly datasetRows: string[] = [];
    /** SEARCH_IL_DATASET (search mode only): per-decision imitation-learning rows (see ./il_dataset.ts). */
    private readonly ilPath: string | undefined;
    private readonly ilRunFingerprint: string | null;
    private readonly ilCohort: string | null;
    private readonly ilRows: string[] = [];
    private readonly caps: {
        maxMoveDestinations: number;
        maxMeleePairs: number;
        maxShotAims: number;
        maxAreaThrowCells: number;
    };
    private readonly counters = emptyCounters();
    private readonly turnRows: string[] = [];
    private finishPressureState: FinishPressureState | null = null;
    private pureRangedTerminalState: PureRangedTerminalState | null = null;
    private researchHorizonEligibleTeams: ReadonlySet<TeamType> | null = null;
    private finishedSim = false;
    private finishedWinningTeam: TeamType | null = null;
    /** The reply model of the finalist bank being played (scoreFinalists); null otherwise and in its nested games. */
    private replyModel: ISearchReplyModel | null = null;
    /** That bank's rollout in flight; `cost` is the current turn's nested work, which counts as rollout turns. */
    private replyRollout: {
        seedBase: number;
        r: number;
        acting: TeamType;
        turn: number;
        calls: number;
        cost: number;
    } | null = null;
    /** The fight value net that judges this driver's native banks (useLeafNet). */
    private leafNet: ISearchLeafNet | undefined;
    private circuitOpen = false;
    /** HOC_NATIVE_ROLLOUTS when the driver was built (./native_rollouts.ts); "off" keeps every bank in TypeScript. */
    private readonly nativeMode: NativeRolloutMode = nativeRolloutModeFromEnv();
    private readonly nativeShadowRate = nativeShadowRateFromEnv();
    private nativeShadowTick = 0;
    private readonly nativeStats: INativeRolloutStatistics = emptyNativeRolloutStatistics(this.nativeMode);
    /** The current chooseSearchDecision's native root (export and loaded board, or why it stays in TypeScript). */
    private nativeRoot: NativeRootScope | undefined;
    private nativeRolloutReuse: NativeRolloutReuse | undefined;
    /** Keep what the current budgeted decision scored (ISearchDecisionBudget.keepScored), and what it kept. */
    private keepScored = false;
    /** A pass is playing (scoreFinalists): TypeScript is too slow for the banks the native library refuses. */
    private nativeOnly = false;
    private scored: ISearchScoredCandidates | undefined;
    /** The rollout sums and counts of the last horizon bank, by candidate (keepScored). */
    private lastTurnsBank: { sums: number[]; completed: number[] } | undefined;
    /** Shadow mode: TypeScript's rollouts of the bank being compared. */
    private nativeShadowRollouts: INativeShadowRollout[] | undefined;
    /** Native rollout banks of this driver (HOC_NATIVE_ROLLOUTS): native and TypeScript banks, fallbacks, shadow checks. */
    public get nativeRolloutStatistics(): Readonly<INativeRolloutStatistics> {
        return this.nativeStats;
    }
    public constructor(
        deps: ILookaheadDeps,
        match: ISearchMatchInfo = {},
        scoredDecisionObserver?: SearchScoredDecisionObserver,
        passiveProductiveProbeObserver?: SearchPassiveProductiveProbeObserver,
        rollbackStrategy?: SearchRollbackStrategy,
    ) {
        this.deps = deps;
        this.match = match;
        this.scoredDecisionObserver = scoredDecisionObserver;
        this.passiveProductiveProbeObserver = passiveProductiveProbeObserver;
        const configuredRollbackStrategy =
            rollbackStrategy ?? resolveRollbackStrategy(searchEnv("SEARCH_ROLLBACK_STRATEGY"));
        if (configuredRollbackStrategy !== "checkpoint" && configuredRollbackStrategy !== "snapshot") {
            throw new Error("Search rollback strategy must be checkpoint or snapshot");
        }
        this.rollbackStrategy = configuredRollbackStrategy;
        this.mode =
            searchEnv("Q2_WAIT_ABLATION") === "1"
                ? "ablation"
                : searchEnv("Q2_ORACLE") === "1"
                  ? "oracle"
                  : searchEnv("V07_SEARCH") === "1"
                    ? "search"
                    : "off";
        this.enabled = this.mode !== "off";
        this.versions = new Set(
            (searchEnv("SEARCH_VERSIONS") ?? (this.mode === "ablation" ? "v0.6" : "v0.6s"))
                .split(",")
                .map((v) => v.trim())
                .filter(Boolean),
        );
        if (match.searchTeamScope === undefined) {
            this.teamScope = null;
        } else {
            const validTeams = new Set<TeamType>([PBTypes.TeamVals.LEFT, PBTypes.TeamVals.RIGHT]);
            if (match.searchTeamScope.some((team) => !validTeams.has(team))) {
                throw new Error("Search team scope may contain only LEFT and RIGHT");
            }
            this.teamScope = new Set(match.searchTeamScope);
        }
        this.gate = envNum("SEARCH_GATE", 0.01, 0);
        this.rankedReplayTiebreakEpsilon = envNum(V08_RANKED_REPLAY_TIEBREAK_EPSILON_ENV, 0, 0);
        if (this.rankedReplayTiebreakEpsilon > 0.05) {
            throw new Error(`${V08_RANKED_REPLAY_TIEBREAK_EPSILON_ENV} must be between 0 and 0.05`);
        }
        const rawRankedReplayTiebreakVersions = searchEnv(V08_RANKED_REPLAY_TIEBREAK_VERSIONS_ENV);
        this.rankedReplayTiebreakVersions =
            this.rankedReplayTiebreakEpsilon === 0 || rawRankedReplayTiebreakVersions === ""
                ? new Set()
                : new Set(
                      (rawRankedReplayTiebreakVersions ?? [...this.versions].join(","))
                          .split(",")
                          .map((version) => version.trim())
                          .filter(Boolean),
                  );
        const rapidChargeReservation = searchEnv(V08_RAPID_CHARGE_RESERVATION_ENV);
        if (rapidChargeReservation !== undefined && rapidChargeReservation !== "0" && rapidChargeReservation !== "1") {
            throw new Error(`${V08_RAPID_CHARGE_RESERVATION_ENV} must be 0 or 1`);
        }
        const rawRapidChargeVersions = searchEnv(V08_RAPID_CHARGE_RESERVATION_VERSIONS_ENV);
        this.rapidChargeReservationVersions =
            rapidChargeReservation !== "1" || rawRapidChargeVersions === ""
                ? new Set()
                : new Set(
                      (rawRapidChargeVersions ?? [...this.versions].join(","))
                          .split(",")
                          .map((version) => version.trim())
                          .filter(Boolean),
                  );
        const rawFastFlyerCohesion = searchEnv("SEARCH_A19_FAST_FLYER_COHESION");
        if (
            rawFastFlyerCohesion !== undefined &&
            rawFastFlyerCohesion !== "" &&
            rawFastFlyerCohesion !== "0" &&
            rawFastFlyerCohesion !== "1"
        ) {
            throw new Error("SEARCH_A19_FAST_FLYER_COHESION must be 0 or 1");
        }
        this.fastFlyerCohesion = this.mode === "search" && rawFastFlyerCohesion === "1";
        const rawSoleAbominationArmageddonDefendPolicy = searchEnv(
            SEARCH_A19_SOLE_ABOMINATION_ARMAGEDDON_DEFEND_POLICY_ENV,
        );
        if (
            rawSoleAbominationArmageddonDefendPolicy !== undefined &&
            rawSoleAbominationArmageddonDefendPolicy !== "" &&
            rawSoleAbominationArmageddonDefendPolicy !== "0" &&
            rawSoleAbominationArmageddonDefendPolicy !== "1"
        ) {
            throw new Error(`${SEARCH_A19_SOLE_ABOMINATION_ARMAGEDDON_DEFEND_POLICY_ENV} must be 0 or 1`);
        }
        this.soleAbominationArmageddonDefendPolicy =
            this.mode === "search" && rawSoleAbominationArmageddonDefendPolicy === "1";
        const rawAbominationMirrorRelease = searchEnv("SEARCH_A19_ABOMINATION_MIRROR_RELEASE");
        if (
            rawAbominationMirrorRelease !== undefined &&
            rawAbominationMirrorRelease !== "" &&
            rawAbominationMirrorRelease !== "0" &&
            rawAbominationMirrorRelease !== "1"
        ) {
            throw new Error("SEARCH_A19_ABOMINATION_MIRROR_RELEASE must be 0 or 1");
        }
        this.abominationMirrorRelease = this.mode === "search" && rawAbominationMirrorRelease === "1";
        const rawStrictAggressiveWaitTies = searchEnv("SEARCH_A19_STRICT_AGGRESSIVE_WAIT_TIES");
        if (
            rawStrictAggressiveWaitTies !== undefined &&
            rawStrictAggressiveWaitTies !== "" &&
            rawStrictAggressiveWaitTies !== "0" &&
            rawStrictAggressiveWaitTies !== "1"
        ) {
            throw new Error("SEARCH_A19_STRICT_AGGRESSIVE_WAIT_TIES must be 0 or 1");
        }
        this.strictAggressiveWaitTies = this.mode === "search" && rawStrictAggressiveWaitTies === "1";
        const rawNonregressiveProductiveOverride = searchEnv("SEARCH_A19_NONREGRESSIVE_PRODUCTIVE_OVERRIDE");
        if (
            rawNonregressiveProductiveOverride !== undefined &&
            rawNonregressiveProductiveOverride !== "" &&
            rawNonregressiveProductiveOverride !== "0" &&
            rawNonregressiveProductiveOverride !== "1"
        ) {
            throw new Error("SEARCH_A19_NONREGRESSIVE_PRODUCTIVE_OVERRIDE must be 0 or 1");
        }
        this.nonregressiveProductiveOverride = this.mode === "search" && rawNonregressiveProductiveOverride === "1";
        const rawExactTerminalResults = searchEnv("SEARCH_A19_EXACT_TERMINAL_RESULTS");
        if (
            rawExactTerminalResults !== undefined &&
            rawExactTerminalResults !== "" &&
            rawExactTerminalResults !== "0" &&
            rawExactTerminalResults !== "1"
        ) {
            throw new Error("SEARCH_A19_EXACT_TERMINAL_RESULTS must be 0 or 1");
        }
        this.exactTerminalResults = this.mode === "search" && rawExactTerminalResults === "1";
        const rawScoredArbitration = searchEnv("SEARCH_A19_SCORED_ARBITRATION");
        if (
            rawScoredArbitration !== undefined &&
            rawScoredArbitration !== "" &&
            rawScoredArbitration !== "0" &&
            rawScoredArbitration !== "1"
        ) {
            throw new Error("SEARCH_A19_SCORED_ARBITRATION must be 0 or 1");
        }
        this.a19ScoredArbitration = this.mode === "search" && rawScoredArbitration === "1";
        const materialMode = searchEnv("SEARCH_A19_MATERIAL_ARBITRATION");
        if (
            materialMode !== undefined &&
            materialMode !== "" &&
            materialMode !== "off" &&
            materialMode !== "ties" &&
            materialMode !== "loss-edge" &&
            materialMode !== "both-edges" &&
            materialMode !== "sample-ties" &&
            materialMode !== "sample-relative"
        ) {
            throw new Error(
                "SEARCH_A19_MATERIAL_ARBITRATION must be off, ties, loss-edge, both-edges, sample-ties, or sample-relative",
            );
        }
        this.a19MaterialArbitration =
            this.mode === "search" &&
            (materialMode === "ties" ||
                materialMode === "loss-edge" ||
                materialMode === "both-edges" ||
                materialMode === "sample-ties" ||
                materialMode === "sample-relative")
                ? materialMode
                : undefined;
        const lowEvidenceWinningSamples = Number(searchEnv("SEARCH_A19_MATERIAL_LOW_EVIDENCE_WINS") ?? "1");
        if (
            !Number.isInteger(lowEvidenceWinningSamples) ||
            lowEvidenceWinningSamples < 1 ||
            lowEvidenceWinningSamples > 8
        ) {
            throw new Error("SEARCH_A19_MATERIAL_LOW_EVIDENCE_WINS must be an integer from 1 to 8");
        }
        this.a19MaterialLowEvidenceWinningSamples = lowEvidenceWinningSamples;
        const barrelCoverage = searchEnv("SEARCH_A19_ARTIFACT_BARREL_ATTACK_COVERAGE");
        if (barrelCoverage !== undefined && barrelCoverage !== "" && barrelCoverage !== "0" && barrelCoverage !== "1") {
            throw new Error("SEARCH_A19_ARTIFACT_BARREL_ATTACK_COVERAGE must be 0 or 1");
        }
        this.a19ArtifactBarrelAttackCoverage = this.mode === "search" && barrelCoverage === "1";
        const meleeBarrelDeliberation = searchEnv("SEARCH_A19_MELEE_BARREL_DELIBERATION");
        if (
            meleeBarrelDeliberation !== undefined &&
            meleeBarrelDeliberation !== "" &&
            meleeBarrelDeliberation !== "0" &&
            meleeBarrelDeliberation !== "1"
        ) {
            throw new Error("SEARCH_A19_MELEE_BARREL_DELIBERATION must be 0 or 1");
        }
        this.a19MeleeBarrelDeliberation = this.mode === "search" && meleeBarrelDeliberation === "1";
        const neutralBarrelDeliberation = searchEnv("SEARCH_A19_NEUTRAL_BARREL_DELIBERATION");
        if (
            neutralBarrelDeliberation !== undefined &&
            neutralBarrelDeliberation !== "" &&
            neutralBarrelDeliberation !== "0" &&
            neutralBarrelDeliberation !== "1"
        ) {
            throw new Error("SEARCH_A19_NEUTRAL_BARREL_DELIBERATION must be 0 or 1");
        }
        this.a19NeutralBarrelDeliberation = this.mode === "search" && neutralBarrelDeliberation === "1";
        this.a19BarrelEngagementAdvance = searchEnv("SEARCH_A19_BARREL_ENGAGEMENT_ADVANCE") === "1";
        const nightmareWallMovement = searchEnv("SEARCH_A19_NIGHTMARE_WALL_MOVEMENT");
        if (
            nightmareWallMovement !== undefined &&
            nightmareWallMovement !== "" &&
            nightmareWallMovement !== "0" &&
            nightmareWallMovement !== "1"
        ) {
            throw new Error("SEARCH_A19_NIGHTMARE_WALL_MOVEMENT must be 0 or 1");
        }
        this.a19NightmareWallMovement = this.mode === "search" && nightmareWallMovement === "1";
        const gravechainCoverage = searchEnv("SEARCH_A19_GRAVECHAIN_COVERAGE");
        if (
            gravechainCoverage !== undefined &&
            gravechainCoverage !== "" &&
            gravechainCoverage !== "0" &&
            gravechainCoverage !== "1"
        ) {
            throw new Error("SEARCH_A19_GRAVECHAIN_COVERAGE must be 0 or 1");
        }
        this.a19GravechainCoverage = this.mode === "search" && gravechainCoverage === "1";
        const mageSupport = searchEnv("SEARCH_A19_WANDERING_MAGE_SUPPORT");
        if (mageSupport !== undefined && mageSupport !== "" && mageSupport !== "0" && mageSupport !== "1")
            throw new Error("SEARCH_A19_WANDERING_MAGE_SUPPORT must be 0 or 1");
        this.a19WanderingMageSupport = this.mode === "search" && mageSupport === "1";
        const fireBreathValue = searchEnv("SEARCH_RESEARCH_FIRE_BREATH_VALUE");
        if (
            fireBreathValue !== undefined &&
            fireBreathValue !== "" &&
            fireBreathValue !== "0" &&
            fireBreathValue !== "1"
        ) {
            throw new Error("SEARCH_RESEARCH_FIRE_BREATH_VALUE must be 0 or 1");
        }
        this.researchFireBreathValue = this.mode === "search" && fireBreathValue === "1";
        const shieldSequence = searchEnv("SEARCH_RESEARCH_RANGED_SHIELD_SEQUENCE");
        if (shieldSequence !== undefined && shieldSequence !== "" && shieldSequence !== "0" && shieldSequence !== "1") {
            throw new Error("SEARCH_RESEARCH_RANGED_SHIELD_SEQUENCE must be 0 or 1");
        }
        this.researchRangedShieldSequence = this.mode === "search" && shieldSequence === "1";
        const spinCoverage = searchEnv("SEARCH_A19_LIGHTNING_SPIN_COVERAGE");
        if (spinCoverage !== undefined && spinCoverage !== "" && spinCoverage !== "0" && spinCoverage !== "1") {
            throw new Error("SEARCH_A19_LIGHTNING_SPIN_COVERAGE must be 0 or 1");
        }
        this.a19LightningSpinCoverage = this.mode === "search" && spinCoverage === "1";
        const lastFuseTrades = searchEnv("SEARCH_A19_LAST_FUSE_TRADES");
        if (lastFuseTrades !== undefined && lastFuseTrades !== "" && lastFuseTrades !== "0" && lastFuseTrades !== "1") {
            throw new Error("SEARCH_A19_LAST_FUSE_TRADES must be 0 or 1");
        }
        this.a19LastFuseTrades = this.mode === "search" && lastFuseTrades === "1";
        const lastFusePrimaryTrades = searchEnv("SEARCH_A19_LAST_FUSE_PRIMARY_TRADES");
        if (
            lastFusePrimaryTrades !== undefined &&
            lastFusePrimaryTrades !== "" &&
            lastFusePrimaryTrades !== "0" &&
            lastFusePrimaryTrades !== "1"
        ) {
            throw new Error("SEARCH_A19_LAST_FUSE_PRIMARY_TRADES must be 0 or 1");
        }
        this.a19LastFusePrimaryTrades = this.mode === "search" && lastFusePrimaryTrades === "1";
        const barrelProjection = searchEnv("SEARCH_A19_ARTIFACT_BARREL_SHOT_PROJECTION");
        if (
            barrelProjection !== undefined &&
            barrelProjection !== "" &&
            barrelProjection !== "0" &&
            barrelProjection !== "1" &&
            barrelProjection !== "own"
        ) {
            throw new Error("SEARCH_A19_ARTIFACT_BARREL_SHOT_PROJECTION must be 0, 1 or own");
        }
        this.a19ArtifactBarrelShotProjection =
            this.a19ArtifactBarrelAttackCoverage && (barrelProjection === "1" || barrelProjection === "own");
        this.a19ArtifactBarrelOwnShotProjectionOnly = barrelProjection === "own";
        const rawAdaptiveBudget = searchEnv("SEARCH_A19_ADAPTIVE_BUDGET");
        if (
            rawAdaptiveBudget !== undefined &&
            rawAdaptiveBudget !== "" &&
            rawAdaptiveBudget !== "0" &&
            rawAdaptiveBudget !== "1"
        ) {
            throw new Error("SEARCH_A19_ADAPTIVE_BUDGET must be 0 or 1");
        }
        this.adaptiveBudget = this.mode === "search" && rawAdaptiveBudget === "1";
        this.horizon = Math.floor(envNum("SEARCH_HORIZON", 12, 1));
        const researchHorizon = parseSearchResearchHorizon(this.mode, this.versions);
        this.researchHorizon = researchHorizon?.horizon ?? null;
        this.researchHorizonVersions = researchHorizon?.versions ?? new Set();
        this.researchHorizonMinRangedTypes = researchHorizon?.minRangedTypes ?? null;
        this.rollouts = Math.floor(envNum("SEARCH_ROLLOUTS", 3, 1));
        const complementaryR2 = searchEnv("SEARCH_A19_COMPLEMENTARY_R2");
        if (complementaryR2 !== undefined && complementaryR2 !== "0" && complementaryR2 !== "1") {
            throw new Error("SEARCH_A19_COMPLEMENTARY_R2 must be 0 or 1");
        }
        this.complementaryR2 = complementaryR2 === "1";
        const rawCertifiedBounds = searchEnv("SEARCH_A19_CERTIFIED_SELECTION_BOUNDS");
        if (rawCertifiedBounds !== undefined && rawCertifiedBounds !== "0" && rawCertifiedBounds !== "1") {
            throw new Error("SEARCH_A19_CERTIFIED_SELECTION_BOUNDS must be 0 or 1");
        }
        this.certifiedSelectionBounds = rawCertifiedBounds === "1";
        const rawTightBounds = searchEnv("SEARCH_A19_CERTIFIED_TIGHT_BOUNDS");
        if (rawTightBounds !== undefined && rawTightBounds !== "0" && rawTightBounds !== "1") {
            throw new Error("SEARCH_A19_CERTIFIED_TIGHT_BOUNDS must be 0 or 1");
        }
        this.certifiedTightBounds = rawTightBounds === "1";
        this.rolloutAllocation = parseSearchRolloutAllocation(searchEnv("SEARCH_A19_ROLLOUT_ALLOCATION"));
        this.includeMoves = searchEnv("SEARCH_INCLUDE_MOVES") === "1";
        const rawMaxMoveShots = searchEnv("SEARCH_MAX_MOVE_SHOTS");
        if (this.mode !== "search" || rawMaxMoveShots === undefined || rawMaxMoveShots === "") {
            this.maxMoveShotComposites = 0;
        } else {
            const maxMoveShots = Number(rawMaxMoveShots);
            if (!Number.isSafeInteger(maxMoveShots) || maxMoveShots < 0 || maxMoveShots > 2) {
                throw new Error("SEARCH_MAX_MOVE_SHOTS must be an integer between 0 and 2");
            }
            this.maxMoveShotComposites = maxMoveShots;
        }
        const rawMoveShotVersions = searchEnv("SEARCH_MOVE_SHOT_VERSIONS");
        if (this.maxMoveShotComposites === 0) {
            this.moveShotVersions = new Set();
        } else if (rawMoveShotVersions === undefined) {
            this.moveShotVersions = new Set(this.versions);
        } else {
            const moveShotVersions = rawMoveShotVersions.split(",").map((version) => version.trim());
            if (
                !moveShotVersions.length ||
                moveShotVersions.some((version) => !version) ||
                new Set(moveShotVersions).size !== moveShotVersions.length
            ) {
                throw new Error("SEARCH_MOVE_SHOT_VERSIONS must be a comma-separated list of unique versions");
            }
            this.moveShotVersions = new Set(moveShotVersions);
        }
        this.activeChallengers = this.mode === "search" && searchEnv("SEARCH_ACTIVE_CHALLENGERS") === "1";
        this.aggressiveV08 = this.mode === "search" && searchEnv("V08_AGGRESSIVE") === "1";
        const rawObserveOnly = searchEnv("SEARCH_OBSERVE_ONLY");
        if (rawObserveOnly !== undefined && rawObserveOnly !== "" && rawObserveOnly !== "0" && rawObserveOnly !== "1") {
            throw new Error("SEARCH_OBSERVE_ONLY must be 0 or 1");
        }
        this.observeOnly = rawObserveOnly === "1";
        this.incumbentKinds = parseKindFilter<IncumbentKind>(
            "SEARCH_INCUMBENT_KINDS",
            searchEnv("SEARCH_INCUMBENT_KINDS"),
            INCUMBENT_KINDS,
        );
        this.challengerKinds = parseKindFilter<CandidateKind>(
            "SEARCH_CHALLENGER_KINDS",
            searchEnv("SEARCH_CHALLENGER_KINDS"),
            CHALLENGER_KINDS,
        );
        const rawValidationRollouts = searchEnv("SEARCH_VALIDATION_ROLLOUTS");
        if (rawValidationRollouts === undefined || rawValidationRollouts === "") {
            this.validationRollouts = null;
        } else {
            const validationRollouts = Number(rawValidationRollouts);
            if (!Number.isSafeInteger(validationRollouts) || validationRollouts <= 0) {
                throw new Error("SEARCH_VALIDATION_ROLLOUTS must be a positive integer");
            }
            this.validationRollouts = validationRollouts;
        }
        if (this.observeOnly && this.mode !== "search") {
            throw new Error("SEARCH_OBSERVE_ONLY requires V07_SEARCH=1");
        }
        if ((this.incumbentKinds || this.challengerKinds || this.validationRollouts !== null) && !this.observeOnly) {
            throw new Error(
                "SEARCH_INCUMBENT_KINDS, SEARCH_CHALLENGER_KINDS, and SEARCH_VALIDATION_ROLLOUTS require SEARCH_OBSERVE_ONLY=1",
            );
        }
        if (this.validationRollouts !== null && searchEnv("SEARCH_IL_DATASET")) {
            throw new Error(
                "SEARCH_VALIDATION_ROLLOUTS cannot be combined with SEARCH_IL_DATASET; use SEARCH_AUDIT_TURNS",
            );
        }
        const rawShortlist = searchEnv("SEARCH_SHORTLIST");
        if (this.mode !== "search" || rawShortlist === undefined || rawShortlist === "") {
            this.shortlist = null;
        } else {
            const shortlist = Number(rawShortlist);
            if (!Number.isSafeInteger(shortlist) || shortlist < 2) {
                throw new Error("SEARCH_SHORTLIST must be an integer >= 2");
            }
            this.shortlist = shortlist;
        }
        const researchShortlist = parseSearchResearchShortlist(this.mode, this.versions, this.shortlist);
        this.researchShortlist = researchShortlist?.shortlist ?? null;
        this.researchShortlistVersions = researchShortlist?.versions ?? new Set();
        const rawDecisionDeadline = searchEnv("SEARCH_DECISION_DEADLINE_MS");
        if (this.mode !== "search" || rawDecisionDeadline === undefined || rawDecisionDeadline === "") {
            this.decisionDeadlineMs = null;
        } else {
            const decisionDeadlineMs = Number(rawDecisionDeadline);
            if (!Number.isFinite(decisionDeadlineMs) || decisionDeadlineMs <= 0) {
                throw new Error("SEARCH_DECISION_DEADLINE_MS must be positive");
            }
            this.decisionDeadlineMs = decisionDeadlineMs;
        }
        const keepRule = (name: string): boolean => {
            const raw = searchEnv(name);
            if (raw !== undefined && raw !== "" && raw !== "0" && raw !== "1")
                throw new Error(`${name} must be 0 or 1`);
            return this.mode === "search" && raw === "1";
        };
        this.a19KeepMeleeAttack = keepRule("SEARCH_A19_KEEP_MELEE_ATTACK");
        this.a19KeepContactAttack = keepRule("SEARCH_A19_KEEP_CONTACT_ATTACK");
        this.a19PreferShooterPin = keepRule("SEARCH_A19_PREFER_SHOOTER_PIN");
        const rawWaitDeadlinePolicy =
            this.mode === "search" ? searchEnv("SEARCH_WAIT_DEADLINE_POLICY")?.trim() || "profile" : "profile";
        if (rawWaitDeadlinePolicy !== "profile" && rawWaitDeadlinePolicy !== "operation_bounded") {
            throw new Error("SEARCH_WAIT_DEADLINE_POLICY must be profile or operation_bounded");
        }
        this.waitDeadlinePolicy = rawWaitDeadlinePolicy;
        const circuitBreakerMs = Number(searchEnv("SEARCH_CIRCUIT_BREAKER_MS"));
        this.circuitBreakerMs =
            this.mode === "search" && Number.isFinite(circuitBreakerMs) && circuitBreakerMs > 0
                ? circuitBreakerMs
                : null;
        if (
            this.decisionDeadlineMs !== null &&
            this.circuitBreakerMs !== null &&
            this.decisionDeadlineMs >= this.circuitBreakerMs
        ) {
            throw new Error("SEARCH_DECISION_DEADLINE_MS must be below SEARCH_CIRCUIT_BREAKER_MS");
        }
        const rawFinishWeight = searchEnv("SEARCH_LATE_RANGED_FINISH_WEIGHT");
        if (this.mode !== "search" || rawFinishWeight === undefined || rawFinishWeight === "") {
            this.lateRangedFinishWeight = 0;
        } else {
            const finishWeight = Number(rawFinishWeight);
            if (!Number.isFinite(finishWeight) || finishWeight < 0 || finishWeight > 16) {
                throw new Error("SEARCH_LATE_RANGED_FINISH_WEIGHT must be between 0 and 16");
            }
            this.lateRangedFinishWeight = finishWeight;
        }
        const rawPureRangedTerminalWeight = searchEnv("SEARCH_PURE_RANGED_TERMINAL_WEIGHT");
        if (this.mode !== "search" || rawPureRangedTerminalWeight === undefined || rawPureRangedTerminalWeight === "") {
            this.pureRangedTerminalWeight = 0;
        } else {
            const terminalWeight = Number(rawPureRangedTerminalWeight);
            if (!Number.isFinite(terminalWeight) || terminalWeight < 0 || terminalWeight > 16) {
                throw new Error("SEARCH_PURE_RANGED_TERMINAL_WEIGHT must be between 0 and 16");
            }
            this.pureRangedTerminalWeight = terminalWeight;
        }
        const rawPureRangedNoMeleePressure = searchEnv("SEARCH_PURE_RANGED_NO_MELEE_PRESSURE");
        if (
            this.mode === "search" &&
            rawPureRangedNoMeleePressure !== undefined &&
            rawPureRangedNoMeleePressure !== "" &&
            rawPureRangedNoMeleePressure !== "0" &&
            rawPureRangedNoMeleePressure !== "1"
        ) {
            throw new Error("SEARCH_PURE_RANGED_NO_MELEE_PRESSURE must be 0 or 1");
        }
        this.pureRangedNoMeleePressure = this.mode === "search" && rawPureRangedNoMeleePressure === "1";
        const rawPureRangedNoMeleePressureVersions = searchEnv("SEARCH_PURE_RANGED_NO_MELEE_PRESSURE_VERSIONS");
        if (!this.pureRangedNoMeleePressure) {
            this.pureRangedNoMeleePressureVersions = new Set();
        } else if (rawPureRangedNoMeleePressureVersions === undefined) {
            this.pureRangedNoMeleePressureVersions = new Set(this.versions);
        } else {
            const versions = rawPureRangedNoMeleePressureVersions.split(",").map((version) => version.trim());
            if (
                !versions.length ||
                versions.some((version) => !version) ||
                new Set(versions).size !== versions.length
            ) {
                throw new Error(
                    "SEARCH_PURE_RANGED_NO_MELEE_PRESSURE_VERSIONS must be a comma-separated list of unique versions",
                );
            }
            this.pureRangedNoMeleePressureVersions = new Set(versions);
        }
        const rawPureRangedDeadlineFinisher = searchEnv("SEARCH_PURE_RANGED_DEADLINE_FINISHER");
        if (
            this.mode === "search" &&
            rawPureRangedDeadlineFinisher !== undefined &&
            rawPureRangedDeadlineFinisher !== "" &&
            rawPureRangedDeadlineFinisher !== "0" &&
            rawPureRangedDeadlineFinisher !== "1"
        ) {
            throw new Error("SEARCH_PURE_RANGED_DEADLINE_FINISHER must be 0 or 1");
        }
        this.pureRangedDeadlineFinisher = this.mode === "search" && rawPureRangedDeadlineFinisher === "1";
        const rawPureRangedDeadlineFinisherVersions = searchEnv("SEARCH_PURE_RANGED_DEADLINE_FINISHER_VERSIONS");
        if (!this.pureRangedDeadlineFinisher) {
            this.pureRangedDeadlineFinisherVersions = new Set();
        } else if (rawPureRangedDeadlineFinisherVersions === undefined) {
            this.pureRangedDeadlineFinisherVersions = new Set(this.versions);
        } else {
            const versions = rawPureRangedDeadlineFinisherVersions.split(",").map((version) => version.trim());
            if (
                !versions.length ||
                versions.some((version) => !version) ||
                new Set(versions).size !== versions.length
            ) {
                throw new Error(
                    "SEARCH_PURE_RANGED_DEADLINE_FINISHER_VERSIONS must be a comma-separated list of unique versions",
                );
            }
            this.pureRangedDeadlineFinisherVersions = new Set(versions);
        }
        const rawPureRangedParetoNoMeleeFocus = searchEnv("SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS");
        if (
            this.mode === "search" &&
            rawPureRangedParetoNoMeleeFocus !== undefined &&
            rawPureRangedParetoNoMeleeFocus !== "" &&
            rawPureRangedParetoNoMeleeFocus !== "0" &&
            rawPureRangedParetoNoMeleeFocus !== "1"
        ) {
            throw new Error("SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS must be 0 or 1");
        }
        this.pureRangedParetoNoMeleeFocus = this.mode === "search" && rawPureRangedParetoNoMeleeFocus === "1";
        const rawPureRangedParetoNoMeleeFocusScope = searchEnv("SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE");
        if (
            !this.pureRangedParetoNoMeleeFocus ||
            rawPureRangedParetoNoMeleeFocusScope === undefined ||
            rawPureRangedParetoNoMeleeFocusScope === ""
        ) {
            this.pureRangedParetoNoMeleeFocusScope = DEFAULT_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE;
        } else if (
            rawPureRangedParetoNoMeleeFocusScope === "pure_ranged" ||
            rawPureRangedParetoNoMeleeFocusScope === "any_board" ||
            rawPureRangedParetoNoMeleeFocusScope === "mixed_supported"
        ) {
            this.pureRangedParetoNoMeleeFocusScope = rawPureRangedParetoNoMeleeFocusScope;
        } else {
            throw new Error(
                "SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE must be pure_ranged, any_board, or mixed_supported",
            );
        }
        const rawPureRangedParetoNoMeleeFocusVersions = searchEnv("SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_VERSIONS");
        if (!this.pureRangedParetoNoMeleeFocus) {
            this.pureRangedParetoNoMeleeFocusVersions = new Set();
        } else if (rawPureRangedParetoNoMeleeFocusVersions === undefined) {
            this.pureRangedParetoNoMeleeFocusVersions = new Set(this.versions);
        } else {
            const versions = rawPureRangedParetoNoMeleeFocusVersions.split(",").map((version) => version.trim());
            if (
                !versions.length ||
                versions.some((version) => !version) ||
                new Set(versions).size !== versions.length
            ) {
                throw new Error(
                    "SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_VERSIONS must be a comma-separated list of unique versions",
                );
            }
            this.pureRangedParetoNoMeleeFocusVersions = new Set(versions);
        }
        const rawPureRangedParetoNoMeleeFocusDamageFloor = searchEnv(
            "SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_DAMAGE_FLOOR",
        );
        if (!this.pureRangedParetoNoMeleeFocus) {
            this.pureRangedParetoNoMeleeFocusDamageFloor = 1;
        } else if (
            rawPureRangedParetoNoMeleeFocusDamageFloor === undefined ||
            rawPureRangedParetoNoMeleeFocusDamageFloor === ""
        ) {
            this.pureRangedParetoNoMeleeFocusDamageFloor = 1;
        } else {
            const damageFloor = Number(rawPureRangedParetoNoMeleeFocusDamageFloor);
            if (!Number.isFinite(damageFloor) || damageFloor < 0.9 || damageFloor > 1) {
                throw new Error("SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_DAMAGE_FLOOR must be between 0.9 and 1");
            }
            this.pureRangedParetoNoMeleeFocusDamageFloor = damageFloor;
        }
        if (
            this.pureRangedParetoNoMeleeFocusScope !== "pure_ranged" &&
            this.pureRangedParetoNoMeleeFocusDamageFloor !== 1
        ) {
            throw new Error(
                `SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS_SCOPE=${this.pureRangedParetoNoMeleeFocusScope} ` +
                    "requires damage floor 1",
            );
        }
        const rawPureRangedJitNoMeleeFocus = searchEnv("SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS");
        if (
            this.mode === "search" &&
            rawPureRangedJitNoMeleeFocus !== undefined &&
            rawPureRangedJitNoMeleeFocus !== "" &&
            rawPureRangedJitNoMeleeFocus !== "0" &&
            rawPureRangedJitNoMeleeFocus !== "1"
        ) {
            throw new Error("SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS must be 0 or 1");
        }
        this.pureRangedJitNoMeleeFocus = this.mode === "search" && rawPureRangedJitNoMeleeFocus === "1";
        const rawPureRangedJitNoMeleeFocusVersions = searchEnv("SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS_VERSIONS");
        if (!this.pureRangedJitNoMeleeFocus) {
            this.pureRangedJitNoMeleeFocusVersions = new Set();
        } else if (rawPureRangedJitNoMeleeFocusVersions === undefined) {
            this.pureRangedJitNoMeleeFocusVersions = new Set(this.versions);
        } else {
            const versions = rawPureRangedJitNoMeleeFocusVersions.split(",").map((version) => version.trim());
            if (
                !versions.length ||
                versions.some((version) => !version) ||
                new Set(versions).size !== versions.length
            ) {
                throw new Error(
                    "SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS_VERSIONS must be a comma-separated list of unique versions",
                );
            }
            this.pureRangedJitNoMeleeFocusVersions = new Set(versions);
        }
        if (
            [
                this.pureRangedNoMeleePressure,
                this.pureRangedDeadlineFinisher,
                this.pureRangedParetoNoMeleeFocus,
                this.pureRangedJitNoMeleeFocus,
            ].filter(Boolean).length > 1
        ) {
            throw new Error(
                "SEARCH_PURE_RANGED_NO_MELEE_PRESSURE, SEARCH_PURE_RANGED_DEADLINE_FINISHER, and " +
                    "SEARCH_PURE_RANGED_PARETO_NO_MELEE_FOCUS, and SEARCH_PURE_RANGED_JIT_NO_MELEE_FOCUS " +
                    "are mutually exclusive",
            );
        }
        const rawValueWeights = searchEnv("V07_VALUE_WEIGHTS");
        this.learned =
            rawValueWeights === "material"
                ? null
                : rawValueWeights
                  ? parseLearnedValue(rawValueWeights)
                  : { b: DEFAULT_V07_VALUE_WEIGHTS.b, w: [...DEFAULT_V07_VALUE_WEIGHTS.w] };
        // V2 leaf candidate: absent, malformed, or all-zero falls back to the prior leaf. Two explicit leaf
        // selectors are ambiguous experiment provenance, so reject the combination instead of guessing.
        const parsedV2 = parseLearnedValueWidth(searchEnv("V07_VALUE_WEIGHTS_V2"), VALUE_FEATURE_NAMES_V2.length);
        this.learnedV2 = parsedV2 && (parsedV2.b !== 0 || parsedV2.w.some((weight) => weight !== 0)) ? parsedV2 : null;
        if (this.learnedV2 && rawValueWeights !== undefined) {
            throw new Error("V07_VALUE_WEIGHTS_V2 cannot be combined with explicit V07_VALUE_WEIGHTS");
        }
        // Per-TEAM V2 leaf overrides — the weight-refit battery seam. A candidate leaf and the shipped
        // control leaf must coexist inside ONE game (the two seats fight each other), and env weights
        // are process-global, so the per-seat resolution happens here at scoring time instead. Absent =
        // the shared V2/20-dim resolution above, byte-identical behavior.
        const parseTeamLeaf = (raw: string | undefined): ILearnedValue | null => {
            const parsed = parseLearnedValueWidth(raw, VALUE_FEATURE_NAMES_V2.length);
            return parsed && (parsed.b !== 0 || parsed.w.some((weight) => weight !== 0)) ? parsed : null;
        };
        assertNoLegacySeatEnv("V07_VALUE_WEIGHTS_V2");
        for (const team of [PBTypes.TeamVals.LEFT, PBTypes.TeamVals.RIGHT]) {
            this.learnedV2ByTeam.set(team, parseTeamLeaf(searchEnv(seatEnvName("V07_VALUE_WEIGHTS_V2", team))));
        }
        const rawOppModel = this.enabled ? searchEnv("SEARCH_OPP_MODEL")?.trim() : undefined;
        this.oppModel = rawOppModel ? getAIStrategy(rawOppModel) : null; // throws on an unknown version
        const rawAudit = searchEnv("SEARCH_AUDIT");
        this.auditPath =
            !rawAudit || rawAudit === "0"
                ? undefined
                : rawAudit === "1"
                  ? join(process.cwd(), "search_audit.jsonl")
                  : rawAudit;
        this.auditTurns = searchEnv("SEARCH_AUDIT_TURNS") === "1";
        this.datasetPath = this.mode === "oracle" ? searchEnv("Q2_DATASET") || undefined : undefined;
        this.datasetV2 = searchEnv("Q2_DATASET_V2") === "1";
        this.ilPath = this.mode === "search" ? searchEnv("SEARCH_IL_DATASET") || undefined : undefined;
        if (this.ilPath) {
            this.ilRunFingerprint = requireIlRunFingerprint(searchEnv("SEARCH_IL_RUN_FINGERPRINT"));
            this.ilCohort = searchEnv("SEARCH_IL_COHORT")?.trim() || null;
            if (!this.ilCohort) {
                throw new Error("SEARCH_IL_COHORT is required with SEARCH_IL_DATASET");
            }
            if (
                !Number.isSafeInteger(this.match.seed) ||
                this.match.seed! < -0x80000000 ||
                this.match.seed! > 0xffffffff
            ) {
                throw new Error("SEARCH_IL_DATASET requires a signed int32 or uint32 match seed");
            }
            if (!this.match.greenVersion?.trim() || !this.match.redVersion?.trim()) {
                throw new Error("SEARCH_IL_DATASET requires green and red strategy versions");
            }
        } else {
            this.ilRunFingerprint = null;
            this.ilCohort = null;
        }
        if (this.datasetPath && this.datasetV2) {
            this.datasetFingerprint = requirePhaseBRunFingerprint(searchEnv("PHASE_B_RUN_FINGERPRINT"));
            this.datasetSeed = canonicalPhaseBSeed(this.match.seed, "Q2 dataset seed");
            if (!this.match.greenVersion || !this.match.redVersion) {
                throw new Error("Phase-B Q2 dataset rows require green and red strategy versions");
            }
        } else {
            this.datasetFingerprint = null;
            this.datasetSeed = null;
        }
        this.caps = {
            // Moves are class-filtered out below (kite/retreat is ledger-dead); cap the enumeration to 1 so
            // the generator does no wasted per-destination work when they are excluded anyway.
            maxMoveDestinations: this.includeMoves ? Math.floor(envNum("SEARCH_MAX_MOVES", 6, 1)) : 1,
            maxMeleePairs: Math.floor(envNum("SEARCH_MAX_MELEE", 8, 1)),
            maxShotAims: Math.floor(envNum("SEARCH_MAX_SHOTS", 6, 1)),
            maxAreaThrowCells: Math.floor(envNum("SEARCH_MAX_THROWS", 4, 1)),
        };
    }
    /** Whether this driver re-decides turns for the given strategy version. */
    public appliesTo(version: string, team?: TeamType): boolean {
        return (
            this.enabled &&
            this.versions.has(version) &&
            (this.teamScope === null || (team !== undefined && this.teamScope.has(team)))
        );
    }
    /** The exact same deterministic terminal policy is consulted by live play and by future own-side rollout turns. */
    private shouldUseSoleAbominationArmageddonDefend(unit: Unit): boolean {
        return (
            this.soleAbominationArmageddonDefendPolicy &&
            !this.observeOnly &&
            (this.teamScope === null || this.teamScope.has(unit.getTeam())) &&
            (this.rolloutEnemyTeam === null || unit.getTeam() !== this.rolloutEnemyTeam) &&
            isV08SoleAbominationArmageddonDefendOpportunity(
                unit,
                this.deps.unitsHolder,
                this.deps.fightProperties.getCurrentLap(),
            )
        );
    }
    /** Seat-local action-space switch; lets one searched version remain an otherwise identical control. */
    private moveShotCapForVersion(version: string): number {
        return this.moveShotVersions.has(version) ? this.maxMoveShotComposites : 0;
    }
    /** Immediate-leaf finalist cap for one acting seat; unscoped seats retain the production setting. */
    private shortlistForVersion(version: string): number | null {
        return this.researchShortlist !== null && this.researchShortlistVersions.has(version)
            ? this.researchShortlist
            : this.shortlist;
    }
    /** True while the adaptive budget is degraded after a breaker overrun (see `adaptiveBudget`). */
    private isDegraded(): boolean {
        return this.adaptiveBudget && this.degradedRemaining > 0;
    }
    /** Full-horizon rollouts per shortlisted candidate for this decision. */
    private effectiveRollouts(): number {
        return this.isDegraded() ? SearchDriver.DEGRADED_ROLLOUTS : this.rollouts;
    }
    /** Shortlist size for this decision; a degraded decision compares the incumbent with one challenger. */
    private effectiveShortlist(version: string, unit?: Unit): number | null {
        let shortlist = this.shortlistForVersion(version);
        if (
            this.a19WanderingMageSupport &&
            version === "v0.8" &&
            unit?.getName() === "Wandering Mage" &&
            this.appliesTo(version, unit.getTeam()) &&
            this.researchShortlist === null &&
            shortlist === 6
        )
            shortlist = A19_WANDERING_MAGE_SUPPORT_POLICY.rootShortlist;
        if (!this.isDegraded()) {
            return shortlist;
        }
        return shortlist === null
            ? SearchDriver.DEGRADED_SHORTLIST
            : Math.min(shortlist, SearchDriver.DEGRADED_SHORTLIST);
    }
    /** Normal-turn rollout cap for one acting seat; fixed leaf/lap/reply modes do not consult this value. */
    private turnHorizonForVersion(version: string, actingTeam: TeamType): number {
        if (this.researchHorizon === null || !this.researchHorizonVersions.has(version)) {
            return this.horizon;
        }
        if (this.researchHorizonMinRangedTypes === null) {
            return this.researchHorizon;
        }
        this.onFightReady();
        return this.researchHorizonEligibleTeams?.has(actingTeam) ? this.researchHorizon : this.horizon;
    }
    /** Capture the immutable post-setup armies before either side takes a combat turn. */
    public onFightReady(): void {
        const minRangedTypes = this.researchHorizonMinRangedTypes;
        if (minRangedTypes !== null && this.researchHorizonEligibleTeams === null) {
            const rangedNamesByTeam = new Map<TeamType, Set<string>>();
            for (const unit of this.deps.unitsHolder.getAllUnits().values()) {
                if (unit.isDead() || unit.isSummoned() || unit.getAttackType() !== PBTypes.AttackVals.RANGE) {
                    continue;
                }
                const names = rangedNamesByTeam.get(unit.getTeam()) ?? new Set<string>();
                names.add(unit.getName());
                rangedNamesByTeam.set(unit.getTeam(), names);
            }
            this.researchHorizonEligibleTeams = new Set(
                [...rangedNamesByTeam.entries()]
                    .filter(([, names]) => names.size >= minRangedTypes)
                    .map(([team]) => team),
            );
        }
        if (this.lateRangedFinishWeight > 0 && this.finishPressureState === null) {
            this.finishPressureState = captureFinishPressureState(this.deps.unitsHolder);
        }
        if (
            (this.pureRangedTerminalWeight > 0 ||
                this.pureRangedNoMeleePressure ||
                this.pureRangedDeadlineFinisher ||
                this.pureRangedParetoNoMeleeFocus ||
                this.pureRangedJitNoMeleeFocus) &&
            this.pureRangedTerminalState === null
        ) {
            this.pureRangedTerminalState = capturePureRangedTerminalState(
                this.deps.unitsHolder,
                this.deps.fightProperties.getCurrentLap(),
            );
        }
    }
    /**
     * Replace the strategy's single decision with the best-by-rollout candidate (search mode), arbitrate
     * act-vs-wait by lap rollout (oracle mode), or log the Q2 wait-horizon ablation and return the
     * incumbent unchanged (ablation mode).
     */
    /**
     * chooseDecision under per-decision limits. A search that would simulate more than `rolloutTurns` stops at the
     * same points a decision deadline stops it, and the result reports whether it completed within both limits.
     */
    public chooseDecisionWithinBudget(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext: IDecisionContext | undefined,
        budget: ISearchDecisionBudget,
    ): ISearchBudgetedDecision {
        if (this.rolloutTurnLimit !== null || this.decisionDeadlineOverrideMs !== null) {
            throw new Error("Budgeted search decisions cannot nest");
        }
        if (
            budget.rolloutTurns !== undefined &&
            !(Number.isSafeInteger(budget.rolloutTurns) && budget.rolloutTurns >= 0)
        ) {
            throw new Error("Search budget rolloutTurns must be a non-negative integer");
        }
        if (budget.deadlineMs !== undefined && !(Number.isFinite(budget.deadlineMs) && budget.deadlineMs > 0)) {
            throw new Error("Search budget deadlineMs must be positive");
        }
        const startTurns = this.counters.rolloutTurnsTotal;
        const startFallbacks = this.counters.deadlineFallbacks;
        this.rolloutTurnLimit = budget.rolloutTurns === undefined ? null : startTurns + budget.rolloutTurns;
        this.decisionDeadlineOverrideMs = budget.deadlineMs ?? null;
        this.nativeRolloutReuse = budget.nativeRolloutReuse;
        this.keepScored = budget.keepScored === true;
        this.scored = undefined;
        this.decisionBudgetExceeded = false;
        try {
            let actions: GameAction[];
            try {
                actions = this.chooseDecision(unit, version, incumbent, rootDecisionContext);
            } catch (error) {
                if (!(error instanceof SearchDecisionDeadlineExceeded)) throw error;
                this.decisionBudgetExceeded = true;
                actions = this.carrierCohesionIncumbent(unit, version, incumbent, rootDecisionContext);
            }
            const rolloutTurns = this.counters.rolloutTurnsTotal - startTurns;
            const withinBudget =
                !this.decisionBudgetExceeded &&
                this.counters.deadlineFallbacks === startFallbacks &&
                (budget.rolloutTurns === undefined || rolloutTurns <= budget.rolloutTurns);
            return { actions, withinBudget, rolloutTurns, ...(this.scored ? { scored: this.scored } : {}) };
        } finally {
            this.rolloutTurnLimit = null;
            this.decisionDeadlineOverrideMs = null;
            this.nativeRolloutReuse = undefined;
            this.keepScored = false;
            this.scored = undefined;
            this.lastTurnsBank = undefined;
            this.decisionBudgetExceeded = false;
        }
    }
    /**
     * Let the native library's fight value net judge every rollout from now on (./fight_net.ts). A bank that plays in
     * TypeScript keeps this driver's own leaf and horizon.
     */
    public useLeafNet(net: ISearchLeafNet): void {
        this.leafNet = net;
    }
    /**
     * The moves of the unit at the current root as the enumerator lists them, the script's (`incumbent`) first. This
     * driver's own rules do not narrow the list: whoever asks decides what may be played.
     */
    public rootCandidates(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        options: IEnumerateOptions,
        rootDecisionContext?: IDecisionContext,
    ): IEnumeratedCandidate[] {
        return this.passOverRoot(
            unit,
            version,
            () => enumerateCandidates(unit, this.rootContext(unit, rootDecisionContext), incumbent, options).candidates,
        );
    }
    /**
     * Play `candidates` of the current root `request.rollouts` times each, on the root's own chance streams. One bank per
     * candidate, so the pass can stop between them. The battle, the random state and the active unit are left as they
     * were. With native rollouts on, a bank the library refuses drops the pass instead of playing in TypeScript.
     */
    public scoreFinalists(
        unit: Unit,
        version: string,
        candidates: readonly IEnumeratedCandidate[],
        request: ISearchFinalistRequest,
    ): ISearchFinalistScores {
        this.assertNoPass();
        if (this.oppModel) throw new Error("A finalist pass cannot be combined with SEARCH_OPP_MODEL");
        const deadlineAt = request.deadlineMs === undefined ? null : performance.now() + request.deadlineMs;
        const startTurns = this.counters.rolloutTurnsTotal;
        const turnLimit = request.rolloutTurns === undefined ? null : startTurns + request.rolloutTurns;
        const overspent = (): boolean => turnLimit !== null && this.counters.rolloutTurnsTotal > turnLimit;
        const horizon = this.turnHorizonForVersion(version, unit.getTeam());
        const means: number[] = [];
        const materials: number[] = [];
        let dropped: ISearchFinalistScores["dropped"];
        this.passOverRoot(unit, version, (seedBase) => {
            this.nativeOnly = true;
            this.rolloutTurnLimit = turnLimit;
            this.replyModel = request.reply ?? null;
            this.captureA19Material =
                this.a19MaterialArbitration !== undefined &&
                this.deps.fightProperties.getCurrentLap() < V08S_URGENT_FINISH_START_LAP;
            try {
                for (const candidate of candidates) {
                    if (request.anotherDecisionWaits?.()) {
                        dropped = "waiting";
                        break;
                    }
                    this.resetA19MaterialEvidence();
                    means.push(
                        ...this.scoreCandidates(
                            unit,
                            [candidate],
                            seedBase,
                            "turns",
                            request.rollouts,
                            deadlineAt,
                            horizon,
                        ),
                    );
                    const evidence = this.a19MaterialEvidence as { materials: number[] } | undefined;
                    if (evidence) materials.push(evidence.materials[0]);
                }
                if (!dropped && overspent()) dropped = "turns";
            } catch (error) {
                if (error instanceof NativeBankRefused) dropped = "refused";
                else if (error instanceof SearchDecisionDeadlineExceeded) dropped = overspent() ? "turns" : "clock";
                else throw error;
            } finally {
                this.nativeOnly = false;
                this.rolloutTurnLimit = null;
                this.replyModel = null;
                this.replyRollout = null;
                this.captureA19Material = false;
                this.decisionBudgetExceeded = false;
                this.resetA19MaterialEvidence();
            }
        });
        return {
            ...(dropped ? { dropped } : {}),
            rolloutTurns: this.counters.rolloutTurnsTotal - startTurns,
            means,
            ...(materials.length === candidates.length ? { materials } : {}),
        };
    }
    /**
     * Grow one reply tree over `candidates` of the current root (./search_reply_tree.ts), on the root's own chance
     * streams. The battle, the random state and the active unit are left as they were. Undefined, with nothing played,
     * when the native library cannot: it is missing or refuses the board, or this driver has no net (useLeafNet).
     */
    public growReplyTree(
        unit: Unit,
        version: string,
        candidates: readonly IEnumeratedCandidate[],
        tree: ISearchReplyTree,
        deadlineMs?: number,
    ): ISearchReplyTreeResult | undefined {
        this.assertNoPass();
        if (this.nativeMode !== "on" || !this.leafNet || !this.deps.nativeHarness) return undefined;
        const native = getNativeRolloutBackend();
        if (!native?.growsReplyTrees) return undefined;
        const deadlineAt = deadlineMs === undefined ? null : performance.now() + deadlineMs;
        const horizon = this.turnHorizonForVersion(version, unit.getTeam());
        const result = this.passOverRoot(unit, version, (seedBase) => {
            const root = this.nativeRoot!;
            this.nativeStats.banks += 1;
            if (this.nativeRefusal(native, root, unit)) return undefined;
            const start = this.nativeStart();
            const input = this.nativeBankInput(
                root,
                unit,
                candidates,
                seedBase,
                "turns",
                1,
                deadlineAt,
                horizon,
                false,
                false,
                start,
                false,
            );
            return this.playNatively(native, root, unit, () => runNativeTree(native, root.handle!, input, tree));
        });
        if (!result) return undefined;
        const { worths, visits, turns, stop } = result;
        return { worths, visits, rolloutTurns: turns, cut: stop !== "done" };
    }
    private assertNoPass(): void {
        const busy = this.nativeOnly || this.rolloutTurnLimit !== null || this.decisionDeadlineOverrideMs !== null;
        if (busy) throw new Error("A pass over a root cannot nest");
    }
    /**
     * Run `play` as a pass of its own over the current root: with a native root of its own, the root's private random
     * stream installed, and the random state and the active unit restored after it.
     */
    private passOverRoot<Result>(unit: Unit, version: string, play: (seedBase: number) => Result): Result {
        const savedRandomState = captureDeterministicRandomState();
        const savedActive = this.deps.getActiveUnitId();
        const seedBase = this.simSeed(unit);
        const outerRoot = this.nativeRoot;
        const root = this.nativeMode === "off" ? undefined : new NativeRootScope(version);
        const outerActive = root ? enterNativeRoot(root) : undefined;
        if (root) {
            this.nativeRoot = root;
            this.nativeStats.roots += 1;
        }
        setDeterministicRandomSource(makeRng(seedBase));
        try {
            return play(seedBase);
        } finally {
            if (root) {
                root.close();
                this.nativeRoot = outerRoot;
                enterNativeRoot(outerActive);
            }
            this.finishedSim = false;
            this.finishedWinningTeam = null;
            this.rolloutEnemyTeam = null;
            const cleanupErrors: unknown[] = [];
            try {
                restoreDeterministicRandomState(savedRandomState);
            } catch (error) {
                cleanupErrors.push(error);
            }
            try {
                this.deps.setActiveUnitId(savedActive);
            } catch (error) {
                cleanupErrors.push(error);
            }
            if (cleanupErrors.length) throw new SearchRollbackError(cleanupErrors);
        }
    }
    /**
     * Whether the search's shooter-pin rule keeps `chosen` over `picked`, two finalists whose rollouts both averaged
     * `score`: a melee attack that takes away more pending shots is not given up for more material. As in the search, the
     * rule compares no script's move.
     */
    public keepsShooterPin(
        unit: Unit,
        chosen: IEnumeratedCandidate,
        picked: IEnumeratedCandidate,
        score: number,
    ): boolean {
        if (!this.a19PreferShooterPin || chosen.kind === "incumbent" || picked.kind === "incumbent") return false;
        return preferA19ShooterPin(unit, this.deps, [picked, chosen], [score, score], [1], 0) === 1;
    }
    /**
     * a19-carrier-cohesion-v1 (`src/ai/carrier_cohesion.ts`): a native move that isolates a principal blessing carrier
     * in the first laps becomes a wait while the hourglass allows one, else a defend.
     */
    private carrierCohesionIncumbent(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        if (
            !this.enabled ||
            version !== "v0.8" ||
            !this.versions.has(version) ||
            this.observeOnly ||
            (this.teamScope !== null && !this.teamScope.has(unit.getTeam())) ||
            !rootDecisionContext?.fightProperties ||
            !a19CarrierCohesionHoldsBack(unit.getTeam(), this.deps.fightProperties) ||
            !a19IsEarlyIsolatingCarrierMove(
                unit,
                this.deps.unitsHolder,
                this.deps.fightProperties.getCurrentLap(),
                incumbent,
            )
        ) {
            return incumbent;
        }
        const wait = canWaitOnHourglass(unit, rootDecisionContext.fightProperties, this.deps.unitsHolder.getAllUnits());
        return [{ type: wait ? "wait_turn" : "defend_turn", unitId: unit.getId() }];
    }
    public chooseDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        const healerWaitGuard =
            searchEnv("SEARCH_A19_HEALER_OPENING_COHESION") === "1" &&
            this.enabled &&
            version === "v0.8" &&
            this.versions.has(version) &&
            !this.observeOnly &&
            (this.teamScope === null || this.teamScope.has(unit.getTeam())) &&
            !!rootDecisionContext?.fightProperties &&
            canWaitOnHourglass(unit, rootDecisionContext.fightProperties, this.deps.unitsHolder.getAllUnits());
        if (
            healerWaitGuard &&
            isEarlyUnsupportedHealerDive(unit, this.deps.unitsHolder, this.deps.fightProperties.getCurrentLap(), {
                actions: incumbent,
            })
        ) {
            incumbent = [{ type: "wait_turn", unitId: unit.getId() }];
        }
        incumbent = this.carrierCohesionIncumbent(unit, version, incumbent, rootDecisionContext);
        this.resetA19MaterialEvidence();
        this.captureA19Material =
            this.a19MaterialArbitration !== undefined &&
            this.enabled &&
            this.versions.has(version) &&
            version === "v0.8" &&
            !this.observeOnly &&
            (this.teamScope === null || this.teamScope.has(unit.getTeam())) &&
            this.deps.fightProperties.getCurrentLap() < V08S_URGENT_FINISH_START_LAP;
        let chosen: GameAction[];
        try {
            chosen = this.chooseSearchDecision(unit, version, incumbent, rootDecisionContext);
        } finally {
            this.captureA19Material = false;
        }
        // Research seam (off by default): the one decision step the simulator and the ranked server share.
        if (!this.enabled || !this.versions.has(version)) return chosen;
        chosen = applyV08FlyerBacklinePriority(unit, rootDecisionContext, chosen);
        const evidence = this.a19MaterialEvidence;
        if (!this.a19MaterialArbitration || !evidence || evidence.unitId !== unit.getId() || !rootDecisionContext)
            return chosen;
        const signature = JSON.stringify(chosen);
        const selected = evidence.candidates.findIndex((candidate) => JSON.stringify(candidate.actions) === signature);
        if (selected < 0) return chosen;
        const scored = this.a19ScoredArbitration
            ? selectV08A19ScoredCandidateIndex(evidence.candidates, evidence.means, selected, incumbent)
            : selected;
        const material = selectV08A19MaterialCandidateIndex(
            evidence.candidates,
            evidence.means,
            evidence.materials,
            scored,
            evidence.rolloutCount,
            this.a19MaterialArbitration,
            this.a19MaterialLowEvidenceWinningSamples,
        );
        if (material === selected) return chosen;
        // A material tie must preserve the shot denial chosen among eligible, equally scored melee attacks.
        const finalIndex =
            this.a19PreferShooterPin &&
            evidence.rolloutCount >= A19_SHOOTER_PIN_MIN_ROLLOUTS &&
            material > 0 &&
            selected > 0
                ? preferA19ShooterPin(
                      unit,
                      rootDecisionContext,
                      evidence.candidates,
                      evidence.means,
                      [selected],
                      material,
                  )
                : material;
        return finalIndex === selected ? chosen : [...evidence.candidates[finalIndex].actions];
    }
    private resetA19MaterialEvidence(): void {
        this.a19MaterialEvidence = undefined;
    }
    /**
     * What enumeration reads at the root. The live root may share its one-decision matrix/path facade with it. Strict
     * identity checks prevent an unrelated caller context from entering search; rollout contexts continue to use the
     * original dependencies after every apply/restore edge.
     */
    private rootContext(unit: Unit, rootDecisionContext?: IDecisionContext): IDecisionContext {
        const shared =
            rootDecisionContext?.grid === this.deps.grid &&
            rootDecisionContext.unitsHolder === this.deps.unitsHolder &&
            rootDecisionContext.attackHandler === this.deps.attackHandler &&
            rootDecisionContext.fightProperties === this.deps.fightProperties &&
            rootDecisionContext.decisionOrigin === "root" &&
            rootDecisionContext.decisionPathCatalog instanceof DecisionPathCatalog &&
            rootDecisionContext.decisionPathCatalog.claimRootShare(
                this.deps.pathHelper,
                unit,
                rootDecisionContext.matrix,
            )
                ? rootDecisionContext
                : undefined;
        return {
            grid: this.deps.grid,
            matrix: shared?.matrix ?? this.deps.grid.getMatrix(),
            unitsHolder: this.deps.unitsHolder,
            pathHelper: this.deps.pathHelper,
            decisionPathCatalog: shared?.decisionPathCatalog,
            attackHandler: this.deps.attackHandler,
            fightProperties: this.deps.fightProperties,
            decisionOrigin: "root",
        };
    }
    /** One root: native banks share its loaded board (HOC_NATIVE_ROLLOUTS), freed when the search ends. */
    private chooseSearchDecision(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        if (this.nativeMode === "off")
            return this.chooseSearchDecisionAtRoot(unit, version, incumbent, rootDecisionContext);
        const outer = this.nativeRoot;
        const root = new NativeRootScope(version);
        this.nativeRoot = root;
        const outerActive = enterNativeRoot(root);
        this.nativeStats.roots += 1;
        try {
            return this.chooseSearchDecisionAtRoot(unit, version, incumbent, rootDecisionContext);
        } finally {
            root.close();
            this.nativeRoot = outer;
            enterNativeRoot(outerActive);
        }
    }
    private chooseSearchDecisionAtRoot(
        unit: Unit,
        version: string,
        incumbent: GameAction[],
        rootDecisionContext?: IDecisionContext,
    ): GameAction[] {
        // Preserve the historical version-only fast path: an unscoped driver must not
        // inspect the unit at all when this strategy version is excluded. Team lookup
        // is necessary only for the explicit entrant-team research scope.
        if (!this.enabled || !this.versions.has(version)) {
            return incumbent;
        }
        if (this.teamScope !== null && !this.teamScope.has(unit.getTeam())) {
            return incumbent;
        }
        if (this.shouldUseSoleAbominationArmageddonDefend(unit)) {
            this.counters.decisions += 1;
            this.counters.soleAbominationArmageddonDefends += 1;
            return [{ type: "defend_turn", unitId: unit.getId() }];
        }
        const incumbentKind = classifyActions(incumbent);
        const passiveIncumbentKind = searchPassiveActionKind(incumbent);
        const isV08Search = this.mode === "search" && V08_MOUNTAIN_CHALLENGER_VERSIONS.has(version);
        const isAggressiveV08 = this.aggressiveV08 && V08_AGGRESSIVE_VERSIONS.has(version);
        const obstacleStrike = incumbent.find((action) => action.type === "obstacle_attack");
        const obstacleCell =
            (this.a19MeleeBarrelDeliberation || this.a19NeutralBarrelDeliberation) && obstacleStrike
                ? getCellForPosition(this.deps.grid.getSettings(), obstacleStrike.targetPosition)
                : undefined;
        const strikesArtifactBarrel =
            !!obstacleCell &&
            this.deps.grid
                .getArtifactBarrels()
                .some((barrel) => barrel.cell.x === obstacleCell.x && barrel.cell.y === obstacleCell.y);
        // Deployment barrels also activate scattered terrain. They must not inherit the cemetery fast return:
        // the native cleanup can replace a deliberate move/hold with a strike on either army's cover. Compare
        // that strike with legal alternatives using the ordinary bounded search. The separate neutral switch
        // gives the same comparison to melee and ranged strikes on standing neutral cemetery barrels; ranged
        // strikes on deployment barrels and classic mountains keep their original handling.
        const deliberateBarrel =
            isV08Search &&
            !!obstacleCell &&
            (strikesArtifactBarrel
                ? this.a19MeleeBarrelDeliberation && unit.getAttackTypeSelection() !== PBTypes.AttackVals.RANGE
                : this.a19NeutralBarrelDeliberation &&
                  this.deps.grid
                      .getScatteredMountainsStanding()
                      .some((stone) => stone.x === obstacleCell.x && stone.y === obstacleCell.y));
        if (
            isV08Search &&
            this.deps.grid.hasScatteredMountains() &&
            this.deps.grid.getScatteredMountainsStanding().length > 0 &&
            obstacleStrike &&
            !deliberateBarrel
        ) {
            return incumbent;
        }
        if (this.incumbentKinds && !this.incumbentKinds.has(incumbentKind)) {
            return incumbent;
        }
        const currentLap = this.deps.fightProperties.getCurrentLap();
        const isV08TargetPressurePolicy = isV08Search && V08_TARGET_PRESSURE_VERSIONS.has(version);
        const pureRangedNoMeleePressureSeat =
            this.pureRangedNoMeleePressure && this.pureRangedNoMeleePressureVersions.has(version);
        const pureRangedDeadlineFinisherSeat =
            this.pureRangedDeadlineFinisher && this.pureRangedDeadlineFinisherVersions.has(version);
        const pureRangedParetoNoMeleeFocusSeat =
            this.pureRangedParetoNoMeleeFocus &&
            this.pureRangedParetoNoMeleeFocusVersions.has(version) &&
            (this.pureRangedParetoNoMeleeFocusScope === "pure_ranged" || version === PARETO_ANY_BOARD_SELECTOR_VERSION);
        const mixedSupportedParetoNoMeleeFocusFunnelSeat =
            pureRangedParetoNoMeleeFocusSeat &&
            this.pureRangedParetoNoMeleeFocusScope === "mixed_supported" &&
            !this.observeOnly &&
            !this.circuitOpen;
        const pureRangedJitNoMeleeFocusSeat =
            this.pureRangedJitNoMeleeFocus && this.pureRangedJitNoMeleeFocusVersions.has(version);
        // A wait is an initiative action, not a skipped turn: it normally reactivates the unit later in the same
        // lap. Only hard passive/no-op incumbents get the lexicographic productive tier. The research aggressive
        // arm scores a wait normally but uses a zero gate against engine-valid productive actions. The separate
        // two-to-one-HP dominant-finish tier may still force immediate combat late.
        // A barrel clear is a tactical choice, so an advance cannot win merely by being called productive.
        const prioritizeProductiveActions =
            isV08Search && !deliberateBarrel && V08_FORCE_PRODUCTIVE_INCUMBENT_KINDS.has(incumbentKind);
        const strongerRangedPostureWait =
            incumbentKind === "wait" &&
            isV08StrongerRangedPostureWait(unit, this.deps.unitsHolder, currentLap, incumbent);
        if (strongerRangedPostureWait) {
            this.counters.strongerRangedPostureWaits += 1;
        }
        const aggressiveWaitComparison = isAggressiveV08 && incumbentKind === "wait" && !strongerRangedPostureWait;
        const operationBoundedWaitComparison =
            isAggressiveV08 && incumbentKind === "wait" && this.waitDeadlinePolicy === "operation_bounded";
        const prioritizeDominantFinish =
            isV08Search && v08DominantFinishState(this.deps.unitsHolder, unit.getTeam(), currentLap).dominant;
        const prioritizeV08SUrgency =
            isV08TargetPressurePolicy && Number.isFinite(currentLap) && currentLap >= V08S_URGENT_FINISH_START_LAP;
        const guardDominantPreUrgentSoloMountainRetreat =
            isV08TargetPressurePolicy &&
            prioritizeDominantFinish &&
            Number.isFinite(currentLap) &&
            currentLap === V08S_URGENT_FINISH_START_LAP - 1 &&
            !unit.isRangeCapable() &&
            !unit.getCanCastSpells() &&
            this.deps.unitsHolder.getAllEnemyUnits(unit.getTeam()).filter((enemy) => !enemy.isDead()).length === 1;
        const v08sHasStrongerRangedOutput =
            isV08TargetPressurePolicy &&
            v08TeamRangedOutput(unit.getTeam(), this.deps.unitsHolder) >
                v08TeamRangedOutput(otherTeam(unit.getTeam()), this.deps.unitsHolder);
        const prioritizeV08STargetPressure =
            isV08TargetPressurePolicy &&
            Number.isFinite(currentLap) &&
            (prioritizeV08SUrgency ||
                (isV08DirectCombatDecision(incumbent) &&
                    (!v08sHasStrongerRangedOutput || currentLap >= V08_TARGET_PRESSURE_START_LAP)));
        const useProductiveFallback =
            (prioritizeProductiveActions || prioritizeDominantFinish || prioritizeV08SUrgency) && !this.observeOnly;
        if (prioritizeDominantFinish) {
            this.counters.dominantFinishTurns += 1;
        }
        if (
            this.lateRangedFinishWeight > 0 ||
            this.pureRangedTerminalWeight > 0 ||
            pureRangedNoMeleePressureSeat ||
            pureRangedDeadlineFinisherSeat ||
            this.pureRangedParetoNoMeleeFocus ||
            this.pureRangedJitNoMeleeFocus
        ) {
            this.onFightReady();
        }
        const pureRangedNoMeleePressureBoard =
            pureRangedNoMeleePressureSeat && this.pureRangedTerminalState?.eligible === true;
        const pureRangedDeadlineFinisherBoard =
            pureRangedDeadlineFinisherSeat &&
            this.pureRangedTerminalState?.eligible === true &&
            unit.hasAbilityActive("Endless Quiver");
        const mixedSupportedParetoFunnelProbe = mixedSupportedParetoNoMeleeFocusFunnelSeat
            ? probeMixedSupportedParetoNoMeleeFocusFunnel(
                  unit,
                  this.deps.unitsHolder,
                  this.pureRangedTerminalState,
                  currentLap,
                  incumbent,
              )
            : undefined;
        if (mixedSupportedParetoFunnelProbe) {
            this.counters.mixedSupportedParetoNoMeleeFocusFunnelOpportunities += 1;
            for (const stage of mixedSupportedParetoFunnelProbe.passedStages) {
                this.counters.mixedSupportedParetoNoMeleeFocusFunnelCumulative[stage] += 1;
            }
        }
        const mixedSupportedParetoContext =
            this.pureRangedParetoNoMeleeFocus && this.pureRangedParetoNoMeleeFocusScope === "mixed_supported"
                ? mixedSupportedParetoFunnelProbe
                    ? mixedSupportedParetoFunnelProbe.context
                    : mixedSupportedParetoNoMeleeFocusContext(unit, this.deps.unitsHolder, this.pureRangedTerminalState)
                : undefined;
        const incumbentRangedTargetId = incumbent.find((action) => action.type === "range_attack")?.targetId;
        // Catalog expansion is global rather than version-scoped: both experiment seats enumerate the exact same
        // target-covered catalog, while only the scoped candidate seat may select the Pareto redirect below.
        const pureRangedParetoNoMeleeFocusCatalogBoard =
            this.pureRangedParetoNoMeleeFocusScope === "pure_ranged"
                ? this.pureRangedParetoNoMeleeFocus &&
                  this.pureRangedTerminalState?.eligible === true &&
                  incumbentKind === "shot" &&
                  pureRangedParetoNoMeleeFocusActorAbility(unit) !== undefined &&
                  Number.isFinite(currentLap) &&
                  currentLap >= 1 &&
                  currentLap < PURE_RANGED_PARETO_NO_MELEE_FOCUS_END_LAP
                : this.pureRangedParetoNoMeleeFocusScope === "any_board"
                  ? this.pureRangedParetoNoMeleeFocus &&
                    incumbentKind === "shot" &&
                    anyBoardParetoNoMeleeFocusActorAbility(unit, this.pureRangedTerminalState) !== undefined &&
                    pureRangedParetoNoMeleeFocusLapEligible(currentLap) &&
                    isParetoNoMeleeFocusStationaryIncumbent(unit, incumbent)
                  : this.pureRangedParetoNoMeleeFocus &&
                    incumbentKind === "shot" &&
                    mixedSupportedParetoContext !== undefined &&
                    !mixedSupportedParetoContext.noMeleeTargetIds.includes(incumbentRangedTargetId ?? "") &&
                    pureRangedParetoNoMeleeFocusLapEligible(currentLap) &&
                    isParetoNoMeleeFocusStationaryIncumbent(unit, incumbent);
        // Catalog expansion is also global for the JIT arm. Its stricter pre-enumeration guards ensure that
        // move-shots and all other action classes retain their stock a13 catalogs exactly.
        const pureRangedJitNoMeleeFocusCatalogBoard =
            this.pureRangedJitNoMeleeFocus &&
            this.pureRangedTerminalState?.eligible === true &&
            incumbentKind === "shot" &&
            pureRangedJitNoMeleeFocusActorEligible(unit, this.pureRangedTerminalState) &&
            pureRangedJitNoMeleeFocusLapEligible(currentLap) &&
            isPureRangedJitNoMeleeFocusStationaryIncumbent(unit, incumbent);
        const pureRangedDirectInterventionBoard = pureRangedNoMeleePressureBoard || pureRangedDeadlineFinisherBoard;
        // Historical and observe-only searches preserve the exact fail-closed incumbent after a circuit opens.
        // A13's operation-bounded waits remain safe to score after a wall-clock circuit opens: their shortlist,
        // rollout count, and horizon form a finite work bound. Hard v0.8 passives and dominant-finish turns still
        // probe an engine-valid fallback.
        const arbitrateCircuitWait =
            this.circuitOpen &&
            !useProductiveFallback &&
            !pureRangedDirectInterventionBoard &&
            operationBoundedWaitComparison;
        const auditCircuitPassiveReturn =
            this.circuitOpen &&
            !useProductiveFallback &&
            !pureRangedDirectInterventionBoard &&
            !arbitrateCircuitWait &&
            this.passiveProductiveProbeObserver !== undefined &&
            passiveIncumbentKind !== undefined;
        if (
            this.circuitOpen &&
            !useProductiveFallback &&
            !pureRangedDirectInterventionBoard &&
            !arbitrateCircuitWait &&
            !auditCircuitPassiveReturn
        ) {
            this.counters.circuitSkipped += 1;
            return incumbent;
        }
        const t0 = performance.now();
        const savedRandomState = captureDeterministicRandomState();
        const savedActive = this.deps.getActiveUnitId();
        const seedBase = this.simSeed(unit);
        let pendingPassiveProductiveProbe: ISearchPassiveProductiveProbe | undefined;
        // A non-operation-bounded circuit-open passive returns before enumeration in production. Observer mode
        // may enumerate and score a detached counterfactual, but none of that diagnostic work belongs to live
        // decision timing.
        let behaviorElapsedMs: number | undefined = auditCircuitPassiveReturn ? performance.now() - t0 : undefined;
        // Count the arbitration before enumeration begins so faults cannot under-report attempted bounded work.
        if (arbitrateCircuitWait) {
            this.counters.circuitWaitArbitrations += 1;
        }
        // Swap the tournament's seeded RNG to a PRIVATE stream around the WHOLE search (enumeration
        // included) and restore the exact source reference in `finally` — identical hygiene to
        // lookahead.ts, so V07_SEARCH off/on stay individually reproducible and paired A/Bs stay paired.
        setDeterministicRandomSource(makeRng(seedBase));
        try {
            if (this.mode === "oracle") {
                this.counters.decisions += 1;
                // Gate-1 never enumerates: the candidate pair is {incumbent, wait} by construction.
                return this.oracle(unit, incumbent, seedBase, t0);
            }
            const context = this.rootContext(unit, rootDecisionContext);
            const preserveBaselineAttackTargetCoverage =
                prioritizeV08STargetPressure ||
                prioritizeV08SUrgency ||
                pureRangedParetoNoMeleeFocusCatalogBoard ||
                pureRangedJitNoMeleeFocusCatalogBoard;
            // A mirrored Abomination fight is a strict pre-Armageddon damage race. Native v0.8's protector role
            // is still the incumbent, but the A19 arm must be allowed to compare attacks and advances instead of
            // filtering every action that leaves Flesh Shield range. Non-mirror fights retain the established
            // protector/ward contract exactly.
            const releaseAbominationMirror =
                this.abominationMirrorRelease &&
                this.deps.unitsHolder
                    .getAllAllies(unit.getTeam())
                    .some((ally) => !ally.isDead() && ally.getName() === "Abomination") &&
                this.deps.unitsHolder
                    .getAllEnemyUnits(unit.getTeam())
                    .some((enemy) => !enemy.isDead() && enemy.getName() === "Abomination");
            const backlineProtectorIntent =
                isV08Search && !releaseAbominationMirror ? buildV08BacklineProtectorIntent(unit, context) : undefined;
            const backlineWardIntent =
                isV08Search && !releaseAbominationMirror ? buildV08BacklineWardIntent(unit, context) : undefined;
            const passiveAudit: ISearchPassiveAuditContext | undefined =
                this.passiveProductiveProbeObserver && passiveIncumbentKind
                    ? {
                          incumbentKind: passiveIncumbentKind,
                          productiveTierRequired: prioritizeProductiveActions,
                          productiveOverrideGate: this.gate,
                          strongerRangedPostureWait,
                          backlineProtectorIntent: backlineProtectorIntent !== undefined,
                          backlineWardIntent: backlineWardIntent !== undefined,
                          circuitOpenAtDecision: this.circuitOpen,
                          circuitWaitArbitration: arbitrateCircuitWait,
                          beforeCounterfactual: (): void => {
                              behaviorElapsedMs ??= performance.now() - t0;
                          },
                          decisionElapsedMs: (): number => {
                              behaviorElapsedMs ??= performance.now() - t0;
                              return behaviorElapsedMs;
                          },
                          capture: (probe): void => {
                              if (pendingPassiveProductiveProbe) {
                                  throw new Error(`Duplicate passive productive probe for ${probe.unitId}`);
                              }
                              pendingPassiveProductiveProbe = { ...probe };
                          },
                      }
                    : undefined;
            let rootBarrelShotBlockers: ReadonlySet<string> | undefined;
            const preservesBacklineIntent = (candidate: Pick<IEnumeratedCandidate, "actions">): boolean =>
                (!backlineProtectorIntent ||
                    (preservesV08BacklineProtectorIntent(backlineProtectorIntent, unit, context, candidate.actions) &&
                        !isV08BacklineProtectorDecisionHardRisk(
                            backlineProtectorIntent,
                            unit,
                            context,
                            candidate.actions,
                        ))) &&
                (!backlineWardIntent ||
                    preservesV08BacklineWardIntent(backlineWardIntent, unit, context, candidate.actions));
            const keepsBacklineIntent = (candidate: Pick<IEnumeratedCandidate, "actions">): boolean =>
                preservesBacklineIntent(candidate) &&
                (!isPureMoveCandidate(candidate) ||
                    ((!backlineProtectorIntent ||
                        isV08BacklineProtectorPureMoveMeaningful(
                            backlineProtectorIntent,
                            unit,
                            context,
                            candidate.actions,
                        )) &&
                        (!backlineWardIntent ||
                            isV08BacklineWardPureMoveMeaningful(
                                backlineWardIntent,
                                unit,
                                context,
                                candidate.actions,
                            ))));
            const enumerationOptions = {
                ...this.caps,
                maxMoveShotComposites: this.moveShotCapForVersion(version),
                includeMountainAttacks: isV08Search,
                includeArtifactBarrelAttackCoverage: isV08Search && this.a19ArtifactBarrelAttackCoverage,
                includeLastFuseCounterTrades: isV08Search && this.a19LastFuseTrades,
                includeLastFusePrimaryTrades: isV08Search && this.a19LastFusePrimaryTrades,
                includeLightningSpinCoverage: isV08Search && this.a19LightningSpinCoverage,
                preserveMeteoriteTargetCoverage: isV08Search && battleMageTargetsEnabled(unit),
                researchRangedShieldSequence: isV08Search && this.researchRangedShieldSequence,
                researchFireBreathValue: isV08Search && this.researchFireBreathValue,
                // v0.8 search rolls out the free Through Shot lines its native policy can take (V08_THROUGH_SHOT_LINE
                // scopes both together, so a seat A/B compares whole seats); older versions keep their exact catalog.
                throughShotFreeAim: isV08Search && throughShotLineEnabled(unit),
                enrichIncumbentMetadata:
                    isV08Search || this.ilPath !== undefined || this.scoredDecisionObserver !== undefined,
                retainMoveCandidateBeforeCap:
                    prioritizeProductiveActions && (backlineProtectorIntent || backlineWardIntent)
                        ? keepsBacklineIntent
                        : undefined,
                preserveMovePostureDiversity:
                    this.scoredDecisionObserver !== undefined ||
                    (isV08TargetPressurePolicy &&
                        v08sHasStrongerRangedOutput &&
                        !prioritizeDominantFinish &&
                        !prioritizeV08SUrgency),
                preferEngagedMeleeAdvance:
                    version === "v0.8" &&
                    deliberateBarrel &&
                    !strikesArtifactBarrel &&
                    (unit.getAttackType() === PBTypes.AttackVals.MELEE ||
                        unit.getAttackType() === PBTypes.AttackVals.MELEE_MAGIC) &&
                    !unit.canFly() &&
                    (process.env[seatEnvName("A19_BARREL_ENGAGEMENT_ADVANCE", unit.getTeam())] ??
                        (this.a19BarrelEngagementAdvance ? "1" : "0")) === "1",
                preserveAttackTargetCoverage:
                    this.scoredDecisionObserver !== undefined || preserveBaselineAttackTargetCoverage,
                researchReserveRapidChargeDifferentTarget:
                    !this.observeOnly && this.rapidChargeReservationVersions.has(version),
            };
            let rejectedIsolatingFastFlyerMove = false;
            const carrierCohesion =
                isV08Search && a19CarrierCohesionHoldsBack(unit.getTeam(), this.deps.fightProperties);
            const keepCandidate = (candidate: IEnumeratedCandidate): boolean => {
                if (candidate.kind === "incumbent") return true;
                if (
                    searchEnv("SEARCH_A19_HEALER_OPENING_COHESION") === "1" &&
                    isV08Search &&
                    rootDecisionContext?.fightProperties &&
                    canWaitOnHourglass(
                        unit,
                        rootDecisionContext.fightProperties,
                        this.deps.unitsHolder.getAllUnits(),
                    ) &&
                    isEarlyUnsupportedHealerDive(unit, this.deps.unitsHolder, currentLap, candidate)
                )
                    return false;
                if (
                    carrierCohesion &&
                    a19IsEarlyIsolatingCarrierMove(unit, this.deps.unitsHolder, currentLap, candidate.actions)
                )
                    return false;
                if (this.challengerKinds && !this.challengerKinds.has(candidate.kind)) return false;
                if (
                    this.fastFlyerCohesion &&
                    isV08Search &&
                    this.horizon >= 18 &&
                    incumbentKind === "wait" &&
                    isEarlyIsolatingFastFlyerWaitMove(unit, this.deps.unitsHolder, currentLap, candidate)
                ) {
                    if (!rejectedIsolatingFastFlyerMove) {
                        rejectedIsolatingFastFlyerMove = true;
                        this.counters.isolatingFastFlyerMoveRejects += 1;
                    }
                    return false;
                }
                // Abomination/Arachna Queen are drafted and deployed as back-line protectors. Native v0.8
                // establishes that intent; every a13 challenger must preserve its ward geometry (or answer an
                // intruder) so rollout search cannot turn the role-aware hold into an unsupported charge.
                if (backlineProtectorIntent && !preservesBacklineIntent(candidate)) return false;
                // The protected ranged/caster stack owns the other half of the same contract: while its output
                // remains live it may shoot, cast, or reposition within the screen, but search cannot promote a
                // melee rush that walks out of the aura the protector is deliberately holding.
                if (backlineWardIntent && !preservesBacklineIntent(candidate)) return false;
                if (
                    prioritizeProductiveActions &&
                    (backlineProtectorIntent || backlineWardIntent) &&
                    !keepsBacklineIntent(candidate)
                ) {
                    return false;
                }
                // Search may compare a strategic wait, but it must never introduce a new Luck Shield or mountain
                // hit. Deployment barrels are the exception: they are one-hit screens, and a shot or advance
                // that they block is otherwise invisible. Retaining candidate zero above still permits a
                // mountain or Luck Shield as a fail-closed fallback.
                if (
                    isV08Search &&
                    (candidate.kind === "mine" || (candidate.kind === "defend" && !deliberateBarrel)) &&
                    !this.keepsArtifactBarrelMine(
                        unit,
                        candidate,
                        this.a19ArtifactBarrelShotProjection
                            ? (rootBarrelShotBlockers ??= friendlyShotBlockingBarrels(
                                  unit.getTeam(),
                                  this.deps.grid,
                                  this.deps.unitsHolder,
                                  this.deps.attackHandler,
                              ))
                            : undefined,
                    )
                ) {
                    return false;
                }
                // Every v0.8 search keeps the enumerator's nearest legal move even when the catalog arm does not
                // enable the broader move experiment. Otherwise a unit with no attack can still choose wait,
                // defend, or a mountain hit while a real reposition is available. SEARCH_INCLUDE_MOVES continues
                // to control the wider, multi-destination move set and all pre-v0.8 behavior.
                if (!this.includeMoves && candidate.kind === "move" && !isV08Search) {
                    return false;
                }
                // Leaving cover intact must be executable: the ordinary active-only filter would otherwise
                // discard both no-touch options before the barrel comparison reaches its fixed shortlist.
                return (
                    deliberateBarrel ||
                    !this.activeChallengers ||
                    (candidate.kind !== "wait" && candidate.kind !== "defend")
                );
            };
            const enumeratedCandidates = enumerateCandidates(unit, context, incumbent, enumerationOptions).candidates;
            let candidates = enumeratedCandidates.filter(keepCandidate);
            const urgentMoveShotFallback =
                prioritizeV08SUrgency &&
                !this.observeOnly &&
                isPureMoveCandidate({ actions: incumbent }) &&
                !candidates.some((candidate) => isPositiveV08UrgentDamageCandidate(unit, candidate))
                    ? this.firstEngineValidV08UrgentDamageCandidate(
                          unit,
                          enumerateCandidates(unit, context, incumbent, {
                              ...enumerationOptions,
                              maxMoveShotComposites: 2,
                              discoverMoveShotTargetsAfterMove: true,
                          }).candidates.filter(
                              (candidate) =>
                                  keepCandidate(candidate) &&
                                  candidate.kind === "shot" &&
                                  candidate.actions.some((action) => action.type === "move_unit"),
                          ),
                          seedBase,
                      )
                    : undefined;
            if (urgentMoveShotFallback) {
                // A13 normally seals move-shot exploration off. The lap-9 finisher opens only this private,
                // top-two discovery path when the bounded catalog contains no positive direct action and the
                // incumbent is a plain move. The selected composite is engine-probed and bypasses rollouts;
                // none of the extra candidates can leak into ordinary search or earlier-lap behavior.
                this.counters.decisions += 1;
                this.counters.msTotal += performance.now() - t0;
                if (urgentMoveShotFallback.actions !== incumbent) {
                    this.counters.overrides += 1;
                    bump(this.counters.overridesByIncumbentKind, incumbentKind);
                    bump(this.counters.overridesToKind, urgentMoveShotFallback.kind);
                }
                return urgentMoveShotFallback.actions;
            }
            const stationaryFinishMountain =
                (prioritizeV08SUrgency || guardDominantPreUrgentSoloMountainRetreat) &&
                isPureMoveCandidate({ actions: incumbent }) &&
                !isEnemyClosingPureMove(unit, this.deps.unitsHolder, { actions: incumbent })
                    ? enumeratedCandidates.find((candidate) => isStationaryMountainCandidate(unit, candidate))
                    : undefined;
            if (stationaryFinishMountain && !this.observeOnly) {
                // The normal move cap is ranked by base-cell Manhattan distance. That is a useful broad search
                // heuristic but cannot prove strict footprint progress for a LARGE unit around BLOCK_CENTER.
                // The same bounded intervention starts one lap earlier only for a dominant melee-only stack
                // facing the final enemy: letting a blocked stack retreat on lap 8 makes the universal lap-9
                // closer return to the exact prior cell. This private pass removes only the move cap; no extra
                // candidate leaks into rollout search, and the engine probe below still selects at most one action.
                const terminalFallbackCandidates = enumerateCandidates(unit, context, incumbent, {
                    ...enumerationOptions,
                    maxMoveDestinations: 0,
                }).candidates.filter(keepCandidate);
                const fallback = this.firstEngineValidLateStationaryMountainCandidate(
                    unit,
                    terminalFallbackCandidates,
                    stationaryFinishMountain,
                    seedBase,
                );
                if (fallback) {
                    this.counters.decisions += 1;
                    this.counters.msTotal += performance.now() - t0;
                    if (fallback.actions !== incumbent) {
                        this.counters.overrides += 1;
                        bump(this.counters.overridesByIncumbentKind, incumbentKind);
                        bump(this.counters.overridesToKind, fallback.kind);
                    }
                    return fallback.actions;
                }
            }
            // Movement applies the role gate before its generic top-K cap, so the normal bounded catalog keeps
            // the nearest meaningful route instead of capping to screen jitter or a screen-breaking route.
            // A semantic candidate can still be rejected by the real action engine. Probe the bounded catalog
            // once before deciding whether it is complete; only when no force-tier action actually executes do
            // we make one private uncapped pass. The first engine-valid recovery alone enters search, so this
            // cannot broaden rollouts or affect a hard-passive decision whose bounded catalog was actionable.
            let boundedProductiveFallback: IEnumeratedCandidate | undefined;
            let expandedProductiveFallback: IEnumeratedCandidate | undefined;
            if (prioritizeProductiveActions && !this.observeOnly) {
                boundedProductiveFallback = this.firstEngineValidProductiveCandidate(
                    unit,
                    candidates,
                    seedBase,
                    prioritizeDominantFinish,
                    prioritizeV08STargetPressure,
                    prioritizeV08SUrgency,
                    true,
                );
                if (!boundedProductiveFallback && prioritizeProductiveActions) {
                    this.counters.passiveCatalogExpansions += 1;
                    const expandedCandidates = enumerateCandidates(unit, context, incumbent, {
                        maxMoveShotComposites: this.moveShotCapForVersion(version),
                        includeMountainAttacks: isV08Search,
                        includeArtifactBarrelAttackCoverage: isV08Search && this.a19ArtifactBarrelAttackCoverage,
                        includeLastFuseCounterTrades: isV08Search && this.a19LastFuseTrades,
                        includeLastFusePrimaryTrades: isV08Search && this.a19LastFusePrimaryTrades,
                        includeLightningSpinCoverage: isV08Search && this.a19LightningSpinCoverage,
                        preserveMeteoriteTargetCoverage: isV08Search && battleMageTargetsEnabled(unit),
                        researchRangedShieldSequence: isV08Search && this.researchRangedShieldSequence,
                        researchFireBreathValue: isV08Search && this.researchFireBreathValue,
                        enrichIncumbentMetadata:
                            isV08Search || this.ilPath !== undefined || this.scoredDecisionObserver !== undefined,
                        preserveMovePostureDiversity:
                            this.scoredDecisionObserver !== undefined ||
                            (isV08TargetPressurePolicy &&
                                v08sHasStrongerRangedOutput &&
                                !prioritizeDominantFinish &&
                                !prioritizeV08SUrgency),
                        preserveAttackTargetCoverage:
                            this.scoredDecisionObserver !== undefined || preserveBaselineAttackTargetCoverage,
                    }).candidates.filter(keepCandidate);
                    expandedProductiveFallback = this.firstEngineValidProductiveCandidate(
                        unit,
                        expandedCandidates,
                        seedBase,
                        prioritizeDominantFinish,
                        prioritizeV08STargetPressure,
                        prioritizeV08SUrgency,
                        true,
                    );
                    if (expandedProductiveFallback) {
                        this.counters.passiveCatalogExpansionRecoveries += 1;
                        candidates = [...candidates, expandedProductiveFallback];
                    }
                }
            }
            if (arbitrateCircuitWait) {
                // Every circuit-open A13 wait receives the same complete, finite operation-bounded comparison.
                // The wall-clock circuit still fails closed for every unbounded/profile-deadline decision.
                this.counters.decisions += 1;
                return this.search(
                    unit,
                    candidates,
                    incumbent,
                    seedBase,
                    t0,
                    false,
                    boundedProductiveFallback,
                    prioritizeDominantFinish,
                    aggressiveWaitComparison,
                    prioritizeV08STargetPressure,
                    prioritizeV08SUrgency,
                    passiveAudit,
                    "operation_bounded",
                    version,
                );
            }
            if (auditCircuitPassiveReturn) {
                // The original live path returned the incumbent at the pre-enumeration circuit check above.
                // Diagnostic mode reaches only far enough to build the same bounded catalog and score its
                // counterfactual; it must return here before any JIT/focus/deadline intervention can alter play.
                this.counters.circuitSkipped += 1;
                const counterfactual = this.scorePassiveCounterfactual(
                    passiveAudit,
                    unit,
                    candidates,
                    seedBase,
                    prioritizeProductiveActions,
                    prioritizeDominantFinish,
                    prioritizeV08STargetPressure,
                    prioritizeV08SUrgency,
                    version,
                );
                this.capturePassiveProductiveProbe(
                    passiveAudit,
                    unit,
                    incumbent,
                    "circuit_fallback",
                    counterfactual?.candidates ?? [],
                    counterfactual?.means ?? [],
                );
                return incumbent;
            }
            if (mixedSupportedParetoFunnelProbe?.failedStage === null) {
                if (pureRangedParetoNoMeleeFocusCatalogBoard) {
                    this.counters.mixedSupportedParetoNoMeleeFocusFunnelCumulative.catalog_expansion += 1;
                }
            }
            // The normal capped catalog remains untouched if a terminal intervention finds no engine-valid shot.
            // Private target-coverage re-enumeration prevents the No Melee target from disappearing behind the
            // generic shot cap, but none of its extra candidates can leak into the fallback search.
            const terminalCandidateSource =
                pureRangedDirectInterventionBoard && !preserveBaselineAttackTargetCoverage
                    ? enumerateCandidates(unit, context, incumbent, {
                          ...enumerationOptions,
                          preserveAttackTargetCoverage: true,
                      }).candidates.filter(keepCandidate)
                    : candidates;
            const mixedSupportedParetoFocusCandidates =
                mixedSupportedParetoFunnelProbe?.failedStage === null && pureRangedParetoNoMeleeFocusCatalogBoard
                    ? rankPureRangedParetoNoMeleeFocusCandidates(
                          unit,
                          this.deps.unitsHolder,
                          candidates,
                          this.pureRangedTerminalState,
                          currentLap,
                          this.pureRangedParetoNoMeleeFocusDamageFloor,
                          this.pureRangedParetoNoMeleeFocusScope,
                      )
                    : undefined;
            if (mixedSupportedParetoFocusCandidates?.length) {
                this.counters.mixedSupportedParetoNoMeleeFocusFunnelCumulative.exact_pareto_proposal += 1;
            }
            if (
                pureRangedJitNoMeleeFocusSeat &&
                pureRangedJitNoMeleeFocusCatalogBoard &&
                !this.circuitOpen &&
                !this.observeOnly
            ) {
                const focusCandidates = rankPureRangedJitNoMeleeFocusCandidates(
                    unit,
                    this.deps.unitsHolder,
                    candidates,
                    this.pureRangedTerminalState,
                    currentLap,
                );
                const incumbentLockProposal = focusCandidates.find((candidate) => candidate.incumbentLocked);
                const redirectProposal = focusCandidates.find((candidate) => !candidate.incumbentLocked);
                if (incumbentLockProposal) {
                    this.counters.pureRangedJitNoMeleeFocusIncumbentLockProposals += 1;
                }
                if (redirectProposal) {
                    const proposal = redirectProposal;
                    this.counters.pureRangedJitNoMeleeFocusProposals += 1;
                    if (proposal.immediateKill) this.counters.pureRangedJitNoMeleeFocusImmediateKillProposals += 1;
                    if (proposal.deadlineSlack < 0) {
                        this.counters.pureRangedJitNoMeleeFocusNegativeSlackProposals += 1;
                    } else if (proposal.deadlineSlack === 0) {
                        this.counters.pureRangedJitNoMeleeFocusExactSlackProposals += 1;
                    } else if (proposal.deadlineSlack === 1) {
                        this.counters.pureRangedJitNoMeleeFocusOneBufferProposals += 1;
                    }
                    bump(this.counters.pureRangedJitNoMeleeFocusProposalsByActorName, unit.getName());
                    bump(this.counters.pureRangedJitNoMeleeFocusProposalsByTargetName, proposal.noMeleeTargetName);
                    bump(this.counters.pureRangedJitNoMeleeFocusProposalsByLap, String(currentLap));
                }
                let focusCandidate: IEnumeratedCandidate | undefined;
                let focusProbeCompleted = true;
                try {
                    focusCandidate = this.firstEngineValidCandidate(
                        unit,
                        focusCandidates.map(({ candidate }) => candidate),
                        seedBase,
                        this.effectiveDecisionDeadlineMs() === null ? null : t0 + this.effectiveDecisionDeadlineMs()!,
                    );
                } catch (error) {
                    if (!(error instanceof SearchDecisionDeadlineExceeded)) throw error;
                    focusProbeCompleted = false;
                }
                const focus = focusCandidates.find(({ candidate }) => candidate === focusCandidate);
                if (focusCandidate && focus) {
                    this.counters.pureRangedJitNoMeleeFocusSelections += 1;
                    if (focus.activeEndlessQuiver) {
                        this.counters.pureRangedJitNoMeleeFocusEndlessQuiverSelections += 1;
                    } else {
                        this.counters.pureRangedJitNoMeleeFocusFiniteAmmoSelections += 1;
                    }
                    if (focus.deadlineSlack < 0) {
                        this.counters.pureRangedJitNoMeleeFocusNegativeSlackSelections += 1;
                    } else if (focus.deadlineSlack === 0) {
                        this.counters.pureRangedJitNoMeleeFocusExactSlackSelections += 1;
                    } else if (focus.deadlineSlack === 1) {
                        this.counters.pureRangedJitNoMeleeFocusOneBufferSelections += 1;
                    }
                    this.counters.pureRangedJitNoMeleeFocusMinimumDeadlineSlack = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumDeadlineSlack,
                        focus.deadlineSlack,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMaximumDeadlineSlack = Math.max(
                        this.counters.pureRangedJitNoMeleeFocusMaximumDeadlineSlack,
                        focus.deadlineSlack,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations,
                        focus.estimatedRequiredActivations,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations = Math.max(
                        this.counters.pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations,
                        focus.estimatedRequiredActivations,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound,
                        focus.availableFullDamageActivationsUpperBound,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound = Math.max(
                        this.counters.pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound,
                        focus.availableFullDamageActivationsUpperBound,
                    );
                }
                if (focusCandidate && focus?.incumbentLocked) {
                    this.counters.decisions += 1;
                    this.counters.pureRangedJitNoMeleeFocusIncumbentLocks += 1;
                    bump(this.counters.pureRangedJitNoMeleeFocusLocksByActorName, unit.getName());
                    bump(this.counters.pureRangedJitNoMeleeFocusLocksByTargetName, focus.noMeleeTargetName);
                    bump(this.counters.pureRangedJitNoMeleeFocusLocksByLap, String(currentLap));
                    bump(this.counters.pureRangedJitNoMeleeFocusLocksBySlack, String(focus.deadlineSlack));
                    this.counters.msTotal += performance.now() - t0;
                    // Keep the caller's exact action-array identity. Candidate-zero metadata is enriched only for
                    // engine validation and must never make a lock look like an override.
                    return incumbent;
                }
                if (focusCandidate && focus) {
                    this.counters.decisions += 1;
                    this.counters.pureRangedJitNoMeleeFocusValidOverrides += 1;
                    if (focus.immediateKill) {
                        this.counters.pureRangedJitNoMeleeFocusImmediateKillValidOverrides += 1;
                    }
                    if (focus.deadlineSlack < 0) {
                        this.counters.pureRangedJitNoMeleeFocusNegativeSlackValidOverrides += 1;
                    } else if (focus.deadlineSlack === 0) {
                        this.counters.pureRangedJitNoMeleeFocusExactSlackValidOverrides += 1;
                    } else if (focus.deadlineSlack === 1) {
                        this.counters.pureRangedJitNoMeleeFocusOneBufferValidOverrides += 1;
                    }
                    this.counters.pureRangedJitNoMeleeFocusExpectedDamage += focus.expectedNoMeleeDamage;
                    this.counters.pureRangedJitNoMeleeFocusEnemyDamageDelta += focus.expectedEnemyDamageDelta;
                    this.counters.pureRangedJitNoMeleeFocusNetDamageDelta += focus.expectedNetDamageDelta;
                    this.counters.pureRangedJitNoMeleeFocusMinimumDamageRatio = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumDamageRatio,
                        focus.minimumDamageRatio,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio,
                        focus.enemyDamageRatio,
                    );
                    this.counters.pureRangedJitNoMeleeFocusMinimumNetDamageRatio = Math.min(
                        this.counters.pureRangedJitNoMeleeFocusMinimumNetDamageRatio,
                        focus.netDamageRatio,
                    );
                    if (
                        focus.enemyDamageRatio < PURE_RANGED_JIT_NO_MELEE_FOCUS_DAMAGE_FLOOR ||
                        focus.netDamageRatio < PURE_RANGED_JIT_NO_MELEE_FOCUS_DAMAGE_FLOOR
                    ) {
                        this.counters.pureRangedJitNoMeleeFocusBelowFloorViolations += 1;
                    }
                    if (focus.expectedKillDelta < 0) {
                        this.counters.pureRangedJitNoMeleeFocusExpectedKillRegressionViolations += 1;
                    }
                    if (focus.friendlyFireDamageDelta > 0) {
                        this.counters.pureRangedJitNoMeleeFocusFriendlyFireRegressionViolations += 1;
                    }
                    if (
                        focusCandidate.features.spendsRangeShot !== 1 ||
                        focusCandidate.actions.filter((action) => action.type === "range_attack").length !== 1 ||
                        focusCandidate.actions.some(
                            (action) => action.type !== "select_attack_type" && action.type !== "range_attack",
                        )
                    ) {
                        this.counters.pureRangedJitNoMeleeFocusNonSingleActivationViolations += 1;
                    }
                    bump(this.counters.pureRangedJitNoMeleeFocusOverridesByActorName, unit.getName());
                    bump(this.counters.pureRangedJitNoMeleeFocusOverridesByTargetName, focus.noMeleeTargetName);
                    bump(this.counters.pureRangedJitNoMeleeFocusOverridesByLap, String(currentLap));
                    this.counters.msTotal += performance.now() - t0;
                    if (focusCandidate.actions !== incumbent) {
                        this.counters.overrides += 1;
                        bump(this.counters.overridesByIncumbentKind, incumbentKind);
                        bump(this.counters.overridesToKind, focusCandidate.kind);
                    }
                    return focusCandidate.actions;
                }
                if (!focusCandidate && incumbentLockProposal && focusProbeCompleted) {
                    this.counters.pureRangedJitNoMeleeFocusRejectedLockProbes += 1;
                }
                if (!focusCandidate && redirectProposal && focusProbeCompleted) {
                    this.counters.pureRangedJitNoMeleeFocusRejectedProbes += 1;
                }
            }
            if (
                pureRangedParetoNoMeleeFocusSeat &&
                pureRangedParetoNoMeleeFocusCatalogBoard &&
                !this.circuitOpen &&
                !this.observeOnly
            ) {
                const focusCandidates =
                    mixedSupportedParetoFocusCandidates ??
                    rankPureRangedParetoNoMeleeFocusCandidates(
                        unit,
                        this.deps.unitsHolder,
                        candidates,
                        this.pureRangedTerminalState,
                        currentLap,
                        this.pureRangedParetoNoMeleeFocusDamageFloor,
                        this.pureRangedParetoNoMeleeFocusScope,
                    );
                const proposalDecisionOrdinal = this.counters.decisions;
                if (focusCandidates.length) {
                    const proposal = focusCandidates[0];
                    this.counters.pureRangedParetoNoMeleeFocusProposals += 1;
                    if (proposal.minimumDamageRatio >= 1) {
                        this.counters.pureRangedParetoNoMeleeFocusStrictProposals += 1;
                    } else {
                        this.counters.pureRangedParetoNoMeleeFocusRelaxedOnlyProposals += 1;
                    }
                    bump(this.counters.pureRangedParetoNoMeleeFocusProposalsByActorAbility, proposal.actorAbility);
                    bump(this.counters.pureRangedParetoNoMeleeFocusProposalsByActorName, unit.getName());
                }
                let focusCandidate: IEnumeratedCandidate | undefined;
                let focusProbeCompleted = true;
                try {
                    focusCandidate = this.firstEngineValidCandidate(
                        unit,
                        focusCandidates.map(({ candidate }) => candidate),
                        seedBase,
                        this.effectiveDecisionDeadlineMs() === null ? null : t0 + this.effectiveDecisionDeadlineMs()!,
                    );
                } catch (error) {
                    if (!(error instanceof SearchDecisionDeadlineExceeded)) throw error;
                    // Preserve ordinary a13 deadline/fallback accounting and selection semantics. The normal
                    // search below will observe the same expired deadline and use its established fallback path.
                    focusProbeCompleted = false;
                }
                const focus = focusCandidates.find(({ candidate }) => candidate === focusCandidate);
                const proposal = focusCandidates[0];
                if (proposal && this.pureRangedParetoNoMeleeFocusScope === "mixed_supported" && this.auditPath) {
                    const auditedProposal = focus ?? proposal;
                    const incumbentCandidate = candidates[0];
                    const incumbentTarget = incumbentCandidate.targetId
                        ? this.deps.unitsHolder.getAllUnits().get(incumbentCandidate.targetId)
                        : undefined;
                    const proposedTarget = this.deps.unitsHolder.getAllUnits().get(auditedProposal.noMeleeTargetId);
                    this.turnRows.push(
                        JSON.stringify({
                            schema: MIXED_SUPPORTED_PARETO_AUDIT_SCHEMA,
                            t: "pareto_focus",
                            seed: this.match.seed,
                            green: this.match.greenVersion,
                            red: this.match.redVersion,
                            side: unit.getTeam() === PBTypes.TeamVals.LEFT ? "green" : "red",
                            unitId: unit.getId(),
                            decisionOrdinal: proposalDecisionOrdinal,
                            lap: currentLap,
                            scope: this.pureRangedParetoNoMeleeFocusScope,
                            status: focus
                                ? "valid_override"
                                : focusProbeCompleted
                                  ? "rejected_probe"
                                  : "deadline_fallback",
                            actor: {
                                name: unit.getName(),
                                ability: auditedProposal.actorAbility,
                            },
                            support: auditedProposal.support,
                            proposalCount: focusCandidates.length,
                            incumbent: {
                                targetId: incumbentCandidate.targetId ?? null,
                                targetName: incumbentTarget?.getName() ?? null,
                                actions: incumbentCandidate.actions,
                                expectedKill: incumbentCandidate.features.expectedKill,
                                expectedNetDamage: incumbentCandidate.features.expectedDamage,
                                enemyDamage: incumbentCandidate.shotFeatures?.enemyDamage ?? null,
                                friendlyFireDamage: incumbentCandidate.shotFeatures?.friendlyFireDamage ?? null,
                                primaryTargetDamage: incumbentCandidate.shotFeatures?.primaryTargetDamage ?? null,
                                aimTargetDamage: incumbentCandidate.shotFeatures?.aimTargetDamage ?? null,
                            },
                            proposal: {
                                targetId: auditedProposal.noMeleeTargetId,
                                targetName: proposedTarget?.getName() ?? null,
                                actions: auditedProposal.candidate.actions,
                                expectedKill: auditedProposal.candidate.features.expectedKill,
                                expectedNetDamage: auditedProposal.candidate.features.expectedDamage,
                                enemyDamage: auditedProposal.candidate.shotFeatures?.enemyDamage ?? null,
                                friendlyFireDamage: auditedProposal.candidate.shotFeatures?.friendlyFireDamage ?? null,
                                primaryTargetDamage:
                                    auditedProposal.candidate.shotFeatures?.primaryTargetDamage ?? null,
                                aimTargetDamage: auditedProposal.candidate.shotFeatures?.aimTargetDamage ?? null,
                                expectedNoMeleeDamage: auditedProposal.expectedNoMeleeDamage,
                                expectedEnemyDamageDelta: auditedProposal.expectedEnemyDamageDelta,
                                expectedNetDamageDelta: auditedProposal.expectedNetDamageDelta,
                                enemyDamageRatio: auditedProposal.enemyDamageRatio,
                                netDamageRatio: auditedProposal.netDamageRatio,
                                minimumDamageRatio: auditedProposal.minimumDamageRatio,
                            },
                        }),
                    );
                }
                if (focusCandidate && focus) {
                    this.counters.decisions += 1;
                    this.counters.pureRangedParetoNoMeleeFocusValidOverrides += 1;
                    if (mixedSupportedParetoFocusCandidates) {
                        this.counters.mixedSupportedParetoNoMeleeFocusFunnelCumulative.valid_override += 1;
                    }
                    this.counters.pureRangedParetoNoMeleeFocusExpectedDamage += focus.expectedNoMeleeDamage;
                    if (focus.minimumDamageRatio < 1) {
                        this.counters.pureRangedParetoNoMeleeFocusRelaxedOnlyValidOverrides += 1;
                    }
                    this.counters.pureRangedParetoNoMeleeFocusEnemyDamageDelta += focus.expectedEnemyDamageDelta;
                    this.counters.pureRangedParetoNoMeleeFocusNetDamageDelta += focus.expectedNetDamageDelta;
                    this.counters.pureRangedParetoNoMeleeFocusMinimumDamageRatio = Math.min(
                        this.counters.pureRangedParetoNoMeleeFocusMinimumDamageRatio,
                        focus.minimumDamageRatio,
                    );
                    this.counters.pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio = Math.min(
                        this.counters.pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio,
                        focus.enemyDamageRatio,
                    );
                    this.counters.pureRangedParetoNoMeleeFocusMinimumNetDamageRatio = Math.min(
                        this.counters.pureRangedParetoNoMeleeFocusMinimumNetDamageRatio,
                        focus.netDamageRatio,
                    );
                    if (
                        focus.enemyDamageRatio < this.pureRangedParetoNoMeleeFocusDamageFloor ||
                        focus.netDamageRatio < this.pureRangedParetoNoMeleeFocusDamageFloor
                    ) {
                        this.counters.pureRangedParetoNoMeleeFocusBelowFloorViolations += 1;
                    }
                    bump(this.counters.pureRangedParetoNoMeleeFocusOverridesByActorAbility, focus.actorAbility);
                    bump(this.counters.pureRangedParetoNoMeleeFocusOverridesByActorName, unit.getName());
                    this.counters.msTotal += performance.now() - t0;
                    if (focusCandidate.actions !== incumbent) {
                        this.counters.overrides += 1;
                        bump(this.counters.overridesByIncumbentKind, incumbentKind);
                        bump(this.counters.overridesToKind, focusCandidate.kind);
                    }
                    return focusCandidate.actions;
                }
                if (focusCandidates.length && focusProbeCompleted) {
                    this.counters.pureRangedParetoNoMeleeFocusRejectedProbes += 1;
                }
            }
            if (pureRangedDeadlineFinisherBoard && !this.observeOnly) {
                const deadlineCandidates = rankPureRangedDeadlineFinisherCandidates(
                    unit,
                    this.deps.unitsHolder,
                    terminalCandidateSource,
                    this.pureRangedTerminalState,
                    currentLap,
                );
                const deadlineCandidate = this.firstEngineValidCandidate(unit, deadlineCandidates, seedBase);
                if (deadlineCandidate) {
                    this.counters.decisions += 1;
                    this.counters.pureRangedDeadlineFinisherDecisions += 1;
                    this.counters.pureRangedDeadlineFinisherPrimaryDamage +=
                        deadlineCandidate.shotFeatures?.primaryTargetDamage ?? 0;
                    if (
                        this.counters.pureRangedDeadlineFinisherStartLap === 0 ||
                        currentLap < this.counters.pureRangedDeadlineFinisherStartLap
                    ) {
                        this.counters.pureRangedDeadlineFinisherStartLap = currentLap;
                    }
                    this.counters.msTotal += performance.now() - t0;
                    if (deadlineCandidate.actions !== incumbent) {
                        this.counters.overrides += 1;
                        this.counters.pureRangedDeadlineFinisherOverrides += 1;
                        bump(this.counters.overridesByIncumbentKind, incumbentKind);
                        bump(this.counters.overridesToKind, deadlineCandidate.kind);
                    }
                    return deadlineCandidate.actions;
                }
            }
            if (pureRangedNoMeleePressureBoard && !this.observeOnly) {
                const pressureCandidates = rankPureRangedNoMeleePressureCandidates(
                    unit,
                    this.deps.unitsHolder,
                    terminalCandidateSource,
                    this.pureRangedTerminalState,
                );
                const pressureCandidate = this.firstEngineValidCandidate(unit, pressureCandidates, seedBase);
                if (pressureCandidate) {
                    this.counters.decisions += 1;
                    this.counters.msTotal += performance.now() - t0;
                    if (pressureCandidate.actions !== incumbent) {
                        this.counters.overrides += 1;
                        bump(this.counters.overridesByIncumbentKind, incumbentKind);
                        bump(this.counters.overridesToKind, pressureCandidate.kind);
                    }
                    return pressureCandidate.actions;
                }
            }
            // Prepare a bounded, deterministic fallback before an expensive rollout can exhaust its deadline.
            // The probe uses the real engine and full battle snapshot/restore, so "productive" means the action
            // actually completes rather than merely passing the enumerator's legality mirror. A circuit-open
            // decision also probes here because it intentionally skips the expensive comparison below.
            const productiveFallback =
                prioritizeProductiveActions && !this.observeOnly
                    ? (expandedProductiveFallback ?? boundedProductiveFallback)
                    : useProductiveFallback && (this.decisionDeadlineMs !== null || this.circuitOpen)
                      ? this.firstEngineValidProductiveCandidate(
                            unit,
                            candidates,
                            seedBase,
                            prioritizeDominantFinish,
                            prioritizeV08STargetPressure,
                            prioritizeV08SUrgency,
                            false,
                        )
                      : undefined;
            if (this.circuitOpen) {
                this.counters.circuitSkipped += 1;
                this.counters.msTotal += passiveAudit?.decisionElapsedMs() ?? performance.now() - t0;
                if (isDominantFinishCombatReplacement(prioritizeDominantFinish, productiveFallback, incumbent)) {
                    this.counters.dominantFinishCombatFallbacks += 1;
                }
                const fallbackActions = productiveFallback?.actions ?? incumbent;
                const counterfactual = this.scorePassiveCounterfactual(
                    passiveAudit,
                    unit,
                    candidates,
                    seedBase,
                    prioritizeProductiveActions,
                    prioritizeDominantFinish,
                    prioritizeV08STargetPressure,
                    prioritizeV08SUrgency,
                    version,
                );
                this.capturePassiveProductiveProbe(
                    passiveAudit,
                    unit,
                    fallbackActions,
                    "circuit_fallback",
                    counterfactual?.candidates ?? [],
                    counterfactual?.means ?? [],
                    productiveFallback,
                );
                return fallbackActions;
            }
            // A hard passive with exactly one engine-valid force-tier alternative has no search decision left:
            // the lexicographic gate below must select that action regardless of rollout value. Returning the
            // already-probed action avoids spending the deadline on an inevitable screen-preserving move and
            // materially lowers protector decision latency without changing candidate identity or posture.
            if (
                prioritizeProductiveActions &&
                productiveFallback &&
                candidates.filter(isForceTierProductiveCandidate).length === 1 &&
                !(
                    this.a19LastFusePrimaryTrades &&
                    candidates.some(
                        (candidate) =>
                            candidate.lastFuseCounterTradeReserved && !isForceTierProductiveCandidate(candidate),
                    )
                )
            ) {
                this.counters.decisions += 1;
                this.counters.singleForceTierFastPaths += 1;
                this.counters.msTotal += passiveAudit?.decisionElapsedMs() ?? performance.now() - t0;
                if (productiveFallback.actions !== incumbent) {
                    this.counters.overrides += 1;
                    bump(this.counters.overridesByIncumbentKind, incumbentKind);
                    bump(this.counters.overridesToKind, productiveFallback.kind);
                }
                this.capturePassiveProductiveProbe(
                    passiveAudit,
                    unit,
                    productiveFallback.actions,
                    "single_force_tier",
                    [],
                    [],
                    productiveFallback,
                );
                return productiveFallback.actions;
            }
            this.counters.decisions += 1;
            if (this.mode === "ablation") {
                return this.ablate(unit, candidates, incumbent, seedBase, t0);
            }
            if (candidates.length <= 1) {
                this.counters.singleCandidate += 1;
                const fallbackActions = productiveFallback?.actions ?? incumbent;
                this.capturePassiveProductiveProbe(
                    passiveAudit,
                    unit,
                    fallbackActions,
                    "single_candidate",
                    [],
                    [],
                    productiveFallback,
                );
                return fallbackActions;
            }
            return this.search(
                unit,
                candidates,
                incumbent,
                seedBase,
                t0,
                prioritizeProductiveActions,
                productiveFallback,
                prioritizeDominantFinish,
                aggressiveWaitComparison,
                prioritizeV08STargetPressure,
                prioritizeV08SUrgency,
                passiveAudit,
                operationBoundedWaitComparison ? "operation_bounded" : "profile",
                version,
            );
        } finally {
            if (
                !this.match.offlineDeterministicWork &&
                this.circuitBreakerMs !== null &&
                (behaviorElapsedMs ?? performance.now() - t0) > this.circuitBreakerMs
            ) {
                if (this.adaptiveBudget) {
                    this.degradedRemaining = SearchDriver.DEGRADED_DECISIONS;
                } else {
                    this.circuitOpen = true;
                }
            } else if (this.isDegraded() && !this.match.offlineDeterministicWork) {
                this.degradedRemaining -= 1;
            }
            const cleanupErrors: unknown[] = [];
            try {
                // Rollouts can construct simulated units. Restore their UUID allocations along with the live
                // combat RNG so worker assignment cannot influence later live SearchDriver seeds.
                restoreDeterministicRandomState(savedRandomState);
            } catch (error) {
                cleanupErrors.push(error);
            }
            try {
                this.deps.setActiveUnitId(savedActive);
            } catch (error) {
                cleanupErrors.push(error);
            }
            this.finishedSim = false;
            this.finishedWinningTeam = null;
            this.rolloutEnemyTeam = null;
            if (cleanupErrors.length) throw new SearchRollbackError(cleanupErrors);
            if (pendingPassiveProductiveProbe) {
                this.passiveProductiveProbeObserver?.({ ...pendingPassiveProductiveProbe });
            }
        }
    }
    /** Flush the per-game audit summary (one JSONL line + any buffered per-turn rows) and the datasets. */
    public onMatchEnd(winner?: string, endReason?: string): void {
        if (this.ilPath) {
            if (winner !== "green" && winner !== "red" && winner !== "draw") {
                throw new Error("SEARCH_IL_DATASET requires a valid match winner");
            }
            if (endReason !== "elimination" && endReason !== "turn_cap" && endReason !== "stuck") {
                throw new Error("SEARCH_IL_DATASET requires a valid match end reason");
            }
            const c = this.counters;
            const footer = JSON.stringify({
                t: IL_GAME_ROW_TYPE,
                v: IL_DATASET_VERSION,
                runFingerprint: this.ilRunFingerprint!,
                featureFingerprints: IL_FEATURE_FINGERPRINTS,
                cohort: this.ilCohort!,
                seed: this.match.seed!,
                green: this.match.greenVersion!,
                red: this.match.redVersion!,
                winner,
                endReason,
                rows: this.ilRows.length,
                decisions: c.decisions,
                searched: c.searched,
                singleCandidate: c.singleCandidate,
                deadlineFallbacks: c.deadlineFallbacks,
                circuitOpened: this.circuitOpen ? 1 : 0,
                circuitSkipped: c.circuitSkipped,
                cfg: this.ilConfig(),
            });
            appendFileSync(this.ilPath, `${[...this.ilRows, footer].join("\n")}\n`);
            this.ilRows.length = 0;
        }
        if (this.datasetPath && this.datasetRows.length) {
            try {
                appendFileSync(this.datasetPath, `${this.datasetRows.join("\n")}\n`);
            } catch {
                /* best-effort dump */
            }
            this.datasetRows.length = 0;
        }
        if (!this.enabled || !this.auditPath) {
            return;
        }
        const c = this.counters;
        const mixedSupportedParetoNoMeleeFocusFunnelFailures = emptyMixedSupportedParetoNoMeleeFocusFunnel();
        let mixedSupportedParetoPreviousStage = c.mixedSupportedParetoNoMeleeFocusFunnelOpportunities;
        for (const stage of MIXED_SUPPORTED_PARETO_NO_MELEE_FOCUS_FUNNEL_STAGES) {
            const cumulative = c.mixedSupportedParetoNoMeleeFocusFunnelCumulative[stage];
            mixedSupportedParetoNoMeleeFocusFunnelFailures[stage] = mixedSupportedParetoPreviousStage - cumulative;
            mixedSupportedParetoPreviousStage = cumulative;
        }
        const summary = {
            t: "game",
            mode: this.mode,
            seed: this.match.seed,
            green: this.match.greenVersion,
            red: this.match.redVersion,
            winner,
            endReason,
            gate: this.gate,
            horizon: this.mode === "oracle" ? "lap" : this.horizon,
            ...(this.researchHorizon === null
                ? {}
                : {
                      researchHorizon: this.researchHorizon,
                      researchHorizonVersions: [...this.researchHorizonVersions],
                      ...(this.researchHorizonMinRangedTypes === null
                          ? {}
                          : {
                                researchHorizonMinRangedTypes: this.researchHorizonMinRangedTypes,
                                researchHorizonEligibleTeams: [...(this.researchHorizonEligibleTeams ?? [])],
                            }),
                  }),
            ...(this.researchShortlist === null
                ? {}
                : {
                      researchShortlist: this.researchShortlist,
                      researchShortlistVersions: [...this.researchShortlistVersions],
                  }),
            rollouts: this.rollouts,
            leaf: this.learnedV2 ? "learned_v2" : this.learned ? "learned" : "material",
            aggressiveV08: this.aggressiveV08,
            maxMoveShotComposites: this.maxMoveShotComposites,
            moveShotVersions: [...this.moveShotVersions],
            ...(this.oppModel ? { oppModel: this.oppModel.version } : {}),
            decisions: c.decisions,
            searched: c.searched,
            overrides: c.overrides,
            ...(this.observeOnly
                ? {
                      observeOnly: true,
                      shadowRecommendations: c.shadowRecommendations,
                      incumbentKinds: this.incumbentKinds ? [...this.incumbentKinds] : null,
                      challengerKinds: this.challengerKinds ? [...this.challengerKinds] : null,
                      validationRollouts: this.validationRollouts,
                  }
                : {}),
            illegalIncumbent: c.illegalIncumbent,
            singleCandidate: c.singleCandidate,
            candidatesTotal: c.candidatesTotal,
            scoredCandidatesTotal: c.scoredCandidatesTotal,
            shortlist: this.shortlist,
            decisionDeadlineMs: this.decisionDeadlineMs,
            deadlineFallbacks: c.deadlineFallbacks,
            degradedDecisions: c.degradedDecisions,
            adaptiveBudget: this.adaptiveBudget,
            offlineDeterministicWork: this.match.offlineDeterministicWork === true,
            isolatingFastFlyerMoveRejects: c.isolatingFastFlyerMoveRejects,
            soleAbominationArmageddonDefendPolicy: this.soleAbominationArmageddonDefendPolicy,
            soleAbominationArmageddonDefends: c.soleAbominationArmageddonDefends,
            waitDeadlinePolicy: this.waitDeadlinePolicy,
            circuitWaitArbitrations: c.circuitWaitArbitrations,
            passiveCatalogExpansions: c.passiveCatalogExpansions,
            passiveCatalogExpansionRecoveries: c.passiveCatalogExpansionRecoveries,
            singleForceTierFastPaths: c.singleForceTierFastPaths,
            dominantFinishTurns: c.dominantFinishTurns,
            dominantFinishCombatOverrides: c.dominantFinishCombatOverrides,
            dominantFinishCombatFallbacks: c.dominantFinishCombatFallbacks,
            strongerRangedPostureWaits: c.strongerRangedPostureWaits,
            lateRangedFinishWeight: this.lateRangedFinishWeight,
            initialBoardRangedness: this.finishPressureState?.initialBoardRangedness ?? 0,
            finishPressureLeaves: c.finishPressureLeaves,
            finishPressureNonzeroLeaves: c.finishPressureNonzeroLeaves,
            finishPressureLogitSum: Number(c.finishPressureLogitSum.toFixed(6)),
            pureRangedTerminalWeight: this.pureRangedTerminalWeight,
            pureRangedNoMeleePressure: this.pureRangedNoMeleePressure,
            pureRangedNoMeleePressureVersions: [...this.pureRangedNoMeleePressureVersions],
            pureRangedDeadlineFinisher: this.pureRangedDeadlineFinisher,
            pureRangedDeadlineFinisherVersions: [...this.pureRangedDeadlineFinisherVersions],
            pureRangedDeadlineFinisherDecisions: c.pureRangedDeadlineFinisherDecisions,
            pureRangedDeadlineFinisherOverrides: c.pureRangedDeadlineFinisherOverrides,
            pureRangedDeadlineFinisherStartLap: c.pureRangedDeadlineFinisherStartLap,
            pureRangedDeadlineFinisherPrimaryDamage: Number(c.pureRangedDeadlineFinisherPrimaryDamage.toFixed(3)),
            pureRangedParetoNoMeleeFocus: this.pureRangedParetoNoMeleeFocus,
            pureRangedParetoNoMeleeFocusVersions: [...this.pureRangedParetoNoMeleeFocusVersions],
            pureRangedParetoNoMeleeFocusDamageFloor: this.pureRangedParetoNoMeleeFocusDamageFloor,
            ...(this.pureRangedParetoNoMeleeFocusScope !== "pure_ranged"
                ? { pureRangedParetoNoMeleeFocusScope: this.pureRangedParetoNoMeleeFocusScope }
                : {}),
            ...(this.pureRangedParetoNoMeleeFocusScope === "mixed_supported"
                ? {
                      mixedSupportedParetoNoMeleeFocusFunnel: {
                          countingDomain: "production_v0.8_selector_decisions",
                          stages: [...MIXED_SUPPORTED_PARETO_NO_MELEE_FOCUS_FUNNEL_STAGES],
                          opportunities: c.mixedSupportedParetoNoMeleeFocusFunnelOpportunities,
                          cumulative: c.mixedSupportedParetoNoMeleeFocusFunnelCumulative,
                          failures: mixedSupportedParetoNoMeleeFocusFunnelFailures,
                      },
                  }
                : {}),
            pureRangedParetoNoMeleeFocusProposals: c.pureRangedParetoNoMeleeFocusProposals,
            pureRangedParetoNoMeleeFocusValidOverrides: c.pureRangedParetoNoMeleeFocusValidOverrides,
            pureRangedParetoNoMeleeFocusRejectedProbes: c.pureRangedParetoNoMeleeFocusRejectedProbes,
            pureRangedParetoNoMeleeFocusExpectedDamage: Number(c.pureRangedParetoNoMeleeFocusExpectedDamage.toFixed(3)),
            pureRangedParetoNoMeleeFocusStrictProposals: c.pureRangedParetoNoMeleeFocusStrictProposals,
            pureRangedParetoNoMeleeFocusRelaxedOnlyProposals: c.pureRangedParetoNoMeleeFocusRelaxedOnlyProposals,
            pureRangedParetoNoMeleeFocusRelaxedOnlyValidOverrides:
                c.pureRangedParetoNoMeleeFocusRelaxedOnlyValidOverrides,
            pureRangedParetoNoMeleeFocusEnemyDamageDelta: Number(
                c.pureRangedParetoNoMeleeFocusEnemyDamageDelta.toFixed(3),
            ),
            pureRangedParetoNoMeleeFocusNetDamageDelta: Number(c.pureRangedParetoNoMeleeFocusNetDamageDelta.toFixed(3)),
            pureRangedParetoNoMeleeFocusMinimumDamageRatio:
                c.pureRangedParetoNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedParetoNoMeleeFocusMinimumDamageRatio.toFixed(6))
                    : null,
            pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio:
                c.pureRangedParetoNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedParetoNoMeleeFocusMinimumEnemyDamageRatio.toFixed(6))
                    : null,
            pureRangedParetoNoMeleeFocusMinimumNetDamageRatio:
                c.pureRangedParetoNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedParetoNoMeleeFocusMinimumNetDamageRatio.toFixed(6))
                    : null,
            pureRangedParetoNoMeleeFocusBelowFloorViolations: c.pureRangedParetoNoMeleeFocusBelowFloorViolations,
            pureRangedParetoNoMeleeFocusProposalsByActorAbility: c.pureRangedParetoNoMeleeFocusProposalsByActorAbility,
            pureRangedParetoNoMeleeFocusOverridesByActorAbility: c.pureRangedParetoNoMeleeFocusOverridesByActorAbility,
            pureRangedParetoNoMeleeFocusProposalsByActorName: c.pureRangedParetoNoMeleeFocusProposalsByActorName,
            pureRangedParetoNoMeleeFocusOverridesByActorName: c.pureRangedParetoNoMeleeFocusOverridesByActorName,
            pureRangedJitNoMeleeFocus: this.pureRangedJitNoMeleeFocus,
            pureRangedJitNoMeleeFocusVersions: [...this.pureRangedJitNoMeleeFocusVersions],
            pureRangedJitNoMeleeFocusStartLap: PURE_RANGED_JIT_NO_MELEE_FOCUS_START_LAP,
            pureRangedJitNoMeleeFocusLastLap: PURE_RANGED_JIT_NO_MELEE_FOCUS_LAST_LAP,
            pureRangedJitNoMeleeFocusEndLapExclusive: PURE_RANGED_JIT_NO_MELEE_FOCUS_END_LAP,
            pureRangedJitNoMeleeFocusActivationBuffer: PURE_RANGED_JIT_NO_MELEE_FOCUS_ACTIVATION_BUFFER,
            pureRangedJitNoMeleeFocusDamageFloor: PURE_RANGED_JIT_NO_MELEE_FOCUS_DAMAGE_FLOOR,
            pureRangedJitNoMeleeFocusIncumbentLockProposals: c.pureRangedJitNoMeleeFocusIncumbentLockProposals,
            pureRangedJitNoMeleeFocusIncumbentLocks: c.pureRangedJitNoMeleeFocusIncumbentLocks,
            pureRangedJitNoMeleeFocusRejectedLockProbes: c.pureRangedJitNoMeleeFocusRejectedLockProbes,
            pureRangedJitNoMeleeFocusProposals: c.pureRangedJitNoMeleeFocusProposals,
            pureRangedJitNoMeleeFocusValidOverrides: c.pureRangedJitNoMeleeFocusValidOverrides,
            pureRangedJitNoMeleeFocusRejectedProbes: c.pureRangedJitNoMeleeFocusRejectedProbes,
            pureRangedJitNoMeleeFocusImmediateKillProposals: c.pureRangedJitNoMeleeFocusImmediateKillProposals,
            pureRangedJitNoMeleeFocusImmediateKillValidOverrides:
                c.pureRangedJitNoMeleeFocusImmediateKillValidOverrides,
            pureRangedJitNoMeleeFocusNegativeSlackProposals: c.pureRangedJitNoMeleeFocusNegativeSlackProposals,
            pureRangedJitNoMeleeFocusNegativeSlackValidOverrides:
                c.pureRangedJitNoMeleeFocusNegativeSlackValidOverrides,
            pureRangedJitNoMeleeFocusExactSlackProposals: c.pureRangedJitNoMeleeFocusExactSlackProposals,
            pureRangedJitNoMeleeFocusExactSlackValidOverrides: c.pureRangedJitNoMeleeFocusExactSlackValidOverrides,
            pureRangedJitNoMeleeFocusOneBufferProposals: c.pureRangedJitNoMeleeFocusOneBufferProposals,
            pureRangedJitNoMeleeFocusOneBufferValidOverrides: c.pureRangedJitNoMeleeFocusOneBufferValidOverrides,
            pureRangedJitNoMeleeFocusSelections: c.pureRangedJitNoMeleeFocusSelections,
            pureRangedJitNoMeleeFocusFiniteAmmoSelections: c.pureRangedJitNoMeleeFocusFiniteAmmoSelections,
            pureRangedJitNoMeleeFocusEndlessQuiverSelections: c.pureRangedJitNoMeleeFocusEndlessQuiverSelections,
            pureRangedJitNoMeleeFocusNegativeSlackSelections: c.pureRangedJitNoMeleeFocusNegativeSlackSelections,
            pureRangedJitNoMeleeFocusExactSlackSelections: c.pureRangedJitNoMeleeFocusExactSlackSelections,
            pureRangedJitNoMeleeFocusOneBufferSelections: c.pureRangedJitNoMeleeFocusOneBufferSelections,
            pureRangedJitNoMeleeFocusExpectedDamage: Number(c.pureRangedJitNoMeleeFocusExpectedDamage.toFixed(3)),
            pureRangedJitNoMeleeFocusEnemyDamageDelta: Number(c.pureRangedJitNoMeleeFocusEnemyDamageDelta.toFixed(3)),
            pureRangedJitNoMeleeFocusNetDamageDelta: Number(c.pureRangedJitNoMeleeFocusNetDamageDelta.toFixed(3)),
            pureRangedJitNoMeleeFocusMinimumDeadlineSlack:
                c.pureRangedJitNoMeleeFocusSelections > 0 ? c.pureRangedJitNoMeleeFocusMinimumDeadlineSlack : null,
            pureRangedJitNoMeleeFocusMaximumDeadlineSlack:
                c.pureRangedJitNoMeleeFocusSelections > 0 ? c.pureRangedJitNoMeleeFocusMaximumDeadlineSlack : null,
            pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations:
                c.pureRangedJitNoMeleeFocusSelections > 0
                    ? c.pureRangedJitNoMeleeFocusMinimumEstimatedRequiredActivations
                    : null,
            pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations:
                c.pureRangedJitNoMeleeFocusSelections > 0
                    ? c.pureRangedJitNoMeleeFocusMaximumEstimatedRequiredActivations
                    : null,
            pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound:
                c.pureRangedJitNoMeleeFocusSelections > 0
                    ? c.pureRangedJitNoMeleeFocusMinimumAvailableActivationUpperBound
                    : null,
            pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound:
                c.pureRangedJitNoMeleeFocusSelections > 0
                    ? c.pureRangedJitNoMeleeFocusMaximumAvailableActivationUpperBound
                    : null,
            pureRangedJitNoMeleeFocusMinimumDamageRatio:
                c.pureRangedJitNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedJitNoMeleeFocusMinimumDamageRatio.toFixed(6))
                    : null,
            pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio:
                c.pureRangedJitNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedJitNoMeleeFocusMinimumEnemyDamageRatio.toFixed(6))
                    : null,
            pureRangedJitNoMeleeFocusMinimumNetDamageRatio:
                c.pureRangedJitNoMeleeFocusValidOverrides > 0
                    ? Number(c.pureRangedJitNoMeleeFocusMinimumNetDamageRatio.toFixed(6))
                    : null,
            pureRangedJitNoMeleeFocusBelowFloorViolations: c.pureRangedJitNoMeleeFocusBelowFloorViolations,
            pureRangedJitNoMeleeFocusExpectedKillRegressionViolations:
                c.pureRangedJitNoMeleeFocusExpectedKillRegressionViolations,
            pureRangedJitNoMeleeFocusFriendlyFireRegressionViolations:
                c.pureRangedJitNoMeleeFocusFriendlyFireRegressionViolations,
            pureRangedJitNoMeleeFocusNonSingleActivationViolations:
                c.pureRangedJitNoMeleeFocusNonSingleActivationViolations,
            pureRangedJitNoMeleeFocusLocksByActorName: c.pureRangedJitNoMeleeFocusLocksByActorName,
            pureRangedJitNoMeleeFocusLocksByTargetName: c.pureRangedJitNoMeleeFocusLocksByTargetName,
            pureRangedJitNoMeleeFocusLocksByLap: c.pureRangedJitNoMeleeFocusLocksByLap,
            pureRangedJitNoMeleeFocusLocksBySlack: c.pureRangedJitNoMeleeFocusLocksBySlack,
            pureRangedJitNoMeleeFocusProposalsByActorName: c.pureRangedJitNoMeleeFocusProposalsByActorName,
            pureRangedJitNoMeleeFocusOverridesByActorName: c.pureRangedJitNoMeleeFocusOverridesByActorName,
            pureRangedJitNoMeleeFocusProposalsByTargetName: c.pureRangedJitNoMeleeFocusProposalsByTargetName,
            pureRangedJitNoMeleeFocusOverridesByTargetName: c.pureRangedJitNoMeleeFocusOverridesByTargetName,
            pureRangedJitNoMeleeFocusProposalsByLap: c.pureRangedJitNoMeleeFocusProposalsByLap,
            pureRangedJitNoMeleeFocusOverridesByLap: c.pureRangedJitNoMeleeFocusOverridesByLap,
            pureRangedTerminalEligible: this.pureRangedTerminalState?.eligible ?? false,
            pureRangedTerminalInitialScale: this.pureRangedTerminalState?.initialScale ?? 0,
            pureRangedTerminalLeaves: c.pureRangedTerminalLeaves,
            pureRangedTerminalNonzeroLeaves: c.pureRangedTerminalNonzeroLeaves,
            pureRangedTerminalLogitSum: Number(c.pureRangedTerminalLogitSum.toFixed(6)),
            rolloutTurnsTotal: c.rolloutTurnsTotal,
            msTotal: Math.round(c.msTotal * 10) / 10,
            circuitBreakerMs: this.circuitBreakerMs,
            circuitOpened: this.circuitOpen,
            circuitSkipped: c.circuitSkipped,
            searchedByIncumbentKind: c.searchedByIncumbentKind,
            overridesByIncumbentKind: c.overridesByIncumbentKind,
            overridesToKind: c.overridesToKind,
            ...(this.mode === "ablation"
                ? {
                      q2Points: c.q2Points,
                      q2Flips: c.q2Flips,
                      q2ReplyWaitBest: c.q2ReplyWaitBest,
                      q2LapWaitBest: c.q2LapWaitBest,
                      q2IncumbentWait: c.q2IncumbentWait,
                      q2ReplyAgreesIncumbent: c.q2ReplyAgreesIncumbent,
                      q2LapAgreesIncumbent: c.q2LapAgreesIncumbent,
                  }
                : {}),
            ...(this.mode === "oracle"
                ? {
                      q2oPoints: c.q2oPoints,
                      q2oScored: c.q2oScored,
                      q2oIncumbentWait: c.q2oIncumbentWait,
                      q2oWaits: c.q2oWaits,
                      q2oWaitRejected: c.q2oWaitRejected,
                      q2oDeltaCount: c.q2oDeltaCount,
                      q2oDeltaSum: Number(c.q2oDeltaSum.toFixed(6)),
                  }
                : {}),
        };
        try {
            appendFileSync(this.auditPath, `${[...this.turnRows, JSON.stringify(summary)].join("\n")}\n`);
        } catch {
            /* best-effort audit */
        }
        this.turnRows.length = 0;
    }
    // ---- search mode ----------------------------------------------------------------------------
    private auditTurnIdentity(unit: Unit): {
        side: "green" | "red";
        unitId: string;
        decisionOrdinal: number;
    } {
        const decisionOrdinal = this.counters.decisions - 1;
        if (decisionOrdinal < 0) {
            throw new Error("Search audit turn identity requires an active decision");
        }
        return {
            side: unit.getTeam() === PBTypes.TeamVals.LEFT ? "green" : "red",
            unitId: unit.getId(),
            decisionOrdinal,
        };
    }
    private capturePassiveProductiveProbe(
        audit: ISearchPassiveAuditContext | undefined,
        unit: Unit,
        selectedActions: readonly GameAction[],
        resolution: SearchPassiveProbeResolution,
        candidates: readonly IEnumeratedCandidate[] = [],
        means: readonly number[] = [],
        productiveFallback?: IEnumeratedCandidate,
    ): void {
        if (!audit) return;
        // Freeze behavior before building detached diagnostic evidence. Probe aggregation and observer delivery
        // must not inflate decision timing or tip the per-match circuit breaker.
        audit.beforeCounterfactual();
        const legalProductive = candidates
            .map((candidate, index) => ({ candidate, index, score: means[index] }))
            .filter(
                ({ candidate, score }) =>
                    isForceTierProductiveCandidate(candidate) && Number.isFinite(score) && score !== -Infinity,
            );
        let best = legalProductive[0];
        for (const alternative of legalProductive.slice(1)) {
            if (alternative.score > best.score) best = alternative;
        }
        const fallbackRepresented =
            productiveFallback !== undefined &&
            legalProductive.some(({ candidate }) => candidate === productiveFallback);
        const engineValidShortlistedProductiveAlternatives = legalProductive.length;
        const incumbentScore = Number.isFinite(means[0]) && means[0] !== -Infinity ? (means[0] as number) : null;
        const bestShortlistedProductiveScore = best ? best.score : null;
        const shortlistedProductiveScoreDelta =
            incumbentScore !== null && bestShortlistedProductiveScore !== null
                ? bestShortlistedProductiveScore - incumbentScore
                : null;
        const bestShortlistedProductiveKind = best?.candidate.kind ?? null;
        const hasEngineValidProductiveAlternative =
            engineValidShortlistedProductiveAlternatives > 0 ||
            (productiveFallback !== undefined && !fallbackRepresented);
        const scoreComparisonComplete = means.length > 0 && incumbentScore !== null;
        const retainedPassive = searchPassiveActionKind(selectedActions) !== undefined;
        audit.capture({
            unitId: unit.getId(),
            lap: this.deps.fightProperties.getCurrentLap(),
            incumbentKind: audit.incumbentKind,
            selectedKind: classifyActions(selectedActions),
            retainedPassive,
            hasEngineValidProductiveAlternative,
            engineValidShortlistedProductiveAlternatives,
            productiveComparisonScope: "search_shortlist",
            bestShortlistedProductiveKind,
            incumbentScore,
            bestShortlistedProductiveScore,
            shortlistedProductiveScoreDelta,
            betterShortlistedProductiveAlternative:
                shortlistedProductiveScoreDelta !== null &&
                shortlistedProductiveScoreDelta >= (audit.strongerRangedPostureWait ? audit.productiveOverrideGate : 0),
            scoreComparisonComplete,
            evidenceComplete:
                scoreComparisonComplete ||
                audit.productiveTierRequired ||
                !retainedPassive ||
                (resolution === "single_candidate" && !hasEngineValidProductiveAlternative),
            productiveTierRequired: audit.productiveTierRequired,
            productiveOverrideGate: audit.productiveOverrideGate,
            strongerRangedPostureWait: audit.strongerRangedPostureWait,
            backlineProtectorIntent: audit.backlineProtectorIntent,
            backlineWardIntent: audit.backlineWardIntent,
            circuitOpenAtDecision: audit.circuitOpenAtDecision,
            circuitWaitArbitration: audit.circuitWaitArbitration,
            decisionMs: Math.max(0, audit.decisionElapsedMs()),
            resolution,
        });
    }
    private scorePassiveCounterfactual(
        audit: ISearchPassiveAuditContext | undefined,
        unit: Unit,
        candidates: IEnumeratedCandidate[],
        seedBase: number,
        prioritizeProductiveActions: boolean,
        prioritizeDominantFinish: boolean,
        prioritizeV08STargetPressure: boolean,
        prioritizeV08SUrgency: boolean,
        version: string,
    ): { candidates: readonly IEnumeratedCandidate[]; means: readonly number[] } | undefined {
        if (!audit) return undefined;
        audit.beforeCounterfactual();
        const countersBefore = structuredClone(this.counters);
        try {
            const scoredCandidates = this.shortlistCandidates(
                unit,
                candidates,
                seedBase,
                null,
                version,
                prioritizeProductiveActions,
                prioritizeDominantFinish,
                prioritizeV08STargetPressure,
                prioritizeV08SUrgency,
            );
            const means = this.scoreCandidates(
                unit,
                scoredCandidates,
                seedBase,
                "turns",
                this.rollouts,
                null,
                this.turnHorizonForVersion(version, unit.getTeam()),
            );
            return { candidates: scoredCandidates, means };
        } catch (error) {
            if (error instanceof SearchRollbackError) throw error;
            // Qualification reports the incomplete evidence as a hard-gate failure. A diagnostic observer must
            // never turn an otherwise executable live decision into a match crash.
            return undefined;
        } finally {
            Object.assign(this.counters, countersBefore);
        }
    }
    private search(
        unit: Unit,
        candidates: IEnumeratedCandidate[],
        incumbent: GameAction[],
        seedBase: number,
        t0: number,
        prioritizeProductiveActions = false,
        productiveFallback?: IEnumeratedCandidate,
        prioritizeDominantFinish = false,
        aggressiveWaitComparison = false,
        prioritizeV08STargetPressure = false,
        prioritizeV08SUrgency = false,
        passiveAudit?: ISearchPassiveAuditContext,
        deadlinePolicy: WaitDeadlinePolicy = "profile",
        version = "",
    ): GameAction[] {
        const incumbentKind = classifyActions(incumbent);
        this.counters.searched += 1;
        this.counters.candidatesTotal += candidates.length;
        bump(this.counters.searchedByIncumbentKind, incumbentKind);

        // IL dataset state features are extracted on the LIVE pre-rollout state (scoreCandidates
        // snapshot/restores around every rollout, so ordering is belt-and-braces — the same contract as
        // the oracle's Q2 dump).
        const observedValueFeatures =
            this.ilPath || this.scoredDecisionObserver
                ? extractValueFeaturesV2(this.deps.unitsHolder, this.deps.fightProperties, unit.getTeam())
                : undefined;
        const ilState = this.ilPath
            ? {
                  wf: extractWaitFeatures(unit, this.deps.unitsHolder, this.deps.fightProperties, incumbent),
                  vf: observedValueFeatures!,
              }
            : undefined;

        const deadlineAt =
            this.match.offlineDeterministicWork ||
            deadlinePolicy === "operation_bounded" ||
            this.effectiveDecisionDeadlineMs() === null
                ? null
                : t0 + this.effectiveDecisionDeadlineMs()!;
        let scoredCandidates: readonly IEnumeratedCandidate[];
        let means: number[];
        let bestIdx = 0;
        let bestChallengerIdx = -1;
        let hasPreferredV08STarget = false;
        let provisionalWouldOverride = false;
        let validationMeans: number[] | null = null;
        let selectable: readonly number[] = [];
        this.lastTurnsBank = undefined;
        const turnHorizon = this.turnHorizonForVersion(version, unit.getTeam());
        if (this.isDegraded()) {
            this.counters.degradedDecisions += 1;
        }
        try {
            scoredCandidates = this.shortlistCandidates(
                unit,
                candidates,
                seedBase,
                deadlineAt,
                version,
                prioritizeProductiveActions,
                prioritizeDominantFinish,
                prioritizeV08STargetPressure,
                prioritizeV08SUrgency,
            );
            means = this.scoreSearchCandidates(
                unit,
                scoredCandidates,
                seedBase,
                "turns",
                this.effectiveRollouts(),
                deadlineAt,
                turnHorizon,
                this.certifiedSelectionBoundPlan(
                    unit,
                    scoredCandidates,
                    version,
                    prioritizeProductiveActions,
                    prioritizeDominantFinish,
                    prioritizeV08STargetPressure,
                    prioritizeV08SUrgency,
                    aggressiveWaitComparison,
                ) ||
                    this.canBoundHopelessSearchTails(
                        deadlineAt,
                        prioritizeProductiveActions,
                        prioritizeDominantFinish,
                        prioritizeV08STargetPressure,
                        prioritizeV08SUrgency,
                        aggressiveWaitComparison,
                    ),
                version,
            );
            if (this.a19KeepMeleeAttack || this.a19KeepContactAttack) {
                applyA19KeepAttack(unit, scoredCandidates, means, this.deps.unitsHolder, {
                    keepMeleeAttack: this.a19KeepMeleeAttack,
                    keepContactAttack: this.a19KeepContactAttack,
                });
            }
            this.counters.scoredCandidatesTotal += scoredCandidates.length;
            const legalProductiveIndices = scoredCandidates
                .map((candidate, index) => ({ candidate, index }))
                .filter(({ candidate, index }) => means[index] !== -Infinity && isProductiveCandidate(candidate))
                .map(({ index }) => index);
            const legalForceTierProductiveIndices = legalProductiveIndices.filter((index) =>
                isForceTierProductiveCandidate(scoredCandidates[index]),
            );
            const legalDirectCombatIndices = legalProductiveIndices.filter((index) =>
                isDirectCombatCandidate(scoredCandidates[index]),
            );
            const legalUrgentDamageIndices = prioritizeV08SUrgency
                ? legalProductiveIndices.filter((index) =>
                      isPositiveV08UrgentDamageCandidate(unit, scoredCandidates[index]),
                  )
                : [];
            const legalAdvanceIndices = legalProductiveIndices.filter((index) =>
                isPureMoveCandidate(scoredCandidates[index]),
            );
            const preferredFinishingAttack = selectV08DirectCombatCandidate(
                legalDirectCombatIndices.map((index) => scoredCandidates[index]),
            );
            const preferredFinishingAttackIndex = preferredFinishingAttack
                ? scoredCandidates.indexOf(preferredFinishingAttack)
                : -1;
            const preferredV08STarget = selectV08STargetPressureCandidate(
                unit,
                this.deps.unitsHolder,
                legalDirectCombatIndices.map((index) => scoredCandidates[index]),
                this.deps.fightProperties.getCurrentLap(),
                this.deps.fightProperties,
            );
            const preferredV08STargetIndex = preferredV08STarget ? scoredCandidates.indexOf(preferredV08STarget) : -1;
            hasPreferredV08STarget = preferredV08STargetIndex >= 0;
            const preferredUrgentDamage = prioritizeV08SUrgency
                ? selectV08UrgentDamageCandidate(
                      unit,
                      this.deps.unitsHolder,
                      legalUrgentDamageIndices.map((index) => scoredCandidates[index]),
                      this.deps.fightProperties.getCurrentLap(),
                      this.deps.fightProperties,
                  )
                : undefined;
            const preferredUrgentDamageIndex = preferredUrgentDamage
                ? scoredCandidates.indexOf(preferredUrgentDamage)
                : -1;
            const dominantFinishIndices =
                preferredFinishingAttackIndex >= 0
                    ? [preferredFinishingAttackIndex]
                    : legalAdvanceIndices.length
                      ? legalAdvanceIndices
                      : legalForceTierProductiveIndices;
            const policySelectionIndices =
                prioritizeV08SUrgency && preferredUrgentDamageIndex >= 0
                    ? [preferredUrgentDamageIndex]
                    : prioritizeV08STargetPressure && preferredV08STargetIndex >= 0
                      ? prioritizeV08SUrgency
                          ? [preferredV08STargetIndex]
                          : preferredV08STargetIndex === 0
                            ? [0]
                            : [0, preferredV08STargetIndex]
                      : prioritizeV08SUrgency
                        ? legalAdvanceIndices.length
                            ? legalAdvanceIndices
                            : prioritizeProductiveActions && legalForceTierProductiveIndices.length
                              ? legalForceTierProductiveIndices
                              : [0]
                        : prioritizeDominantFinish && dominantFinishIndices.length
                          ? dominantFinishIndices
                          : prioritizeProductiveActions && legalForceTierProductiveIndices.length
                            ? legalForceTierProductiveIndices
                            : aggressiveWaitComparison
                              ? [0, ...legalProductiveIndices.filter((index) => index > 0)]
                              : scoredCandidates.map((_candidate, index) => index);
            // In this one environmental-preservation state, ordinary rollout value must arbitrate. The late
            // productive/urgent layers were designed to prevent passive draws and would otherwise discard the
            // very defend action whose H64 terminal result distinguishes a draw from a surviving win.
            const selectionIndices =
                this.a19LastFusePrimaryTrades && V08_AGGRESSIVE_VERSIONS.has(version)
                    ? includeImprovingLastFuseTrade(scoredCandidates, means, policySelectionIndices)
                    : policySelectionIndices;
            selectable = selectionIndices;
            bestIdx = selectionIndices[0];
            for (const index of selectionIndices) {
                if (
                    means[index] > means[bestIdx] ||
                    (prioritizeV08STargetPressure &&
                        !prioritizeV08SUrgency &&
                        bestIdx === 0 &&
                        index > 0 &&
                        means[index] !== -Infinity &&
                        means[index] === means[bestIdx]) ||
                    (!this.strictAggressiveWaitTies &&
                        aggressiveWaitComparison &&
                        bestIdx === 0 &&
                        index > 0 &&
                        means[index] !== -Infinity &&
                        means[index] === means[bestIdx])
                ) {
                    bestIdx = index;
                }
                if (index > 0 && (bestChallengerIdx === -1 || means[index] > means[bestChallengerIdx])) {
                    bestChallengerIdx = index;
                }
            }
            // The historical passive-repair tier intentionally prefers any productive action, even when the
            // rollout says it is materially worse. A19 retains that zero-gate repair for ties and improvements,
            // but never converts a high-value Angel defend into a losing Resurrection solely because it is
            // classified as productive.
            if (
                this.nonregressiveProductiveOverride &&
                prioritizeProductiveActions &&
                bestIdx > 0 &&
                means[0] !== -Infinity &&
                means[bestIdx] < means[0]
            ) {
                bestIdx = 0;
            }
            if (
                this.rankedReplayTiebreakEpsilon > 0 &&
                this.rankedReplayTiebreakVersions.has(version) &&
                v08RankedReplayTiebreakSupportsGrid(this.deps.grid.getGridType()) &&
                v08ReplayNativeRangedMatchupEligible({
                    grid: this.deps.grid,
                    matrix: this.deps.grid.getMatrix(),
                    unitsHolder: this.deps.unitsHolder,
                    pathHelper: this.deps.pathHelper,
                    attackHandler: this.deps.attackHandler,
                    fightProperties: this.deps.fightProperties,
                    decisionOrigin: "root",
                }) &&
                !this.observeOnly
            ) {
                const replayTiebreakIndex = selectV08ReplayNearTieCandidateIndex(
                    unit,
                    {
                        grid: this.deps.grid,
                        matrix: this.deps.grid.getMatrix(),
                        unitsHolder: this.deps.unitsHolder,
                        pathHelper: this.deps.pathHelper,
                        attackHandler: this.deps.attackHandler,
                        fightProperties: this.deps.fightProperties,
                        decisionOrigin: "root",
                    },
                    scoredCandidates,
                    means,
                    bestIdx,
                    this.rankedReplayTiebreakEpsilon,
                    this.gate,
                    new Set(selectionIndices),
                );
                if (replayTiebreakIndex !== undefined && replayTiebreakIndex !== bestIdx) {
                    bestIdx = replayTiebreakIndex;
                    // Validation and scored-decision diagnostics must follow the action search will actually
                    // select, not the raw maximum that the tactical near-tie preference just replaced.
                    bestChallengerIdx = replayTiebreakIndex;
                }
            }
            provisionalWouldOverride =
                bestIdx !== 0 &&
                means[bestIdx] !== -Infinity &&
                (means[0] === -Infinity ||
                    (prioritizeProductiveActions &&
                        isProductiveCandidate(scoredCandidates[bestIdx]) &&
                        !isProductiveCandidate(scoredCandidates[0])) ||
                    (prioritizeV08STargetPressure && hasPreferredV08STarget) ||
                    (prioritizeV08SUrgency && isProductiveCandidate(scoredCandidates[bestIdx])) ||
                    (prioritizeDominantFinish && isProductiveCandidate(scoredCandidates[bestIdx])) ||
                    (aggressiveWaitComparison &&
                        isProductiveCandidate(scoredCandidates[bestIdx]) &&
                        (this.strictAggressiveWaitTies ? means[bestIdx] > means[0] : means[bestIdx] >= means[0])) ||
                    means[bestIdx] - means[0] >= this.gate);
            if (this.validationRollouts !== null && bestChallengerIdx !== -1) {
                const validationSeedBase = hashSimulationParts("search-validation-v1", seedBase);
                validationMeans = this.scoreCandidates(
                    unit,
                    [scoredCandidates[0], scoredCandidates[bestChallengerIdx]],
                    validationSeedBase,
                    "turns",
                    this.validationRollouts,
                    deadlineAt,
                    turnHorizon,
                );
            }
            if (
                this.a19ScoredArbitration &&
                version === "v0.8" &&
                this.deps.fightProperties.getCurrentLap() < V08S_URGENT_FINISH_START_LAP
            ) {
                const selectedIndex = provisionalWouldOverride ? bestIdx : 0;
                const arbitratedIndex = selectV08A19ScoredCandidateIndex(
                    scoredCandidates,
                    means,
                    selectedIndex,
                    incumbent,
                );
                if (arbitratedIndex !== selectedIndex) {
                    bestIdx = arbitratedIndex;
                    bestChallengerIdx = arbitratedIndex > 0 ? arbitratedIndex : bestChallengerIdx;
                    provisionalWouldOverride = arbitratedIndex !== 0;
                }
            }
            if (
                this.a19PreferShooterPin &&
                version === "v0.8" &&
                this.effectiveRollouts() >= A19_SHOOTER_PIN_MIN_ROLLOUTS &&
                provisionalWouldOverride &&
                !this.observeOnly
            ) {
                const pinIndex = preferA19ShooterPin(
                    unit,
                    this.deps,
                    scoredCandidates,
                    means,
                    selectionIndices,
                    bestIdx,
                );
                if (pinIndex !== bestIdx) {
                    bestIdx = pinIndex;
                    bestChallengerIdx = pinIndex;
                }
            }
        } catch (error) {
            if (!(error instanceof SearchDecisionDeadlineExceeded)) throw error;
            this.counters.deadlineFallbacks += 1;
            const counterfactual = this.scorePassiveCounterfactual(
                passiveAudit,
                unit,
                candidates,
                seedBase,
                prioritizeProductiveActions,
                prioritizeDominantFinish,
                prioritizeV08STargetPressure,
                prioritizeV08SUrgency,
                version,
            );
            // A timeout contains no value comparison. Ordinary tactical waits therefore fail closed even when
            // an engine-valid action exists; only an independently established lexicographic finish/passive tier
            // may force the valid fallback. Qualification scores the wait/action pair after behavior is frozen.
            const forceProductiveFallback =
                prioritizeProductiveActions || prioritizeDominantFinish || prioritizeV08SUrgency;
            const selectedFallback =
                aggressiveWaitComparison && !forceProductiveFallback ? undefined : productiveFallback;
            const fallbackActions = selectedFallback?.actions ?? incumbent;
            if (isDominantFinishCombatReplacement(prioritizeDominantFinish, selectedFallback, incumbent)) {
                this.counters.dominantFinishCombatFallbacks += 1;
            }
            const fallbackKind =
                selectedFallback?.kind === "incumbent" ? incumbentKind : (selectedFallback?.kind ?? incumbentKind);
            const ms = passiveAudit?.decisionElapsedMs() ?? performance.now() - t0;
            this.counters.msTotal += ms;
            if (this.auditPath && this.auditTurns) {
                this.turnRows.push(
                    JSON.stringify({
                        t: "turn",
                        seed: this.match.seed,
                        green: this.match.greenVersion,
                        red: this.match.redVersion,
                        ...this.auditTurnIdentity(unit),
                        lap: this.deps.fightProperties.getCurrentLap(),
                        unit: unit.getName(),
                        nc: candidates.length,
                        ns: 0,
                        inc: incumbentKind,
                        chosen: fallbackKind,
                        ov: Number(fallbackActions !== incumbent),
                        d: null,
                        ms: Math.round(ms * 10) / 10,
                        deadlineFallback: 1,
                        productiveFallback: Number(selectedFallback !== undefined),
                        ...(this.observeOnly
                            ? {
                                  observeOnly: 1,
                                  validationRollouts: this.validationRollouts,
                                  validationDelta: null,
                                  selectedKind: null,
                                  selectedSignature: null,
                              }
                            : {}),
                    }),
                );
            }
            this.capturePassiveProductiveProbe(
                passiveAudit,
                unit,
                fallbackActions,
                "deadline_fallback",
                counterfactual?.candidates ?? [],
                counterfactual?.means ?? [],
                productiveFallback,
            );
            return fallbackActions;
        }
        const incumbentIllegal = means[0] === -Infinity;
        if (incumbentIllegal) {
            this.counters.illegalIncumbent += 1;
        }
        if (this.keepScored) this.keepScoredCandidates(scoredCandidates, means, selectable);
        // The GATE: trust the policy unless a challenger clearly beats it on mean rollout value. An
        // incumbent that is illegal in sim is always replaced by the best legal candidate.
        const wouldOverride = provisionalWouldOverride;
        const overridden = wouldOverride && !this.observeOnly;
        if (wouldOverride && this.observeOnly) {
            this.counters.shadowRecommendations += 1;
        }
        if (overridden) {
            this.counters.overrides += 1;
            if (isDominantFinishCombatReplacement(prioritizeDominantFinish, scoredCandidates[bestIdx], incumbent)) {
                this.counters.dominantFinishCombatOverrides += 1;
            }
            bump(this.counters.overridesByIncumbentKind, incumbentKind);
            bump(this.counters.overridesToKind, scoredCandidates[bestIdx].kind);
        }
        const selectedChallenger = bestChallengerIdx === -1 ? null : scoredCandidates[bestChallengerIdx];
        const discoveryDelta =
            bestChallengerIdx === -1 || means[0] === -Infinity || means[bestChallengerIdx] === -Infinity
                ? null
                : means[bestChallengerIdx] - means[0];
        const validationDelta =
            validationMeans === null || validationMeans[0] === -Infinity || validationMeans[1] === -Infinity
                ? null
                : validationMeans[1] - validationMeans[0];
        this.scoredDecisionObserver?.({
            unit,
            context: {
                grid: this.deps.grid,
                matrix: this.deps.grid.getMatrix(),
                unitsHolder: this.deps.unitsHolder,
                pathHelper: this.deps.pathHelper,
                attackHandler: this.deps.attackHandler,
                fightProperties: this.deps.fightProperties,
                decisionOrigin: "root",
            },
            candidates: scoredCandidates,
            means,
            valueFeatures: observedValueFeatures!,
            rolloutsPerCandidate: this.rollouts,
            teacherIndex: bestIdx,
            selectedIndex: overridden ? bestIdx : 0,
            wouldOverride,
            seedBase,
        });
        if (ilState) {
            const chosenIdx = overridden ? bestIdx : 0;
            this.ilRows.push(
                JSON.stringify({
                    t: IL_ROW_TYPE,
                    v: IL_DATASET_VERSION,
                    runFingerprint: this.ilRunFingerprint!,
                    cohort: this.ilCohort!,
                    decision: this.ilRows.length,
                    seed: this.match.seed!,
                    green: this.match.greenVersion!,
                    red: this.match.redVersion!,
                    side: unit.getTeam() === PBTypes.TeamVals.LEFT ? "green" : "red",
                    lap: this.deps.fightProperties.getCurrentLap(),
                    unit: unit.getName(),
                    k: incumbentKind,
                    ov: overridden ? 1 : 0,
                    chosen: chosenIdx,
                    nc: candidates.length,
                    act: scoredCandidates[chosenIdx].actions,
                    wf: ilState.wf.map((x) => Number(x.toFixed(5))),
                    vf: ilState.vf.map((x) => Number(x.toFixed(5))),
                    featureFingerprints: IL_FEATURE_FINGERPRINTS,
                    cands: scoredCandidates.map((cand, i) => {
                        const encoding = ilCandidateActionEncoding(cand, unit.getTeam());
                        return {
                            kind: cand.kind,
                            ck: classifyActions(cand.actions),
                            sig: ilActionSignature(cand.actions),
                            act: cand.actions,
                            cf: ilCandidateFeatureVector(cand.features).map((x) => Number(x.toFixed(4))),
                            am: encoding.metadata,
                            af: encoding.features,
                            m: means[i] === -Infinity ? null : Number(means[i].toFixed(5)),
                        };
                    }),
                    cfg: this.ilConfig(),
                }),
            );
        }
        const ms = passiveAudit?.decisionElapsedMs() ?? performance.now() - t0;
        this.counters.msTotal += ms;
        if (this.auditPath && this.auditTurns) {
            this.turnRows.push(
                JSON.stringify({
                    t: "turn",
                    seed: this.match.seed,
                    green: this.match.greenVersion,
                    red: this.match.redVersion,
                    ...this.auditTurnIdentity(unit),
                    lap: this.deps.fightProperties.getCurrentLap(),
                    unit: unit.getName(),
                    nc: candidates.length,
                    ns: scoredCandidates.length,
                    inc: incumbentKind,
                    chosen: overridden ? scoredCandidates[bestIdx].kind : incumbentKind,
                    ov: overridden ? 1 : 0,
                    d:
                        means[bestIdx] === -Infinity || means[0] === -Infinity
                            ? null
                            : Number((means[bestIdx] - means[0]).toFixed(4)),
                    ms: Math.round(ms * 10) / 10,
                    ...(this.observeOnly
                        ? {
                              observeOnly: 1,
                              wouldOverride: wouldOverride ? 1 : 0,
                              selectedKind: selectedChallenger?.kind ?? null,
                              selectedSignature: selectedChallenger
                                  ? ilActionSignature(selectedChallenger.actions)
                                  : null,
                              discoveryDelta: discoveryDelta === null ? null : Number(discoveryDelta.toFixed(4)),
                              validationRollouts: this.validationRollouts,
                              validationDelta: validationDelta === null ? null : Number(validationDelta.toFixed(4)),
                          }
                        : {}),
                }),
            );
        }
        const selectedActions = overridden ? scoredCandidates[bestIdx].actions : incumbent;
        this.capturePassiveProductiveProbe(
            passiveAudit,
            unit,
            selectedActions,
            "scored",
            scoredCandidates,
            means,
            productiveFallback,
        );
        return selectedActions;
    }
    /** What a finalist pass needs from this search (ISearchBudgetedDecision.scored); it never changes the decision. */
    private keepScoredCandidates(
        candidates: readonly IEnumeratedCandidate[],
        means: readonly number[],
        selectable: readonly number[],
    ): void {
        const bank = this.lastTurnsBank;
        if (!bank || bank.sums.length !== candidates.length) return;
        const rolloutCount = this.effectiveRollouts();
        // The keep-attack rule moves a mean one full unit down after its bank: such a candidate is out for good.
        const lowered = (index: number): boolean =>
            Number.isFinite(means[index]) && bank.sums[index] / rolloutCount - means[index] > 0.5;
        this.scored = {
            candidates,
            estimates: means.map((mean, index) =>
                bank.completed[index] > 0 ? bank.sums[index] / bank.completed[index] : mean,
            ),
            materials: this.a19MaterialEvidence?.materials,
            selectable: selectable.filter((index) => !lowered(index)),
        };
    }
    /**
     * Return the first productive candidate that completes through the real action engine. The immediate-leaf
     * probe has no rollout horizon and no decision deadline; it exists specifically so a deadline/circuit fallback
     * is already known-valid. Candidate zero is reclassified for strict challenger semantics: any rejected
     * meaningful action invalidates the probe instead of inheriting the incumbent's permissive recovery behavior.
     */
    private firstEngineValidProductiveCandidate(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        seedBase: number,
        prioritizeDominantFinish = false,
        prioritizeV08STargetPressure = false,
        prioritizeV08SUrgency = false,
        prioritizeProductiveActions = false,
    ): IEnumeratedCandidate | undefined {
        const productiveCandidates = candidates.filter(isProductiveCandidate);
        const forceTierProductiveCandidates = productiveCandidates.filter(isForceTierProductiveCandidate);
        const directCombatCandidates = productiveCandidates.filter(isDirectCombatCandidate);
        const forceTierDirectCombatCandidates = directCombatCandidates.filter(isPositiveDirectCombatCandidate);
        const urgentDamageCandidates = prioritizeV08SUrgency
            ? productiveCandidates.filter((candidate) => isPositiveV08UrgentDamageCandidate(unit, candidate))
            : [];
        const preferredUrgentDamage = prioritizeV08SUrgency
            ? selectV08UrgentDamageCandidate(
                  unit,
                  this.deps.unitsHolder,
                  urgentDamageCandidates,
                  this.deps.fightProperties.getCurrentLap(),
                  this.deps.fightProperties,
              )
            : undefined;
        const orderedUrgentDamage = preferredUrgentDamage
            ? [
                  preferredUrgentDamage,
                  ...urgentDamageCandidates.filter((candidate) => candidate !== preferredUrgentDamage),
              ]
            : urgentDamageCandidates;
        const preferredV08STarget = selectV08STargetPressureCandidate(
            unit,
            this.deps.unitsHolder,
            forceTierDirectCombatCandidates,
            this.deps.fightProperties.getCurrentLap(),
            this.deps.fightProperties,
        );
        const preferredFinishingAttack = selectV08DirectCombatCandidate(forceTierDirectCombatCandidates);
        const orderedDirectCombat = preferredFinishingAttack
            ? [
                  preferredFinishingAttack,
                  ...forceTierDirectCombatCandidates.filter((candidate) => candidate !== preferredFinishingAttack),
              ]
            : forceTierDirectCombatCandidates;
        const orderedV08SDirectCombat = preferredV08STarget
            ? [
                  preferredV08STarget,
                  ...forceTierDirectCombatCandidates.filter((candidate) => candidate !== preferredV08STarget),
              ]
            : forceTierDirectCombatCandidates;
        const orderedCandidates = prioritizeV08STargetPressure
            ? prioritizeV08SUrgency
                ? [
                      ...orderedUrgentDamage,
                      ...productiveCandidates.filter(
                          (candidate) =>
                              !isPositiveV08UrgentDamageCandidate(unit, candidate) && isPureMoveCandidate(candidate),
                      ),
                      ...(prioritizeProductiveActions
                          ? forceTierProductiveCandidates.filter(
                                (candidate) =>
                                    !isPositiveV08UrgentDamageCandidate(unit, candidate) &&
                                    !isPureMoveCandidate(candidate),
                            )
                          : []),
                  ]
                : orderedV08SDirectCombat
            : prioritizeDominantFinish
              ? [
                    ...orderedDirectCombat,
                    ...productiveCandidates.filter(
                        (candidate) => !isDirectCombatCandidate(candidate) && isPureMoveCandidate(candidate),
                    ),
                    ...productiveCandidates.filter(
                        (candidate) => !isDirectCombatCandidate(candidate) && !isPureMoveCandidate(candidate),
                    ),
                ]
              : prioritizeProductiveActions
                ? forceTierProductiveCandidates
                : productiveCandidates;
        for (const candidate of orderedCandidates) {
            const strictCandidate: ISearchCandidate =
                candidate.kind === "incumbent"
                    ? {
                          kind: classifyActions(candidate.actions) as CandidateKind,
                          actions: candidate.actions,
                      }
                    : candidate;
            const [score] = this.scoreCandidates(unit, [strictCandidate], seedBase, "leaf", 1, null);
            if (score !== -Infinity) return candidate;
        }
        return undefined;
    }
    /** Engine-validate an already-ranked narrow intervention without opening a rollout comparison. */
    private firstEngineValidCandidate(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        seedBase: number,
        deadlineAt: number | null = null,
    ): IEnumeratedCandidate | undefined {
        for (const candidate of candidates) {
            const strictCandidate: ISearchCandidate =
                candidate.kind === "incumbent"
                    ? {
                          kind: classifyActions(candidate.actions) as CandidateKind,
                          actions: candidate.actions,
                      }
                    : candidate;
            const [score] = this.scoreCandidates(unit, [strictCandidate], seedBase, "leaf", 1, deadlineAt);
            if (score !== -Infinity) return candidate;
        }
        return undefined;
    }
    private firstEngineValidV08UrgentDamageCandidate(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        seedBase: number,
    ): IEnumeratedCandidate | undefined {
        const damageCandidates = candidates.filter((candidate) => isPositiveV08UrgentDamageCandidate(unit, candidate));
        const preferredDamage = selectV08UrgentDamageCandidate(
            unit,
            this.deps.unitsHolder,
            damageCandidates,
            this.deps.fightProperties.getCurrentLap(),
            this.deps.fightProperties,
        );
        const orderedDamage = preferredDamage
            ? [preferredDamage, ...damageCandidates.filter((candidate) => candidate !== preferredDamage)]
            : damageCandidates;
        return this.firstEngineValidCandidate(unit, orderedDamage, seedBase);
    }
    /**
     * Break a released late-finish mountain oscillation without turning mining into a general challenger.
     * Positive enemy damage wins first, then an engine-valid move that strictly closes footprint distance. Only
     * when neither executes do we validate and return the already-generated in-place strike ahead of lateral or
     * retreating movement; walking sideways around the blocking rock is the cycle source.
     */
    private firstEngineValidLateStationaryMountainCandidate(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        stationaryMountain: IEnumeratedCandidate,
        seedBase: number,
    ): IEnumeratedCandidate | undefined {
        if (this.firstEngineValidV08UrgentDamageCandidate(unit, candidates, seedBase)) return undefined;

        const closingMoves = candidates.filter((candidate) =>
            isEnemyClosingPureMove(unit, this.deps.unitsHolder, candidate),
        );
        const closingMove = this.firstEngineValidCandidate(unit, closingMoves, seedBase);
        if (closingMove) return closingMove;

        return this.firstEngineValidCandidate(unit, [stationaryMountain], seedBase);
    }
    /**
     * Cells a barrel can sit on and still stop a shot: this unit, plus every ally who can fire right now.
     * A pinned or empty-quiver shooter is omitted — clearing the barrel would not give them a shot.
     */
    private friendlyShotOrigins(unit: Unit): { x: number; y: number }[] {
        const origins = unit.getCells().map((cell) => ({ x: cell.x, y: cell.y }));
        const seen = new Set(origins.map((cell) => `${cell.x},${cell.y}`));
        for (const ally of this.deps.unitsHolder.getAllAllies(unit.getTeam())) {
            if (ally.getId() === unit.getId() || ally.isDead()) continue;
            if (
                !this.deps.attackHandler.canLandRangeAttack(
                    ally,
                    this.deps.grid.getEnemyAggrMatrixByUnitId(ally.getId()),
                )
            ) {
                continue;
            }
            for (const cell of ally.getCells()) {
                const key = `${cell.x},${cell.y}`;
                if (seen.has(key)) continue;
                seen.add(key);
                origins.push({ x: cell.x, y: cell.y });
            }
        }
        return origins;
    }
    /**
     * Enemy barrels are legal challengers. A friendly barrel is legal only when it stands on a friendly
     * shot, because deleting the screen is otherwise a wasted turn.
     */
    private keepsArtifactBarrelMine(
        unit: Unit,
        candidate: Pick<IEnumeratedCandidate, "kind" | "targetCell">,
        projectedBlockers?: ReadonlySet<string>,
    ): boolean {
        if (!this.a19ArtifactBarrelAttackCoverage) return false;
        const barrels = this.deps.grid.getArtifactBarrels();
        if (!isArtifactBarrelMine(barrels, candidate) || !candidate.targetCell) return false;
        const barrel = barrels.find(
            (entry) => entry.cell.x === candidate.targetCell?.x && entry.cell.y === candidate.targetCell?.y,
        );
        if (!barrel || barrel.team !== unit.getTeam()) return true;
        if (this.a19ArtifactBarrelShotProjection) {
            return (
                projectedBlockers ??
                friendlyShotBlockingBarrels(
                    unit.getTeam(),
                    this.deps.grid,
                    this.deps.unitsHolder,
                    this.deps.attackHandler,
                )
            ).has(`${barrel.cell.x},${barrel.cell.y}`);
        }
        const enemies = this.deps.unitsHolder
            .getAllEnemyUnits(unit.getTeam())
            .filter((enemy) => !enemy.isDead())
            .flatMap((enemy) => enemy.getCells());
        return barrelBlocksShotLine(barrel.cell, this.friendlyShotOrigins(unit), enemies);
    }
    /**
     * A barrel on a friendly shot scores no damage on the immediate leaf, so the top-K drops it. Keep one
     * horizon comparison for the blocking barrel (an enemy screen before our own). With no damaging attack
     * at all, the nearest enemy barrel is the fallback. An own barrel that blocks nobody is never reserved.
     */
    private reservedArtifactBarrelMine(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        allowNearestWhenIdle: boolean,
    ): IEnumeratedCandidate | undefined {
        const barrels = this.deps.grid.getArtifactBarrels();
        const enemies = this.deps.unitsHolder
            .getAllEnemyUnits(unit.getTeam())
            .filter((enemy) => !enemy.isDead())
            .flatMap((enemy) => enemy.getCells());
        const origins = this.friendlyShotOrigins(unit);
        const projectedBlockers = this.a19ArtifactBarrelShotProjection
            ? friendlyShotBlockingBarrels(
                  unit.getTeam(),
                  this.deps.grid,
                  this.deps.unitsHolder,
                  this.deps.attackHandler,
              )
            : undefined;
        const base = unit.getBaseCell();
        let blocking: IEnumeratedCandidate | undefined;
        let nearestEnemy: IEnumeratedCandidate | undefined;
        let blockingDistance = Number.POSITIVE_INFINITY;
        let blockingIsEnemy = false;
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const candidate of candidates) {
            if (!isArtifactBarrelMine(barrels, candidate) || !candidate.targetCell) continue;
            const barrel = barrels.find(
                (entry) => entry.cell.x === candidate.targetCell?.x && entry.cell.y === candidate.targetCell?.y,
            );
            if (!barrel) continue;
            const isEnemy = barrel.team !== unit.getTeam();
            const distance = Math.abs(candidate.targetCell.x - base.x) + Math.abs(candidate.targetCell.y - base.y);
            if (isEnemy && distance < nearestDistance) {
                nearestDistance = distance;
                nearestEnemy = candidate;
            }
            if (
                projectedBlockers && (!this.a19ArtifactBarrelOwnShotProjectionOnly || !isEnemy)
                    ? !projectedBlockers.has(`${candidate.targetCell.x},${candidate.targetCell.y}`)
                    : !barrelBlocksShotLine(candidate.targetCell, origins, enemies)
            )
                continue;
            const closer = distance < blockingDistance;
            if (blocking === undefined || (isEnemy && !blockingIsEnemy) || (isEnemy === blockingIsEnemy && closer)) {
                blocking = candidate;
                blockingDistance = distance;
                blockingIsEnemy = isEnemy;
            }
        }
        return blocking ?? (allowNearestWhenIdle ? nearestEnemy : undefined);
    }
    /** Immediate-leaf pre-pass used only when SEARCH_SHORTLIST is explicitly configured. */
    private shortlistCandidates(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        seedBase: number,
        deadlineAt: number | null,
        version: string,
        prioritizeProductiveActions = false,
        prioritizeDominantFinish = false,
        prioritizeV08STargetPressure = false,
        prioritizeV08SUrgency = false,
    ): readonly IEnumeratedCandidate[] {
        // Propose on the live root before the leaf pre-pass. Keep the native prefix and reuse that
        // pre-pass for movement coverage; the ordinary bounded H64/R2 comparison still chooses.
        const wall =
            this.a19NightmareWallMovement && version === "v0.8" && unit.getName() === "Nightmare"
                ? proposeNightmareGroundWall(
                      unit,
                      { ...this.deps, matrix: this.deps.grid.getMatrix(), decisionOrigin: "root" },
                      candidates,
                  )
                : undefined;
        const shortlist = this.effectiveShortlist(version, unit);
        if (shortlist === null || candidates.length <= shortlist) {
            return appendNightmareGroundWall(candidates, wall);
        }
        const scores = this.scoreCandidates(unit, candidates, seedBase, "leaf", 1, deadlineAt);
        const rankedChallengers = this.shortlistRankScratch;
        let rankedCount = 0;
        for (let index = 1; index < scores.length; index += 1) {
            const score = scores[index];
            if (score === -Infinity) {
                continue;
            }
            const ranked = rankedChallengers[rankedCount];
            if (ranked) {
                ranked.score = score;
                ranked.index = index;
            } else {
                rankedChallengers[rankedCount] = { score, index };
            }
            rankedCount += 1;
        }
        rankedChallengers.length = rankedCount;
        rankedChallengers.sort((left, right) => right.score - left.score || left.index - right.index);
        const directCombat = prioritizeDominantFinish
            ? rankedChallengers.filter(({ index }) => isPositiveDirectCombatCandidate(candidates[index]))
            : [];
        const v08sDirectCombat = prioritizeV08STargetPressure
            ? rankedChallengers.filter(({ index }) => isPositiveDirectCombatCandidate(candidates[index]))
            : [];
        const v08sUrgentDamage = prioritizeV08SUrgency
            ? rankedChallengers.filter(({ index }) => isPositiveV08UrgentDamageCandidate(unit, candidates[index]))
            : [];
        const preferredUrgentDamage = prioritizeV08SUrgency
            ? selectV08UrgentDamageCandidate(
                  unit,
                  this.deps.unitsHolder,
                  v08sUrgentDamage.map(({ index }) => candidates[index]),
                  this.deps.fightProperties.getCurrentLap(),
                  this.deps.fightProperties,
              )
            : undefined;
        if (preferredUrgentDamage) {
            v08sUrgentDamage.sort((left, right) => {
                const leftPreferred = candidates[left.index] === preferredUrgentDamage;
                const rightPreferred = candidates[right.index] === preferredUrgentDamage;
                return leftPreferred === rightPreferred ? 0 : leftPreferred ? -1 : 1;
            });
        }
        const preferredV08STarget = selectV08STargetPressureCandidate(
            unit,
            this.deps.unitsHolder,
            v08sDirectCombat.map(({ index }) => candidates[index]),
            this.deps.fightProperties.getCurrentLap(),
            this.deps.fightProperties,
        );
        if (preferredV08STarget) {
            v08sDirectCombat.sort((left, right) => {
                const leftPreferred = candidates[left.index] === preferredV08STarget;
                const rightPreferred = candidates[right.index] === preferredV08STarget;
                return leftPreferred === rightPreferred ? 0 : leftPreferred ? -1 : 1;
            });
        }
        const preferredFinishingAttack = selectV08DirectCombatCandidate(
            directCombat.map(({ index }) => candidates[index]),
        );
        if (preferredFinishingAttack) {
            directCombat.sort((left, right) => {
                const leftPreferred = candidates[left.index] === preferredFinishingAttack;
                const rightPreferred = candidates[right.index] === preferredFinishingAttack;
                return leftPreferred === rightPreferred ? 0 : leftPreferred ? -1 : 1;
            });
        }
        const advances = prioritizeDominantFinish
            ? rankedChallengers.filter(({ index }) => isPureMoveCandidate(candidates[index]))
            : [];
        const v08sAdvances = prioritizeV08SUrgency
            ? rankedChallengers.filter(({ index }) => isPureMoveCandidate(candidates[index]))
            : [];
        const forceTierProductive =
            prioritizeProductiveActions || prioritizeDominantFinish
                ? rankedChallengers.filter(({ index }) => isForceTierProductiveCandidate(candidates[index]))
                : [];
        const ordered = v08sUrgentDamage.length
            ? [
                  ...v08sUrgentDamage,
                  ...rankedChallengers.filter(
                      ({ index }) => !isPositiveV08UrgentDamageCandidate(unit, candidates[index]),
                  ),
              ]
            : v08sDirectCombat.length
              ? [
                    ...v08sDirectCombat,
                    ...rankedChallengers.filter(({ index }) => !isDirectCombatCandidate(candidates[index])),
                ]
              : v08sAdvances.length
                ? [...v08sAdvances, ...rankedChallengers.filter(({ index }) => !isPureMoveCandidate(candidates[index]))]
                : directCombat.length
                  ? [
                        ...directCombat,
                        ...rankedChallengers.filter(({ index }) => !isDirectCombatCandidate(candidates[index])),
                    ]
                  : advances.length
                    ? [...advances, ...rankedChallengers.filter(({ index }) => !isPureMoveCandidate(candidates[index]))]
                    : forceTierProductive.length
                      ? [
                            ...forceTierProductive,
                            ...rankedChallengers.filter(
                                ({ index }) => !isForceTierProductiveCandidate(candidates[index]),
                            ),
                        ]
                      : rankedChallengers;
        let shortlistedRanks: readonly { score: number; index: number }[] = ordered.slice(0, shortlist - 1);
        if (
            this.rankedReplayTiebreakEpsilon > 0 &&
            this.rankedReplayTiebreakVersions.has(version) &&
            v08RankedReplayTiebreakSupportsGrid(this.deps.grid.getGridType()) &&
            v08ReplayNativeRangedMatchupEligible({
                grid: this.deps.grid,
                matrix: this.deps.grid.getMatrix(),
                unitsHolder: this.deps.unitsHolder,
                pathHelper: this.deps.pathHelper,
                attackHandler: this.deps.attackHandler,
                fightProperties: this.deps.fightProperties,
                decisionOrigin: "root",
            }) &&
            !this.observeOnly
        ) {
            const replayContext: IDecisionContext = {
                grid: this.deps.grid,
                matrix: this.deps.grid.getMatrix(),
                unitsHolder: this.deps.unitsHolder,
                pathHelper: this.deps.pathHelper,
                attackHandler: this.deps.attackHandler,
                fightProperties: this.deps.fightProperties,
                decisionOrigin: "root",
            };
            const preferred = selectV08ReplayShortlistFocusCandidate(replayContext, candidates);
            shortlistedRanks = reserveV08ReplayLeafChallenger(
                ordered,
                preferred ? candidates.indexOf(preferred) : undefined,
                shortlist - 1,
                this.rankedReplayTiebreakEpsilon,
            );
        }
        let challengers: readonly IEnumeratedCandidate[] = shortlistedRanks.map(({ index }) => candidates[index]);
        // Vine Throw changes future path costs and applies a two-lap snare, neither of which an immediate leaf can
        // value reliably. Preserve the normal top-K challenger and add at most one best legal Vine candidate for
        // production a13's full 12-turn comparison. This expands only Trent/borrowed-Vine turns and leaves every
        // historical/research policy unchanged unless it explicitly enables V08_AGGRESSIVE.
        const reservedVine = this.aggressiveV08
            ? selectV08VineThrowCandidate(
                  this.deps.unitsHolder,
                  rankedChallengers.map(({ index }) => candidates[index]),
              )
            : undefined;
        if (reservedVine && !challengers.includes(reservedVine)) {
            challengers = [...challengers, reservedVine];
        }
        // An immediate leaf scores a barrel hit as zero damage, so the top-K drops it under any real attack.
        // A barrel on a friendly shot is still worth one horizon comparison. With no damaging attack at
        // all, the nearest enemy barrel is the fallback.
        if (this.a19ArtifactBarrelAttackCoverage) {
            const reservedBarrel = this.reservedArtifactBarrelMine(
                unit,
                candidates,
                !candidates.some((candidate) => isPositiveDirectCombatCandidate(candidate)),
            );
            if (reservedBarrel && !challengers.includes(reservedBarrel)) {
                challengers = [...challengers, reservedBarrel];
            }
        }
        challengers = reserveResearchRapidChargeShortlist(candidates, challengers);
        if (this.a19GravechainCoverage && V08_AGGRESSIVE_VERSIONS.has(version)) {
            challengers = reserveGravechainShortlistCandidate(unit, this.deps, candidates, challengers);
        }
        if (this.a19LastFuseTrades && V08_AGGRESSIVE_VERSIONS.has(version)) {
            challengers = reserveLastFuseShortlistCandidate(candidates, challengers);
        }
        const retained = appendNightmareGroundWall([candidates[0], ...challengers], wall);
        return wall
            ? reserveNightmareWallMovement(unit, { decisionOrigin: "root" }, candidates, retained, scores, wall)
            : retained;
    }
    // ---- Q2 gate-0 ablation ---------------------------------------------------------------------
    private static isWaitCandidate(c: IEnumeratedCandidate): boolean {
        return c.kind === "wait" || (c.kind === "incumbent" && c.actions.some((a) => a.type === "wait_turn"));
    }
    /**
     * OBSERVATIONAL: at a decision point where the hourglass wait is available, ask both horizons which
     * candidate they'd pick and log whether the wait-vs-act verdict flips. Always returns the incumbent,
     * so the game itself stays pure v0.6-vs-v0.6 (on-policy decision points).
     */
    private ablate(
        unit: Unit,
        candidates: IEnumeratedCandidate[],
        incumbent: GameAction[],
        seedBase: number,
        t0: number,
    ): GameAction[] {
        if (candidates.length <= 1 || !candidates.some((c) => SearchDriver.isWaitCandidate(c))) {
            return incumbent;
        }
        const reply = this.scoreCandidates(unit, candidates, seedBase, "reply");
        const lap = this.scoreCandidates(unit, candidates, seedBase, "lap");
        const argmax = (m: number[]): number => {
            let best = 0;
            for (let i = 1; i < m.length; i += 1) {
                if (m[i] > m[best]) {
                    best = i;
                }
            }
            return best;
        };
        const replyBest = argmax(reply);
        const lapBest = argmax(lap);
        const replyWait = SearchDriver.isWaitCandidate(candidates[replyBest]);
        const lapWait = SearchDriver.isWaitCandidate(candidates[lapBest]);
        const incumbentWait = incumbent.some((a) => a.type === "wait_turn");
        const flip = replyWait !== lapWait;

        const c = this.counters;
        c.q2Points += 1;
        c.candidatesTotal += candidates.length;
        if (flip) {
            c.q2Flips += 1;
        }
        if (replyWait) {
            c.q2ReplyWaitBest += 1;
        }
        if (lapWait) {
            c.q2LapWaitBest += 1;
        }
        if (incumbentWait) {
            c.q2IncumbentWait += 1;
        }
        if (replyWait === incumbentWait) {
            c.q2ReplyAgreesIncumbent += 1;
        }
        if (lapWait === incumbentWait) {
            c.q2LapAgreesIncumbent += 1;
        }
        const ms = performance.now() - t0;
        c.msTotal += ms;
        if (this.auditPath && this.auditTurns) {
            this.turnRows.push(
                JSON.stringify({
                    t: "q2",
                    seed: this.match.seed,
                    green: this.match.greenVersion,
                    red: this.match.redVersion,
                    ...this.auditTurnIdentity(unit),
                    lap: this.deps.fightProperties.getCurrentLap(),
                    unit: unit.getName(),
                    nc: candidates.length,
                    incWait: incumbentWait ? 1 : 0,
                    replyWait: replyWait ? 1 : 0,
                    lapWait: lapWait ? 1 : 0,
                    flip: flip ? 1 : 0,
                    ms: Math.round(ms * 10) / 10,
                }),
            );
        }
        return incumbent;
    }
    // ---- Q2 gate-1 act-vs-wait oracle -------------------------------------------------------------
    /**
     * Driver-side mirror of GameActionEngine.canWaitOnHourglass (private there; ai/candidates.addWait
     * keeps the same copy). Every scored wait the engine then REJECTS anyway is counted in
     * q2oWaitRejected — the alreadyHourglass state-desync tripwire (see ranked-skip-rejections): in a
     * healthy sim this predicate and the engine agree 100%, so the counter must stay 0.
     * Shared with the Gate-2 wait-scorer (ai/versions/wait_scorer.ts) so the deployed scorer's
     * applicability domain is EXACTLY the domain the oracle's training labels came from.
     */
    private canHourglass(unit: Unit): boolean {
        return canWaitOnHourglassMirror(unit, this.deps.fightProperties, this.deps.unitsHolder.getAllUnits());
    }
    /** The dataset featurization: v1 (41 dims) by default, WAIT_FEATURE_NAMES_V2_RAW (49) under Q2_DATASET_V2=1. */
    private datasetFeaturesOf(unit: Unit, incumbent: readonly GameAction[]): number[] {
        return this.datasetV2
            ? extractWaitFeaturesV2Raw(unit, this.deps.unitsHolder, this.deps.fightProperties, incumbent)
            : extractWaitFeatures(unit, this.deps.unitsHolder, this.deps.fightProperties, incumbent);
    }
    private leafKind(): PhaseBLeafKind {
        return this.learnedV2 ? "learned_v2" : this.learned ? "learned" : "material";
    }
    private ilConfig(): IIlSearchConfig {
        return {
            gate: this.gate,
            horizon: this.horizon,
            rollouts: this.rollouts,
            leaf: this.leafKind(),
            shortlist: this.shortlist,
            includeMoves: this.includeMoves ? 1 : 0,
            activeChallengers: this.activeChallengers ? 1 : 0,
            maxMoveShotComposites: this.maxMoveShotComposites,
            moveShotVersions: [...this.moveShotVersions],
            oppModel: this.oppModel?.version ?? null,
            decisionDeadlineMs: this.decisionDeadlineMs,
            circuitBreakerMs: this.circuitBreakerMs,
            caps: { ...this.caps },
        };
    }
    /** Buffer one Q2 Gate-2 dataset row (Q2_DATASET, oracle mode) for this decision point. */
    private pushDatasetRow(
        unit: Unit,
        incumbent: readonly GameAction[],
        features: number[],
        row: { iw: 0 | 1; ii: 0 | 1; rej: 0 | 1; y: 0 | 1; d: number | null; cf?: 0 | 1 },
    ): void {
        if (this.datasetV2) {
            this.datasetRows.push(
                JSON.stringify({
                    t: PHASE_B_Q2_ROW_TYPE,
                    v: PHASE_B_DATASET_VERSION,
                    runFingerprint: this.datasetFingerprint!,
                    seed: this.datasetSeed!,
                    greenVersion: this.match.greenVersion!,
                    redVersion: this.match.redVersion!,
                    lap: this.deps.fightProperties.getCurrentLap(),
                    unit: unit.getName(),
                    incumbentKind: waitIncumbentKindOf(incumbent),
                    incumbentWait: row.iw,
                    counterfactualWait: row.cf ?? 0,
                    incumbentIllegal: row.ii,
                    waitRejected: row.rej,
                    label: row.y,
                    delta: row.d === null ? null : Number(row.d.toFixed(5)),
                    features: features.map((feature) => Number(feature.toFixed(5))),
                    oracle: {
                        gate: this.gate,
                        rollouts: this.rollouts,
                        horizon: "lap",
                        leaf: this.leafKind(),
                        opponentModel: this.oppModel?.version ?? null,
                    },
                }),
            );
            return;
        }
        this.datasetRows.push(
            JSON.stringify({
                t: "q2d",
                s: this.match.seed,
                g: this.match.greenVersion,
                r: this.match.redVersion,
                lap: this.deps.fightProperties.getCurrentLap(),
                u: unit.getName(),
                k: classifyActions(incumbent),
                iw: row.iw,
                cf: row.cf ?? 0,
                rej: row.rej,
                y: row.y,
                d: row.d === null ? null : Number(row.d.toFixed(5)),
                f: features.map((x) => Number(x.toFixed(5))),
            }),
        );
    }
    /**
     * GATE-1 (the tempo-axis falsifier): if the acting unit can hourglass, score ONLY {incumbent, wait}
     * — each by SEARCH_ROLLOUTS paired-seed rollouts to the END-OF-LAP horizon (through hourglass-queue
     * resolution, so the wait branch sees its second-mover payoff) — and take the wait when its mean
     * leaf beats the incumbent's by SEARCH_GATE. The set is deliberately this narrow: it measures the
     * act-vs-wait tempo axis in isolation from B2's full wide-candidate search. An incumbent that is
     * illegal in sim (nothing lands) is always replaced by a legal wait, mirroring search mode.
     */
    private oracle(unit: Unit, incumbent: GameAction[], seedBase: number, t0: number): GameAction[] {
        const c = this.counters;
        if (incumbent.some((a) => a.type === "wait_turn")) {
            // B2 (armed by B2_ORACLE=1): where the deployed wait SCORER created this wait, its side
            // channel carries the exact action it replaced — score {wait, replaced} to the same
            // end-of-lap horizon and label whether keeping the wait was right. Collection-only: the
            // live decision is never changed here, so trajectories stay on-policy.
            const replaced = searchEnv("B2_ORACLE") === "1" ? consumeWaitReplacement(unit.getId()) : undefined;
            if (replaced && !replaced.some((a) => a.type === "wait_turn")) {
                c.q2oPoints += 1;
                c.q2oIncumbentWait += 1;
                const datasetFeatures = this.datasetPath ? this.datasetFeaturesOf(unit, incumbent) : undefined;
                const means = this.scoreCandidates(
                    unit,
                    [
                        // Order fixed: [0] = the standing wait, [1] = the action the scorer replaced.
                        { kind: "wait", actions: incumbent },
                        { kind: "incumbent", actions: replaced },
                    ],
                    seedBase,
                    "lap",
                );
                const waitIllegal = means[0] === -Infinity;
                const replacedIllegal = means[1] === -Infinity;
                if (datasetFeatures) {
                    // d keeps the file's wait-minus-act semantics; y = 1 iff the wait STANDS.
                    const delta = waitIllegal || replacedIllegal ? null : means[0] - means[1];
                    this.pushDatasetRow(unit, incumbent, datasetFeatures, {
                        iw: 1,
                        cf: 1,
                        ii: replacedIllegal ? 1 : 0,
                        rej: waitIllegal ? 1 : 0,
                        y: delta !== null && delta < -this.gate ? 0 : 1,
                        d: delta,
                    });
                }
                const ms = performance.now() - t0;
                c.msTotal += ms;
                return incumbent;
            }
            // Degenerate {wait, wait} point: the policy already waits; there is no "act" branch to score.
            c.q2oPoints += 1;
            c.q2oIncumbentWait += 1;
            if (this.datasetPath) {
                // Kept-wait row (iw=1): no oracle arbitration happened — excluded from the Gate-2 fit's
                // scored set, dumped so the class balance and the incumbent rule's domain stay auditable.
                this.pushDatasetRow(unit, incumbent, this.datasetFeaturesOf(unit, incumbent), {
                    iw: 1,
                    ii: 0,
                    rej: 0,
                    y: 1,
                    d: null,
                });
            }
            return incumbent;
        }
        if (!this.canHourglass(unit)) {
            return incumbent; // not a wait-eligible decision point
        }
        c.q2oPoints += 1;
        c.q2oScored += 1;
        c.searched += 1;
        c.candidatesTotal += 2;
        const incumbentKind = classifyActions(incumbent);
        bump(c.searchedByIncumbentKind, incumbentKind);
        // Features are extracted on the LIVE pre-rollout state (scoreCandidates snapshot/restores around
        // every rollout, so ordering is belt-and-braces) with the SAME extractor the deployed scorer uses.
        const datasetFeatures = this.datasetPath ? this.datasetFeaturesOf(unit, incumbent) : undefined;
        const candidates: ISearchCandidate[] = [
            { kind: "incumbent", actions: incumbent },
            { kind: "wait", actions: [{ type: "wait_turn", unitId: unit.getId() }] },
        ];
        const means = this.scoreCandidates(unit, candidates, seedBase, "lap");
        const incumbentIllegal = means[0] === -Infinity;
        const waitRejected = means[1] === -Infinity;
        if (incumbentIllegal) {
            c.illegalIncumbent += 1;
        }
        if (waitRejected) {
            c.q2oWaitRejected += 1; // pre-registered desync tripwire — investigate any nonzero total
        }
        if (!incumbentIllegal && !waitRejected) {
            c.q2oDeltaSum += means[1] - means[0];
            c.q2oDeltaCount += 1;
        }
        const overridden = !waitRejected && (incumbentIllegal || means[1] - means[0] >= this.gate);
        if (overridden) {
            c.overrides += 1;
            c.q2oWaits += 1;
            bump(c.overridesByIncumbentKind, incumbentKind);
            bump(c.overridesToKind, "wait");
        }
        if (datasetFeatures) {
            this.pushDatasetRow(unit, incumbent, datasetFeatures, {
                iw: 0,
                ii: incumbentIllegal ? 1 : 0,
                rej: waitRejected ? 1 : 0,
                y: overridden ? 1 : 0,
                d: incumbentIllegal || waitRejected ? null : means[1] - means[0],
            });
        }
        const ms = performance.now() - t0;
        c.msTotal += ms;
        if (this.auditPath && this.auditTurns) {
            this.turnRows.push(
                JSON.stringify({
                    t: "q2o",
                    seed: this.match.seed,
                    green: this.match.greenVersion,
                    red: this.match.redVersion,
                    ...this.auditTurnIdentity(unit),
                    lap: this.deps.fightProperties.getCurrentLap(),
                    unit: unit.getName(),
                    inc: incumbentKind,
                    ov: overridden ? 1 : 0,
                    rej: waitRejected ? 1 : 0,
                    d: incumbentIllegal || waitRejected ? null : Number((means[1] - means[0]).toFixed(4)),
                    ms: Math.round(ms * 10) / 10,
                }),
            );
        }
        return overridden ? candidates[1].actions : incumbent;
    }
    // ---- rollout scoring --------------------------------------------------------------------------
    /**
     * Offline research only. Maxima in all active selection pools remain exact; native and deterministic
     * preferred actions remain exact. Keeping a preference's entire combat fallback set unbounded until
     * that preference finishes legally prevents a stochastic rejection from changing the policy tier.
     * Full-score observers and material gates wider than exact primary ties retain every sample.
     */
    private certifiedSelectionBoundPlan(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        version: string,
        productive: boolean,
        dominant: boolean,
        targetPressure: boolean,
        urgent: boolean,
        aggressiveWait: boolean,
    ): ISearchSelectionBoundPlan | false {
        if (
            !this.certifiedSelectionBounds ||
            version !== "v0.8" ||
            this.match.offlineDeterministicWork !== true ||
            (this.captureA19Material && this.a19MaterialArbitration !== "ties") ||
            this.ilPath !== undefined ||
            this.auditPath !== undefined ||
            this.scoredDecisionObserver !== undefined ||
            this.passiveProductiveProbeObserver !== undefined
        ) {
            return false;
        }
        const combat = candidates.filter(isDirectCombatCandidate);
        const preferred = new Set(
            [
                dominant ? selectV08DirectCombatCandidate(combat) : undefined,
                targetPressure
                    ? selectV08STargetPressureCandidate(
                          unit,
                          this.deps.unitsHolder,
                          combat,
                          this.deps.fightProperties.getCurrentLap(),
                          this.deps.fightProperties,
                      )
                    : undefined,
            ]
                .filter((candidate): candidate is IEnumeratedCandidate => candidate !== undefined)
                .map((candidate) => candidates.indexOf(candidate)),
        );
        const protectedIndices = new Set([0, ...preferred]);
        if (urgent) {
            candidates.forEach((candidate, index) => {
                if (
                    isDirectCombatCandidate(candidate) ||
                    candidate.actions.some((action) => action.type === "cast_spell")
                ) {
                    protectedIndices.add(index);
                }
            });
        }
        return {
            // All pool maxima, native/preferred actions and exact material ties remain complete. Their
            // gates/arbitration therefore need no loser-margin allowance. Replay near-ties still do.
            // Reserved Last Fuse trades can be conditionally added outside these pools; keep that path
            // on its historical margin. The flyer postprocessor can also choose a non-maximal score
            // before final arbitration, so any enabled seat retains the historical margin globally.
            tailMargin:
                this.certifiedTightBounds &&
                !isV08FlyerBacklinePriorityOn(PBTypes.TeamVals.LEFT) &&
                !isV08FlyerBacklinePriorityOn(PBTypes.TeamVals.RIGHT) &&
                !(
                    this.a19LastFusePrimaryTrades &&
                    candidates.some((candidate) => candidate.lastFuseCounterTradeReserved)
                )
                    ? Math.min(1, this.rankedReplayTiebreakEpsilon)
                    : undefined,
            pools: candidates.map(
                (candidate) =>
                    Number((productive || dominant || urgent) && isForceTierProductiveCandidate(candidate)) |
                    (Number((dominant || urgent) && isPureMoveCandidate(candidate)) << 1) |
                    (Number(aggressiveWait && isProductiveCandidate(candidate)) << 2),
            ),
            directCombat: candidates.map(isDirectCombatCandidate),
            protectedIndices,
            preferredIndices: preferred,
        };
    }
    /**
     * Offline unrestricted search may skip a hopeless tail. Restricted selection (productive repair, dominant
     * finish, target pressure, urgency, aggressive wait) can keep an action that is not the raw best mean, so
     * those decisions stay fully scored. Live and ranked deadlines never take this path.
     */
    private canBoundHopelessSearchTails(
        deadlineAt: number | null,
        prioritizeProductiveActions: boolean,
        prioritizeDominantFinish: boolean,
        prioritizeV08STargetPressure: boolean,
        prioritizeV08SUrgency: boolean,
        aggressiveWaitComparison: boolean,
    ): boolean {
        return (
            this.match.offlineDeterministicWork === true &&
            deadlineAt === null &&
            !this.captureA19Material &&
            this.ilPath === undefined &&
            this.scoredDecisionObserver === undefined &&
            !prioritizeProductiveActions &&
            !prioritizeDominantFinish &&
            !prioritizeV08STargetPressure &&
            !prioritizeV08SUrgency &&
            !aggressiveWaitComparison
        );
    }
    /** Gate, replay near-tie, and scored-arbitration gaps. A lower bound inside this margin can still win. */
    private hopelessTailMargin(): number {
        return Math.max(
            this.gate,
            this.rankedReplayTiebreakEpsilon,
            this.a19ScoredArbitration ? V08_A19_SCORED_ARBITRATION_POLICY.valueGain : 0,
        );
    }
    /**
     * Offline root research only. The 2K pilot plus 4 floor(K/2) continuation samples fit the 4K budget.
     * Halving reuses all six samples; validation judges survivors using only the four fresh samples.
     * Full-score observers, alternate material gates, deadlines and historical versions keep uniform work.
     */
    private scoreSearchCandidates(
        unit: Unit,
        candidates: readonly IEnumeratedCandidate[],
        seedBase: number,
        horizonMode: HorizonMode,
        rolloutCount: number,
        deadlineAt: number | null,
        turnHorizon: number,
        boundHopelessTails: boolean | ISearchSelectionBoundPlan,
        version: string,
    ): number[] {
        if (
            this.rolloutAllocation === "uniform" ||
            version !== "v0.8" ||
            this.match.offlineDeterministicWork !== true ||
            (this.rolloutAllocation === "block-halving" &&
                this.deps.grid.getGridType() !== PBTypes.GridVals.BLOCK_CENTER) ||
            horizonMode !== "turns" ||
            rolloutCount !== 4 ||
            candidates.length < 6 ||
            deadlineAt !== null ||
            this.observeOnly ||
            this.validationRollouts !== null ||
            this.ilPath !== undefined ||
            this.auditPath !== undefined ||
            this.scoredDecisionObserver !== undefined ||
            this.passiveProductiveProbeObserver !== undefined ||
            (this.captureA19Material && this.a19MaterialArbitration !== "ties")
        ) {
            return this.scoreCandidates(
                unit,
                candidates,
                seedBase,
                horizonMode,
                rolloutCount,
                deadlineAt,
                turnHorizon,
                boundHopelessTails,
            );
        }
        const cache: SearchRolloutCache = new Map();
        const pilot = this.scoreCandidates(unit, candidates, seedBase, horizonMode, 2, null, turnHorizon, false, cache);
        const pilotMaterial = this.captureA19Material ? this.a19MaterialEvidence?.materials : undefined;
        const indices = selectSearchRolloutSurvivors(pilot, pilotMaterial);
        const survivors = indices.map((index) => candidates[index]);
        const final = this.scoreCandidates(unit, survivors, seedBase, horizonMode, 6, null, turnHorizon, false, cache);
        const means = candidates.map(() => Number.NEGATIVE_INFINITY);
        const materials = candidates.map(() => Number.NEGATIVE_INFINITY);
        const start = this.rolloutAllocation === "validation" ? 2 : 0;
        const samples = 6 - start;
        for (let index = 0; index < indices.length; index += 1) {
            const originalIndex = indices[index];
            if (!Number.isFinite(final[index])) continue;
            const row = cache.get(candidates[originalIndex])!;
            let sum = 0,
                materialSum = 0;
            for (let r = start; r < 6; r += 1) {
                const sample = row.get(r)!;
                sum += sample.score;
                if (this.captureA19Material) materialSum += sample.material!;
            }
            means[originalIndex] = sum / samples;
            if (this.captureA19Material) materials[originalIndex] = materialSum / samples;
        }
        if (this.captureA19Material) {
            this.a19MaterialEvidence = { unitId: unit.getId(), candidates, means, materials, rolloutCount: samples };
        }
        return means;
    }
    /** Mean leaf value per candidate over SEARCH_ROLLOUTS paired-seed rollouts (-Infinity = illegal). */
    private scoreCandidates(
        unit: Unit,
        candidates: readonly ISearchCandidate[],
        seedBase: number,
        horizonMode: HorizonMode,
        rolloutCount = this.rollouts,
        deadlineAt: number | null = null,
        turnHorizon = this.horizon,
        boundHopelessTails: boolean | ISearchSelectionBoundPlan = false,
        rolloutCache?: SearchRolloutCache,
    ): number[] {
        if (this.nativeMode !== "off") {
            return this.scoreCandidatesWithNative(
                unit,
                candidates,
                seedBase,
                horizonMode,
                rolloutCount,
                deadlineAt,
                turnHorizon,
                boundHopelessTails,
                rolloutCache,
            );
        }
        return this.scoreCandidatesInTypeScript(
            unit,
            candidates,
            seedBase,
            horizonMode,
            rolloutCount,
            deadlineAt,
            turnHorizon,
            boundHopelessTails,
            rolloutCache,
        );
    }
    private scoreCandidatesInTypeScript(
        unit: Unit,
        candidates: readonly ISearchCandidate[],
        seedBase: number,
        horizonMode: HorizonMode,
        rolloutCount: number,
        deadlineAt: number | null,
        turnHorizon: number,
        boundHopelessTails: boolean | ISearchSelectionBoundPlan,
        rolloutCache?: SearchRolloutCache,
    ): number[] {
        this.assertBeforeDecisionDeadline(deadlineAt);
        const complementaryR2 = this.complementaryR2 && this.rollouts === 2 && horizonMode === "turns";
        // A full-budget reference must not reuse samples from the complementary R2 prefix.
        if (complementaryR2 && rolloutCount > 2) rolloutCache = undefined;
        // A reply model's look-ahead snapshots and restores the battle inside a rollout, which a journal checkpoint (one
        // active at a time) cannot nest; its banks use the snapshot strategy.
        const journal =
            this.rollbackStrategy === "checkpoint" && !this.replyModel
                ? new BattleRollbackJournal(this.deps.unitsHolder, this.deps.grid, this.deps.fightProperties)
                : undefined;
        const snapshot = journal
            ? undefined
            : snapshotBattle(this.deps.unitsHolder, this.deps.grid, this.deps.fightProperties);
        const savedStats = this.deps.captureDamageStats();
        const restoreAuxiliaryState = this.deps.captureAuxiliaryState?.();
        this.assertBeforeDecisionDeadline(deadlineAt);
        const means: number[] = [];
        const captureMaterial = this.captureA19Material && horizonMode === "turns";
        // Partial material totals are ineligible evidence. Exact-primary-tie arbitration cannot select a
        // certified primary loser, so it may omit that loser's material tail. Wider material gates stay full.
        const boundTails =
            boundHopelessTails &&
            (!captureMaterial || (typeof boundHopelessTails === "object" && this.a19MaterialArbitration === "ties"));
        const selectionBounds =
            boundTails && typeof boundHopelessTails === "object"
                ? new SearchSelectionBounds(boundHopelessTails)
                : undefined;
        let leafOutsideUnitInterval = false;
        let bestFinishedMean = Number.NEGATIVE_INFINITY;
        const margin = boundTails
            ? typeof boundHopelessTails === "object" && boundHopelessTails.tailMargin !== undefined
                ? exactSelectionTailMargin(rolloutCount, boundHopelessTails.tailMargin)
                : this.hopelessTailMargin()
            : 0;
        const materials: number[] = [];
        const actingTeam = captureMaterial ? unit.getTeam() : undefined;
        const kept: { sums: number[]; completed: number[] } | undefined =
            this.keepScored && horizonMode === "turns" ? { sums: [], completed: [] } : undefined;
        for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
            const cand = candidates[candidateIndex];
            const referenceMean = selectionBounds?.referenceMean(candidateIndex);
            this.assertBeforeDecisionDeadline(deadlineAt);
            let sum = 0;
            let completed = 0;
            let materialSum = 0;
            let materialCount = 0;
            let illegal = false;
            for (let r = 0; r < rolloutCount; r += 1) {
                this.assertBeforeDecisionDeadline(deadlineAt);
                const cached = rolloutCache?.get(cand)?.get(r);
                if (cached !== undefined) {
                    if (cached.score === -Infinity) {
                        illegal = true;
                        break;
                    }
                    sum += cached.score;
                    completed += 1;
                    if (captureMaterial && cached.material !== undefined) {
                        materialSum += cached.material;
                        materialCount += 1;
                    }
                    continue;
                }
                let score: number;
                let material: number | undefined;
                let checkpoint;
                try {
                    checkpoint = journal?.checkpoint();
                    score = this.nativeShadowRollouts
                        ? this.rolloutRecordedForShadow(
                              unit,
                              cand,
                              seedBase,
                              r,
                              horizonMode,
                              deadlineAt,
                              turnHorizon,
                              complementaryR2 && rolloutCount <= 2,
                          )
                        : this.rollout(
                              unit,
                              cand,
                              seedBase,
                              r,
                              horizonMode,
                              deadlineAt,
                              turnHorizon,
                              complementaryR2 && rolloutCount <= 2,
                          );
                    if (captureMaterial && Number.isFinite(score)) {
                        let ours = 0,
                            enemy = 0;
                        for (const remaining of this.deps.unitsHolder.getAllUnits().values()) {
                            if (remaining.isDead()) continue;
                            const strength =
                                (remaining.getExp() * remaining.getCumulativeHp()) / Math.max(1, remaining.getMaxHp());
                            if (remaining.getTeam() === actingTeam) ours += strength;
                            else enemy += strength;
                        }
                        material = 0.5 * (1 + (ours - enemy) / (ours + enemy + 1000));
                        materialSum += material;
                        materialCount += 1;
                    }
                } finally {
                    const cleanupErrors: unknown[] = [];
                    try {
                        if (checkpoint) {
                            checkpoint.rollback();
                        } else if (snapshot) {
                            restoreBattle(snapshot, this.deps.unitsHolder, this.deps.grid, this.deps.fightProperties);
                        }
                    } catch (error) {
                        cleanupErrors.push(error);
                    }
                    try {
                        this.deps.restoreDamageStats(savedStats);
                    } catch (error) {
                        cleanupErrors.push(error);
                    }
                    try {
                        restoreAuxiliaryState?.();
                    } catch (error) {
                        cleanupErrors.push(error);
                    }
                    if (cleanupErrors.length) throw new SearchRollbackError(cleanupErrors);
                }
                if (rolloutCache) {
                    let row = rolloutCache.get(cand);
                    if (!row) rolloutCache.set(cand, (row = new Map()));
                    row.set(r, { score, material });
                }
                if (score === -Infinity) {
                    illegal = true;
                    break;
                }
                sum += score;
                completed += 1;
                if (!Number.isFinite(score) || score > 1) {
                    leafOutsideUnitInterval = true;
                } else if (
                    boundTails &&
                    !leafOutsideUnitInterval &&
                    remainingRolloutsCannotWin(sum, completed, rolloutCount, referenceMean ?? bestFinishedMean, margin)
                ) {
                    break;
                }
            }
            means.push(illegal ? -Infinity : sum / rolloutCount);
            if (kept) {
                kept.sums.push(sum);
                kept.completed.push(illegal ? 0 : completed);
            }
            if (selectionBounds && !illegal && completed === rolloutCount) {
                selectionBounds.recordFinished(candidateIndex, sum / rolloutCount);
            }
            if (
                boundTails &&
                !leafOutsideUnitInterval &&
                !illegal &&
                completed === rolloutCount &&
                sum / rolloutCount > bestFinishedMean
            ) {
                bestFinishedMean = sum / rolloutCount;
            }
            if (captureMaterial)
                materials.push(!illegal && materialCount === rolloutCount ? materialSum / rolloutCount : -Infinity);
        }
        if (captureMaterial)
            this.a19MaterialEvidence = { unitId: unit.getId(), candidates, means, materials, rolloutCount };
        if (kept) this.lastTurnsBank = kept;
        return means;
    }
    /**
     * scoreCandidates with HOC_NATIVE_ROLLOUTS on or shadow (./native_rollouts.ts). "on": the bank plays natively when
     * this driver and its root are in the library's scope, and the driver is left as the TypeScript loop leaves it
     * (rollout turns and the budget throw, the uuid counter, rolloutEnemyTeam, the material evidence); any refusal plays
     * the bank in TypeScript from the untouched state. "shadow": TypeScript plays the bank, and a sampled bank is then
     * replayed natively on the same inputs and compared rollout by rollout; it never changes a decision.
     */
    private scoreCandidatesWithNative(
        unit: Unit,
        candidates: readonly ISearchCandidate[],
        seedBase: number,
        horizonMode: HorizonMode,
        rolloutCount: number,
        deadlineAt: number | null,
        turnHorizon: number,
        boundHopelessTails: boolean | ISearchSelectionBoundPlan,
        rolloutCache?: SearchRolloutCache,
    ): number[] {
        const stats = this.nativeStats;
        stats.banks += 1;
        const typeScript = (): number[] => {
            if (this.nativeOnly && this.nativeMode === "on") throw new NativeBankRefused();
            stats.tsBanks += 1;
            const startedAt = performance.now();
            const turnsBefore = this.counters.rolloutTurnsTotal;
            try {
                return this.scoreCandidatesInTypeScript(
                    unit,
                    candidates,
                    seedBase,
                    horizonMode,
                    rolloutCount,
                    deadlineAt,
                    turnHorizon,
                    boundHopelessTails,
                    rolloutCache,
                );
            } finally {
                stats.tsBankMs += performance.now() - startedAt;
                stats.tsTurns += this.counters.rolloutTurnsTotal - turnsBefore;
            }
        };
        const root = this.nativeRoot;
        if (!root) {
            countNativeReason(stats.fallback, "no_root");
            return typeScript();
        }
        this.assertBeforeDecisionDeadline(deadlineAt);
        const complementaryR2 = this.complementaryR2 && this.rollouts === 2 && horizonMode === "turns";
        // As the TypeScript loop: a full-budget reference never reuses the complementary R2 prefix.
        const cache = complementaryR2 && rolloutCount > 2 ? undefined : rolloutCache;
        // A driver without a native harness (every live bot seat) never asks for the library: no load, no git call, no
        // notice.
        if (!this.deps.nativeHarness) {
            countNativeReason(stats.fallback, "no_native_harness");
            return typeScript();
        }
        const native = getNativeRolloutBackend();
        if (!native) {
            countNativeReason(stats.fallback, "no_library");
            return typeScript();
        }
        if (this.nativeRefusal(native, root, unit, cache)) return typeScript();
        const captureMaterial = this.captureA19Material && horizonMode === "turns";
        const start = this.nativeStart();
        const input = this.nativeBankInput(
            root,
            unit,
            candidates,
            seedBase,
            horizonMode,
            rolloutCount,
            deadlineAt,
            turnHorizon,
            boundHopelessTails,
            captureMaterial,
            start,
            complementaryR2,
        );
        if (this.nativeMode === "shadow") {
            // TypeScript has no counterpart to compare a net's bank with.
            if (this.leafNet) return typeScript();
            return this.shadowNativeBank(native, root, unit, candidates, input, typeScript, captureMaterial);
        }
        const reuse =
            this.nativeRolloutReuse && root.json !== undefined
                ? { cache: this.nativeRolloutReuse, root: root.json }
                : undefined;
        const result = this.playNatively(native, root, unit, () =>
            runNativeBank(native, root.handle!, reuse ? { ...input, reuse } : input),
        );
        if (!result) return typeScript();
        if (reuse) {
            for (const record of result.records) {
                if (!record.reused) continue;
                stats.reusedPairs += 1;
                stats.reusedTurns += record.turns;
            }
        }
        if (result.stop !== "done") {
            if (result.stop === "turn_budget") this.assertBeforeDecisionDeadline(deadlineAt);
            throw new SearchDecisionDeadlineExceeded();
        }
        if (captureMaterial) {
            this.a19MaterialEvidence = {
                unitId: unit.getId(),
                candidates,
                means: result.means,
                materials: result.materials,
                rolloutCount,
            };
        }
        if (this.keepScored && horizonMode === "turns") {
            const { played } = native.flags;
            const values = candidates.map((_, index) =>
                result.records
                    .slice(index * rolloutCount, (index + 1) * rolloutCount)
                    .filter((record) => record.flags === played)
                    .map((record) => record.value),
            );
            this.lastTurnsBank = {
                sums: values.map((row) => row.reduce((sum, value) => sum + value, 0)),
                completed: values.map((row, index) => (result.means[index] === -Infinity ? 0 : row.length)),
            };
        }
        return result.means;
    }
    /** Why the library cannot play this root, counted; undefined once its board is loaded. */
    private nativeRefusal(
        native: INativeRolloutBackend,
        root: NativeRootScope,
        unit: Unit,
        cache?: SearchRolloutCache,
    ): string | undefined {
        const stats = this.nativeStats;
        let bankRefusal = this.nativeBankRefusal(root, cache);
        if (!bankRefusal && this.replyModel && !native.playsReplies) bankRefusal = "reply_model";
        if (!bankRefusal && this.leafNet && !native.fightNet) bankRefusal = "fight_net";
        if (bankRefusal) {
            countNativeReason(stats.fallback, bankRefusal);
            return bankRefusal;
        }
        let rootRefusal: string | undefined;
        try {
            rootRefusal = this.openNativeRoot(native, root, unit);
        } catch (error) {
            disableNativeRollouts(error);
            rootRefusal = "circuit";
        }
        if (rootRefusal) {
            if (!root.counted) {
                root.counted = true;
                countNativeReason(stats.rootFallback, rootRefusal);
            }
            countNativeReason(stats.fallback, rootRefusal.split(":")[0]);
        }
        return rootRefusal;
    }
    /** The id counters a native call starts from. */
    private nativeStart(): { uuid: number; summon: number } {
        return {
            uuid: captureDeterministicRandomState().uuidSequence,
            summon: this.deps.nativeHarness?.getSummonSequence?.() ?? 0,
        };
    }
    /**
     * One call on the loaded root, which leaves the driver as a TypeScript bank does. Undefined, counted, when the library
     * refuses it; a result whose `stop` is not "done" was cut by the deadline or the turn budget.
     */
    private playNatively<Result extends INativeCallResult>(
        native: INativeRolloutBackend,
        root: NativeRootScope,
        unit: Unit,
        call: () => Result,
    ): Result | undefined {
        const stats = this.nativeStats;
        const startedAt = performance.now();
        let result: Result;
        try {
            result = call();
        } catch (error) {
            if (!native.isRefusal(error)) {
                disableNativeRollouts(error);
                countNativeReason(stats.fallback, "circuit");
                return undefined;
            }
            const message = (error as Error).message;
            countNativeReason(stats.fallback, `refused:${nativeReason(message)}`);
            if (message.startsWith("unsupported request")) {
                root.refused = `request:${nativeReason(message)}`;
                stats.precheckMisses += 1;
            }
            return undefined;
        }
        if (result.stop !== "done" && result.stop !== "deadline" && result.stop !== "turn_budget") {
            countNativeReason(stats.fallback, `stop:${result.stop}`);
            return undefined;
        }
        stats.nativeBanks += 1;
        stats.nativeCalls += result.calls;
        stats.nativeBankMs += performance.now() - startedAt;
        stats.nativeTurns += result.turns;
        this.counters.rolloutTurnsTotal += result.turns;
        if (result.played) this.rolloutEnemyTeam = otherTeam(unit.getTeam());
        this.finishedSim = false;
        this.finishedWinningTeam = null;
        this.installNativeRandomSentinel(result.uuid);
        root.afterNative = true;
        if (result.stop !== "done") countNativeReason(stats.stops, result.stop);
        return result;
    }
    /** Driver-level reasons a bank stays in TypeScript: research terms the library does not play. */
    private nativeBankRefusal(root: NativeRootScope, rolloutCache: SearchRolloutCache | undefined): string | undefined {
        if (rolloutCache !== undefined) return "rollout_cache";
        if (this.oppModel) return "opp_model";
        if (this.lateRangedFinishWeight !== 0 || this.pureRangedTerminalWeight !== 0) return "research_leaf";
        for (const leaf of this.learnedV2ByTeam.values()) if (leaf) return "per_team_leaf";
        const leaf = nativeLeafKind(this.learnedV2, this.learned);
        if (leaf.startsWith("leaf:")) return leaf;
        if (this.teamScope !== null || this.observeOnly) return "team_scope";
        if (!this.deps.nativeHarness) return "no_native_harness";
        // A tool that wraps the rollout loop or the rollout policy (sample recorders, audits, layer logs) reads
        // TypeScript rollouts, which a native bank never runs.
        const driver = this as unknown as Record<string, unknown>;
        for (const [name, loaded] of LOADED_ROLLOUT_LOOP) if (driver[name] !== loaded) return `hooked:${name}`;
        return nativePolicyHook();
    }
    /**
     * The root's board, loaded once for every bank of this search: both teams' rollout policies, the AI environment, the
     * library's pre-check (microseconds), then the export and the loader. A refusal marks the root.
     */
    private openNativeRoot(native: INativeRolloutBackend, root: NativeRootScope, unit: Unit): string | undefined {
        if (root.refused) return root.refused;
        if (root.handle) return undefined;
        const policies: Record<string, { version: "v0.1" | "v0.8" }> = {};
        const profiles: Record<string, INativeArmyProfile | null> = {};
        for (const team of [1, 2] as TeamType[]) {
            const policy = nativeTeamPolicy(this.deps.strategyForTeam(team));
            if (typeof policy === "string") return (root.refused = policy);
            policies[String(team)] = { version: policy.version };
            profiles[String(team)] = nativeArmyProfile(policy, this.deps.unitsHolder, team);
        }
        const environment = nativeEnvironmentRefusal();
        if (environment) return (root.refused = environment);
        const battle = {
            unitsHolder: this.deps.unitsHolder,
            grid: this.deps.grid,
            fightProperties: this.deps.fightProperties,
        };
        const policy = Object.values(policies).some(({ version }) => version === "v0.8") ? "v0.8" : "v0.1";
        const precheck = native.refusal(policy, battle);
        if (precheck) return (root.refused = `precheck:${precheck}`);
        const harness = this.deps.nativeHarness!;
        let json: string;
        try {
            json = native.exportState(
                { ...battle, attackHandler: this.deps.attackHandler },
                {
                    rng: 0,
                    activeUnitId: unit.getId(),
                    uuidSequence: captureDeterministicRandomState().uuidSequence,
                    ...(harness.seed === undefined ? {} : { seed: harness.seed }),
                    summonSequence: harness.getSummonSequence?.() ?? 0,
                    armyProfile: profiles,
                },
            );
        } catch (error) {
            this.nativeStats.precheckMisses += 1;
            return (root.refused = `export:${nativeReason((error as Error).message)}`);
        }
        try {
            root.handle = native.engine.load(json);
        } catch (error) {
            if (!native.isRefusal(error)) throw error;
            this.nativeStats.precheckMisses += 1;
            return (root.refused = `load:${nativeReason((error as Error).message)}`);
        }
        root.json = json;
        root.policies = policies;
        this.nativeStats.nativeRoots += 1;
        installNativeActiveUnitSentinel(this.deps, () => this.nativeStats);
        return undefined;
    }
    /** The bank's request inputs, as the TypeScript loop would play it. */
    private nativeBankInput(
        root: NativeRootScope,
        unit: Unit,
        candidates: readonly ISearchCandidate[],
        seedBase: number,
        horizonMode: HorizonMode,
        rolloutCount: number,
        deadlineAt: number | null,
        turnHorizon: number,
        boundHopelessTails: boolean | ISearchSelectionBoundPlan,
        captureMaterial: boolean,
        start: { uuid: number; summon: number },
        complementaryR2: boolean,
    ): INativeBankInput {
        const boundTails =
            boundHopelessTails &&
            (!captureMaterial || (typeof boundHopelessTails === "object" && this.a19MaterialArbitration === "ties"));
        return {
            actor: unit.getId(),
            actingTeam: unit.getTeam(),
            candidates,
            seedBase,
            horizonMode,
            turnHorizon,
            rolloutCount,
            chance: complementaryR2 && rolloutCount <= 2 ? "antithetic" : "plain",
            leaf: {
                kind: nativeLeafKind(this.learnedV2, this.learned) as "v2" | "v1" | "material",
                exactTerminal: this.exactTerminalResults,
            },
            policies: root.policies!,
            soleAbominationDefend: this.soleAbominationArmageddonDefendPolicy,
            harness: this.deps.nativeHarness!,
            start,
            captureMaterial,
            tails: boundTails
                ? {
                      selectionBounds:
                          typeof boundHopelessTails === "object"
                              ? new SearchSelectionBounds(boundHopelessTails)
                              : undefined,
                      margin:
                          typeof boundHopelessTails === "object" && boundHopelessTails.tailMargin !== undefined
                              ? exactSelectionTailMargin(rolloutCount, boundHopelessTails.tailMargin)
                              : this.hopelessTailMargin(),
                  }
                : undefined,
            turnLimit: this.rolloutTurnLimit,
            turnsBefore: this.counters.rolloutTurnsTotal,
            deadlineAt,
            ...(this.replyModel ? { reply: this.replyModel } : {}),
            ...(this.leafNet ? { net: this.leafNet } : {}),
        };
    }
    /** Shadow mode: the TypeScript bank decides; a sampled bank is replayed natively and compared. */
    private shadowNativeBank(
        native: INativeRolloutBackend,
        root: NativeRootScope,
        unit: Unit,
        candidates: readonly ISearchCandidate[],
        input: INativeBankInput,
        typeScript: () => number[],
        captureMaterial: boolean,
    ): number[] {
        const stats = this.nativeStats;
        const rate = this.nativeShadowRate;
        const sample = rate >= 1 || (rate > 0 && this.nativeShadowTick++ % Math.max(1, Math.round(1 / rate)) === 0);
        const turnsBefore = this.counters.rolloutTurnsTotal;
        const rollouts: INativeShadowRollout[] = [];
        let means: number[] | undefined;
        let thrown: unknown;
        let threw = false;
        this.nativeShadowRollouts = sample ? rollouts : undefined;
        try {
            means = typeScript();
        } catch (error) {
            thrown = error;
            threw = true;
        } finally {
            this.nativeShadowRollouts = undefined;
        }
        if (sample) {
            const ts = {
                means,
                materials: captureMaterial && !threw ? this.a19MaterialEvidence?.materials : undefined,
                threw,
                turns: this.counters.rolloutTurnsTotal - turnsBefore,
                uuid: captureDeterministicRandomState().uuidSequence,
                rollouts,
            };
            try {
                const result = runNativeBank(native, root.handle!, { ...input, deadlineAt: null });
                const verdict = compareNativeShadowBank(native.flags, ts, result, input.start, captureMaterial);
                stats.shadowBanks += 1;
                stats.shadowRollouts += verdict.rollouts;
                stats.shadowRolloutMismatches += verdict.rolloutMismatches;
                stats.shadowSkipped += verdict.skipped;
                if (verdict.fails.length) {
                    stats.shadowMismatches += 1;
                    reportNativeShadowMismatch(
                        root,
                        `seed=${this.match.seed ?? "?"} lap=${this.deps.fightProperties.getCurrentLap()} unit=${unit.getName()} mode=${input.horizonMode} R=${input.rolloutCount} calls=${result.calls}`,
                        verdict.fails,
                        result.requests,
                    );
                } else if (
                    !threw &&
                    result.calls === 1 &&
                    input.horizonMode === "turns" &&
                    (candidates.length >= 3 || input.reply)
                ) {
                    offerNativeFixtureBank(
                        root,
                        result.requests[0] as { chance?: string; reply?: object },
                        nativeFixtureExpected(
                            native.flags,
                            ts,
                            candidates,
                            input.rolloutCount,
                            input.start,
                            input.harness.summonScope,
                            captureMaterial,
                        ),
                    );
                }
            } catch (error) {
                if (native.isRefusal(error)) {
                    countNativeReason(stats.fallback, `shadow_refused:${nativeReason((error as Error).message)}`);
                } else {
                    disableNativeRollouts(error);
                }
            }
        }
        if (threw) throw thrown;
        return means!;
    }
    /** Shadow mode: one TypeScript rollout with what its native replay must reproduce. */
    private rolloutRecordedForShadow(
        unit: Unit,
        cand: ISearchCandidate,
        seedBase: number,
        r: number,
        horizonMode: HorizonMode,
        deadlineAt: number | null,
        turnHorizon: number,
        complementaryR2: boolean,
    ): number {
        const turnsBefore = this.counters.rolloutTurnsTotal;
        const record: INativeShadowRollout = {
            candidate: cand,
            r,
            aborted: true,
            turns: 0,
            uuid: 0,
            summon: 0,
            winner: -1,
        };
        this.nativeShadowRollouts?.push(record);
        try {
            const value = this.rollout(unit, cand, seedBase, r, horizonMode, deadlineAt, turnHorizon, complementaryR2);
            record.value = value;
            record.aborted = false;
            return value;
        } finally {
            record.turns = this.counters.rolloutTurnsTotal - turnsBefore;
            record.uuid = captureDeterministicRandomState().uuidSequence;
            record.summon = this.deps.nativeHarness?.getSummonSequence?.() ?? 0;
            record.winner = this.finishedSim ? (this.finishedWinningTeam ?? 0) : -1;
            if (!record.aborted && Number.isFinite(record.value)) {
                let ours = 0;
                let enemy = 0;
                for (const remaining of this.deps.unitsHolder.getAllUnits().values()) {
                    if (remaining.isDead()) continue;
                    const strength =
                        (remaining.getExp() * remaining.getCumulativeHp()) / Math.max(1, remaining.getMaxHp());
                    if (remaining.getTeam() === unit.getTeam()) ours += strength;
                    else enemy += strength;
                }
                record.material = 0.5 * (1 + (ours - enemy) / (ours + enemy + 1000));
            }
        }
    }
    /**
     * After a native bank TypeScript would leave the last rollout's stream installed; the native bank leaves the stream
     * it found, behind a sentinel that counts (HOC_NATIVE_SENTINELS=throw: refuses) a draw nothing should make.
     */
    private installNativeRandomSentinel(uuidSequence: number): void {
        const current = getDeterministicRandomSource() as
            (RandomSource & { nativeSentinelOf?: RandomSource }) | undefined;
        const underlying = current?.nativeSentinelOf ?? current;
        const stats = this.nativeStats;
        const sentinel = Object.assign(
            (): number => {
                stats.leftoverDraws += 1;
                if (nativeSentinelsThrow())
                    throw new Error("native rollouts: a draw from the stream a TypeScript bank leaves");
                return underlying ? underlying() : Math.random();
            },
            { nativeSentinelOf: underlying },
        );
        restoreDeterministicRandomState({ source: sentinel, uuidSequence });
    }
    private effectiveDecisionDeadlineMs(): number | null {
        return this.decisionDeadlineOverrideMs ?? this.decisionDeadlineMs;
    }
    private assertBeforeDecisionDeadline(deadlineAt: number | null): void {
        if (this.rolloutTurnLimit !== null && this.counters.rolloutTurnsTotal > this.rolloutTurnLimit) {
            this.decisionBudgetExceeded = true;
            throw new SearchDecisionDeadlineExceeded();
        }
        if (deadlineAt !== null && performance.now() >= deadlineAt) {
            throw new SearchDecisionDeadlineExceeded();
        }
    }
    /**
     * One rollout: apply the candidate through the real engine, close the turn, then let BOTH sides play
     * their real policies forward to the horizon; return the leaf P(win) for the acting team.
     * Paired seeds: rollout r reseeds the private stream identically for every candidate.
     */
    private rollout(
        unit: Unit,
        cand: ISearchCandidate,
        seedBase: number,
        r: number,
        horizonMode: HorizonMode,
        deadlineAt: number | null = null,
        turnHorizon = this.horizon,
        complementaryR2 = false,
    ): number {
        this.assertBeforeDecisionDeadline(deadlineAt);
        setDeterministicRandomSource(makeRng((seedBase + r * 0x9e3779b1) >>> 0));
        this.finishedSim = false;
        this.finishedWinningTeam = null;
        this.deps.setActiveUnitId(unit.getId());
        const actingTeam = unit.getTeam();
        this.rolloutEnemyTeam = otherTeam(actingTeam);
        const startLap = this.deps.fightProperties.getCurrentLap();
        const isIncumbent = cand.kind === "incumbent";
        const reply = this.replyModel ? { seedBase, r, acting: actingTeam, turn: 0, calls: 0, cost: 0 } : null;
        if (reply) this.replyRollout = reply;

        // ply 0 — the candidate itself.
        // Match the measured candidate's stream at its first engine action, after restoring the actor.
        // Leaf/reply/lap probes and explicit R4 rollback retain their original independent streams.
        if (complementaryR2) {
            setDeterministicRandomSource(
                makeSearchChanceStream(seedBase, r, "actor-antithetic", this.deps, this.chanceHashCache),
            );
        }
        let didSomething = false;
        for (const a of cand.actions) {
            this.assertBeforeDecisionDeadline(deadlineAt);
            if (this.finishedSim) {
                break;
            }
            const result = this.deps.engine.apply(a);
            this.assertBeforeDecisionDeadline(deadlineAt);
            if (!result.completed && a.type !== "select_attack_type") {
                if (!isIncumbent) {
                    return -Infinity; // enumerated candidates are legal by construction; a rejection is a bug
                }
                continue; // the real loop applies the incumbent's remaining actions past a rejection — mirror it
            }
            if (result.completed && a.type !== "select_attack_type") {
                didSomething = true;
            }
            this.processEvents(result.events);
        }
        if (isIncumbent && !didSomething) {
            return -Infinity; // nothing landed: battle_engine's recovery would replace this turn anyway
        }
        if (!this.finishedSim && this.deps.getActiveUnitId() === unit.getId()) {
            this.assertBeforeDecisionDeadline(deadlineAt);
            if (!didSomething) {
                this.processEvents(this.deps.engine.apply({ type: "defend_turn", unitId: unit.getId() }).events);
            }
            if (this.deps.getActiveUnitId() === unit.getId()) {
                const end = this.deps.engine.apply({ type: "end_turn", unitId: unit.getId(), reason: "manual" });
                this.processEvents(end.events);
                if (!end.completed) {
                    this.deps.setActiveUnitId("");
                }
            }
        }

        // roll forward — both sides play their real policies.
        const enemyTeam = otherTeam(actingTeam);
        const cap =
            horizonMode === "leaf"
                ? 0
                : horizonMode === "lap"
                  ? MAX_LAP_HORIZON_TURNS
                  : horizonMode === "reply"
                    ? MAX_REPLY_HORIZON_TURNS
                    : turnHorizon;
        let turns = 0;
        while (!this.finishedSim && turns < cap) {
            this.assertBeforeDecisionDeadline(deadlineAt);
            if (horizonMode === "lap" && this.deps.fightProperties.getCurrentLap() > startLap) {
                break; // the lap flipped — the hourglass queue has fully resolved
            }
            if (!this.deps.getActiveUnitId()) {
                this.simAdvance();
                if (this.finishedSim || !this.deps.getActiveUnitId()) {
                    break;
                }
            }
            const activeId = this.deps.getActiveUnitId();
            const au = this.deps.unitsHolder.getAllUnits().get(activeId);
            if (!au || au.isDead()) {
                this.deps.setActiveUnitId("");
                continue;
            }
            if (reply) {
                reply.turn += 1;
                reply.cost = 0;
            }
            this.simPlayTurn(au);
            turns += 1;
            this.counters.rolloutTurnsTotal += 1 + (reply?.cost ?? 0);
            if (horizonMode === "reply" && au.getTeam() === enemyTeam) {
                break; // the opponent has replied once — the shelved lookahead's horizon
            }
        }
        this.assertBeforeDecisionDeadline(deadlineAt);
        const value = this.leafValue(actingTeam);
        this.assertBeforeDecisionDeadline(deadlineAt);
        return value;
    }
    /** Leaf eval as P(win) for `team`: learned logistic value when configured, else normalized material. */
    private leafValue(team: TeamType): number {
        if (this.exactTerminalResults && this.finishedSim && this.finishedWinningTeam !== null) {
            if (this.finishedWinningTeam === PBTypes.TeamVals.NO_TEAM) return 0.5;
            return this.finishedWinningTeam === team ? 1 : 0;
        }
        const teamV2 = this.learnedV2ByTeam.get(team) ?? null;
        const effectiveV2 = teamV2 ?? this.learnedV2;
        const model = effectiveV2 ?? this.learned;
        if (model) {
            const f = effectiveV2
                ? fillValueFeaturesV2(
                      this.leafFeatures,
                      this.deps.unitsHolder,
                      this.deps.fightProperties,
                      team,
                      this.leafFeatureScratch,
                  )
                : fillValueFeatures(
                      this.leafFeatures,
                      this.deps.unitsHolder,
                      this.deps.fightProperties,
                      team,
                      this.leafFeatureScratch,
                  );
            let z = model.b;
            for (let i = 0; i < f.length; i += 1) {
                z += model.w[i] * f[i];
            }
            if (this.lateRangedFinishWeight > 0 || this.pureRangedTerminalWeight > 0) {
                z += this.researchLeafLogitAdjustment(team);
            }
            return 1 / (1 + Math.exp(-z));
        }
        let ours = 0;
        let enemy = 0;
        for (const u of this.deps.unitsHolder.getAllUnits().values()) {
            if (u.isDead()) {
                continue;
            }
            if (u.getTeam() === team) {
                ours += u.getCumulativeHp();
            } else {
                enemy += u.getCumulativeHp();
            }
        }
        const material = 0.5 * (1 + (ours - enemy) / (ours + enemy + 1));
        if (this.lateRangedFinishWeight === 0 && this.pureRangedTerminalWeight === 0) {
            return material;
        }
        const z = Math.log(material / (1 - material)) + this.researchLeafLogitAdjustment(team);
        return 1 / (1 + Math.exp(-z));
    }
    private researchLeafLogitAdjustment(team: TeamType): number {
        return this.finishPressureLogitAdjustment(team) + this.pureRangedTerminalLogitAdjustment(team);
    }
    private finishPressureLogitAdjustment(team: TeamType): number {
        if (this.lateRangedFinishWeight === 0) {
            return 0;
        }
        this.onFightReady();
        const state = this.finishPressureState;
        const currentLap = this.deps.fightProperties.getCurrentLap();
        if (!state || state.initialBoardRangedness === 0 || finishPressureProximity(currentLap) === 0) {
            return 0;
        }
        const feature = finishPressureForSide(state, this.deps.unitsHolder, team, currentLap);
        const adjustment = this.lateRangedFinishWeight * feature;
        this.counters.finishPressureLeaves += 1;
        if (feature > 0) {
            this.counters.finishPressureNonzeroLeaves += 1;
        }
        this.counters.finishPressureLogitSum += adjustment;
        return adjustment;
    }
    private pureRangedTerminalLogitAdjustment(team: TeamType): number {
        if (this.pureRangedTerminalWeight === 0) {
            return 0;
        }
        this.onFightReady();
        const state = this.pureRangedTerminalState;
        if (!state?.eligible) {
            return 0;
        }
        const feature = pureRangedTerminalAdvantage(
            state,
            this.deps.unitsHolder,
            team,
            this.deps.fightProperties.getCurrentLap(),
        );
        const adjustment = this.pureRangedTerminalWeight * feature;
        this.counters.pureRangedTerminalLeaves += 1;
        if (feature !== 0) {
            this.counters.pureRangedTerminalNonzeroLeaves += 1;
        }
        this.counters.pureRangedTerminalLogitSum += adjustment;
        return adjustment;
    }
    // ---- simulated turn plumbing (mirrors lookahead.ts / battle_engine's loop, minus recording) ----
    private simPlayTurn(unit: Unit): void {
        // SEARCH_OPP_MODEL: the searched side keeps its true self-model; only the enemy is re-modelled.
        const teamStrategy =
            this.oppModel && unit.getTeam() === this.rolloutEnemyTeam
                ? this.oppModel
                : this.deps.strategyForTeam(unit.getTeam());
        // Rollouts must model the same controller that will own this future live turn. In particular,
        // an opponent model or team v0.8+a13 policy must never steer an active AI-Driven stack.
        const strat = isMindlessAiUnit(unit) ? getAIStrategy(MINDLESS_AI_VERSION) : teamStrategy;
        const id = unit.getId();
        let decided: GameAction[];
        try {
            const matrix = this.deps.grid.getMatrix();
            // Search itself is intentionally non-recursive, so future same-team turns normally use the native
            // strategy. Stateful Armageddon policies must therefore recur here exactly as they do in live play.
            // The strict sole-Abomination policy is the only defend policy left; the opponent keeps its configured
            // model.
            decided = this.shouldUseSoleAbominationArmageddonDefend(unit)
                ? [{ type: "defend_turn", unitId: id }]
                : strat.decideTurn(unit, {
                      grid: this.deps.grid,
                      matrix,
                      unitsHolder: this.deps.unitsHolder,
                      pathHelper: this.deps.pathHelper,
                      decisionPathCatalog: createDecisionPathCatalog(
                          this.deps.grid,
                          this.deps.pathHelper,
                          unit,
                          matrix,
                      ),
                      attackHandler: this.deps.attackHandler,
                      fightProperties: this.deps.fightProperties,
                      decisionOrigin: "rollout",
                  });
        } catch {
            decided = [];
        }
        if (
            this.replyModel &&
            decided.length !== 0 &&
            strat === teamStrategy &&
            !this.shouldUseSoleAbominationArmageddonDefend(unit) &&
            isNativeV08Strategy(strat)
        ) {
            decided = this.replyLookahead(unit, decided);
        }
        let didSomething = false;
        for (const a of decided) {
            if (this.finishedSim) {
                break;
            }
            const r = this.deps.engine.apply(a);
            if (r.completed && a.type !== "select_attack_type") {
                didSomething = true;
            }
            this.processEvents(r.events);
        }
        if (!this.finishedSim && this.deps.getActiveUnitId() === id && !didSomething) {
            this.recoverNoopTurn(unit);
        }
        if (!this.finishedSim && this.deps.getActiveUnitId() === id) {
            const end = this.deps.engine.apply({ type: "end_turn", unitId: id, reason: "manual" });
            this.processEvents(end.events);
            if (!end.completed) {
                this.deps.setActiveUnitId("");
            }
        }
    }
    /**
     * Replace an enemy's script move in a finalist's rollout with its look-ahead's choice (./search_reply_model.ts).
     * Every game of the look-ahead starts from this state and is undone; the rollout, its chance stream and its counters
     * go on exactly as they were (rollout.zig replyLookahead plays it on a copy of the state).
     */
    private replyLookahead(unit: Unit, decided: GameAction[]): GameAction[] {
        const ctx = this.replyRollout!;
        const model = this.replyModel!;
        if (
            unit.getTeam() === ctx.acting ||
            unit.getAttackType() === PBTypes.AttackVals.RANGE ||
            ctx.turn > model.first
        ) {
            return decided;
        }
        ctx.calls += 1;
        const matrix = this.deps.grid.getMatrix();
        const context: IDecisionContext = {
            grid: this.deps.grid,
            matrix,
            unitsHolder: this.deps.unitsHolder,
            pathHelper: this.deps.pathHelper,
            decisionPathCatalog: createDecisionPathCatalog(this.deps.grid, this.deps.pathHelper, unit, matrix),
            attackHandler: this.deps.attackHandler,
            fightProperties: this.deps.fightProperties,
            decisionOrigin: "rollout",
        };
        const candidates = enumerateCandidates(unit, context, decided, REPLY_ENUMERATION).candidates;
        if (candidates.length < 2) return decided;
        const seed = replySeed(ctx.seedBase, ctx.r, ctx.calls);
        const snapshot = snapshotBattle(this.deps.unitsHolder, this.deps.grid, this.deps.fightProperties);
        const savedStats = this.deps.captureDamageStats();
        const restoreAuxiliaryState = this.deps.captureAuxiliaryState?.();
        const savedRandom = captureDeterministicRandomState();
        const saved = {
            finishedSim: this.finishedSim,
            finishedWinningTeam: this.finishedWinningTeam,
            rolloutEnemyTeam: this.rolloutEnemyTeam,
            activeUnitId: this.deps.getActiveUnitId(),
            turnsTotal: this.counters.rolloutTurnsTotal,
            turnLimit: this.rolloutTurnLimit,
        };
        const undo = (): void => {
            restoreBattle(snapshot, this.deps.unitsHolder, this.deps.grid, this.deps.fightProperties);
            this.deps.restoreDamageStats(savedStats);
            restoreAuxiliaryState?.();
            this.finishedSim = saved.finishedSim;
            this.finishedWinningTeam = saved.finishedWinningTeam;
            this.rolloutEnemyTeam = saved.rolloutEnemyTeam;
            this.deps.setActiveUnitId(saved.activeUnitId);
        };
        let cost = 0;
        let choice = 0;
        // The nested games play the script, with no budget or deadline of their own (rollout.zig: a fresh Control); the
        // outer rollout pays for them after the turn.
        this.replyModel = null;
        this.rolloutTurnLimit = null;
        try {
            // Every candidate scored by the leaf after its own move (rollout.zig: horizon leaf, rollout 0).
            const leaf: number[] = [];
            for (const cand of candidates) {
                leaf.push(this.rollout(unit, cand, seed, 0, "leaf", null, 0));
                undo();
                cost += 1;
            }
            // The script's move and the best others by the leaf (first on ties), played REPLY_ROLLOUTS times.
            const short = [0];
            while (short.length < REPLY_SHORTLIST) {
                let best = -1;
                for (let i = 1; i < leaf.length; i += 1) {
                    if (short.includes(i) || leaf[i] === -Infinity) continue;
                    if (best < 0 || leaf[i] > leaf[best]) best = i;
                }
                if (best < 0) break;
                short.push(best);
            }
            if (short.length >= 2) {
                const means = short.map((index) => {
                    let sum = 0;
                    for (let r = 0; r < REPLY_ROLLOUTS; r += 1) {
                        const before = this.counters.rolloutTurnsTotal;
                        const value = this.rollout(unit, candidates[index], seed, r, "turns", null, model.horizon);
                        cost += this.counters.rolloutTurnsTotal - before;
                        undo();
                        // scoreCandidates: a rejected candidate's remaining rollouts are skipped.
                        if (value === -Infinity || Number.isNaN(value)) return -Infinity;
                        sum += value;
                    }
                    return sum / REPLY_ROLLOUTS;
                });
                let best = 0;
                for (let j = 1; j < means.length; j += 1) if (means[j] > means[best]) best = j;
                if (best !== 0 && means[best] - means[0] > REPLY_GATE) choice = short[best];
            }
        } finally {
            this.replyModel = model;
            this.rolloutTurnLimit = saved.turnLimit;
            undo();
            restoreDeterministicRandomState(savedRandom);
            this.counters.rolloutTurnsTotal = saved.turnsTotal;
        }
        ctx.cost += cost;
        return choice === 0 ? decided : [...candidates[choice].actions];
    }
    private simAdvance(): void {
        this.advanceQueue();
        if (
            !this.finishedSim &&
            !this.deps.getActiveUnitId() &&
            forceStalledLap(this.deps.fightProperties, this.deps.unitsHolder)
        ) {
            this.advanceQueue();
        }
    }
    private advanceQueue(): void {
        const holder = this.deps.unitsHolder;
        const maxAttempts = holder.getAllUnits().size + 2;
        for (let i = 0; i < maxAttempts && !this.finishedSim && !this.deps.getActiveUnitId(); i += 1) {
            const result = this.deps.turnEngine.advanceAfterNoActiveUnit({
                damageDealtThisLap: this.deps.damageDealtThisLap(),
            });
            this.processEvents(result.events);
            if (result.fightFinished) {
                this.finishedSim = true;
                return;
            }
            if (this.deps.getActiveUnitId()) {
                return;
            }
            if (!result.events.length && this.deps.fightProperties.getUpNextQueueSize() === 0) {
                break;
            }
        }
    }
    private recoverNoopTurn(unit: Unit): void {
        const id = unit.getId();
        const advance = advanceTowardEnemyAction(unit, this.deps.grid, this.deps.unitsHolder, this.deps.pathHelper);
        let advanced = false;
        if (advance && !this.finishedSim && this.deps.getActiveUnitId() === id) {
            const result = this.deps.engine.apply(advance);
            advanced = result.completed;
            this.processEvents(result.events);
        }
        if (!advanced && !this.finishedSim && this.deps.getActiveUnitId() === id) {
            this.processEvents(this.deps.engine.apply({ type: "defend_turn", unitId: id }).events);
        }
    }
    private processEvents(events: GameEvent[]): void {
        for (const event of events) {
            if (event.type === "turn_completed") {
                if (this.deps.getActiveUnitId() === event.unitId) {
                    this.deps.setActiveUnitId("");
                }
            } else if (event.type === "next_unit_selected") {
                this.deps.setActiveUnitId(event.unitId);
            } else if (event.type === "fight_finished") {
                this.deps.setActiveUnitId("");
                this.finishedSim = true;
                this.finishedWinningTeam = event.winningTeam;
            } else if (event.type === "unit_destroyed") {
                if (this.deps.getActiveUnitId() === event.unitId) {
                    this.deps.setActiveUnitId("");
                }
            }
        }
    }
    /** Stable per-decision seed from match + semantic battle state, never from crypto-generated identities. */
    private simSeed(unit: Unit): number {
        const unitState = (candidate: Unit): string => {
            const cell = candidate.getBaseCell();
            return [
                candidate.getTeam(),
                candidate.getName(),
                cell.x,
                cell.y,
                candidate.getHp(),
                candidate.getAmountAlive(),
                candidate.getAmountDied(),
                candidate.getRangeShots(),
                candidate.getAttackTypeSelection(),
                candidate.getResponded() ? 1 : 0,
                candidate.isOnHourglass() ? 1 : 0,
                candidate.hasMovedThisTurn() ? 1 : 0,
            ].join(":");
        };
        const allUnits = [...this.deps.unitsHolder.getAllUnits().values()].map(unitState).sort();
        const fight = this.deps.fightProperties;
        return hashSimulationParts(
            "search-decision",
            this.match.seed ?? 0,
            fight.getCurrentLap(),
            fight.getGridType(),
            fight.getPreviousTurnTeam(),
            fight.getAlreadyMadeTurnSize(),
            fight.getHourglassQueueSize(),
            fight.getMoralePlusQueueSize(),
            fight.getMoraleMinusQueueSize(),
            fight.getUpNextQueueSize(),
            unitState(unit),
            ...allUnits,
        );
    }
}

/** The rollout loop's own methods as loaded (SearchDriver.nativeBankRefusal compares a driver's with them). */
const LOADED_ROLLOUT_LOOP: ReadonlyMap<string, unknown> = new Map(
    ["rollout", "scoreCandidatesInTypeScript", "simPlayTurn"]
        .filter((name) => name in SearchDriver.prototype)
        .map((name) => [name, (SearchDriver.prototype as unknown as Record<string, unknown>)[name]]),
);

const otherTeam = (team: TeamType): TeamType =>
    team === PBTypes.TeamVals.LEFT ? PBTypes.TeamVals.RIGHT : PBTypes.TeamVals.LEFT;
