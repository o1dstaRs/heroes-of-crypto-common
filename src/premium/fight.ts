import { captureAITargetMemory, restoreAITargetMemory } from "../ai/ai";
import type { IDecisionContext } from "../ai/ai_strategy";
import { enumerateCandidates, type IEnumeratedCandidate } from "../ai/candidates";
import { DEFAULT_AI_VERSION } from "../ai/index";
import { createAIStrategy } from "../ai/ranked_profile";
import type { GameAction } from "../engine/actions";
import { FightStateManager } from "../fights/fight_state_manager";
import { PBTypes } from "../generated/protobuf/v1/types";
import { getCellForPosition, isCellWithinGrid } from "../grid/grid_math";
import { makeRng } from "../simulation/army";
import { restoreBattle, snapshotBattle } from "../simulation/battle_snapshot";
import { SearchRollbackError } from "../simulation/search_driver";
import { isInterceptedThrownSpell, isTargetedSpellLineOfSightClear } from "../spells/spell_helper";
import type { Unit } from "../units/unit";
import {
    captureDeterministicRandomState,
    restoreDeterministicRandomState,
    setDeterministicRandomSource,
} from "../utils/lib";
import type { XY } from "../utils/math";
import { sha256Bytes } from "../ai/placement/sha256";

import { premiumArtifactTurnReasons } from "./artifact_advice";
import { hasClearPremiumAttackAdvantage } from "./candidate_comparison";
import { premiumInterceptedShotLabel, premiumRangeShot, type PremiumShotInterception } from "./shot_interception";
import {
    premiumAssessmentReasons,
    premiumMainAction as mainAction,
    premiumTurnAssessment,
    type PremiumTurnAssessment,
} from "./turn_assessment";

export interface IPremiumTurnAdvice {
    sequence: number;
    lap: number;
    unitId: string;
    status: "ready" | "waiting" | "automatic" | "unavailable";
    options: IPremiumTurnOption[];
}

export interface IPremiumTurnOption {
    id: string;
    label: string;
    reasons: string[];
    actions: GameAction[];
    assessment?: PremiumTurnAssessment;
}

const cellLabel = (cell: XY): string => `(${cell.x}, ${cell.y})`;
export const premiumOptionIdentity = (candidate: IEnumeratedCandidate): string => {
    if (!mainAction(candidate)) return "";
    return JSON.stringify(candidate.actions, (_key: string, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
            : value,
    );
};

/** The option's stable id: the first 16 hex digits of its identity's SHA-256 (as the server always issued them). */
export const premiumOptionId = (candidate: IEnumeratedCandidate): string =>
    Array.from(sha256Bytes(premiumOptionIdentity(candidate)).subarray(0, 8), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");

const rankAlternative = (candidate: IEnumeratedCandidate): number =>
    candidate.features.expectedKill * 1e9 +
    Math.max(0, candidate.features.expectedDamage) * 100 +
    (candidate.kind === "spell"
        ? 5
        : candidate.kind === "move"
          ? 4
          : candidate.kind === "wait"
            ? 3
            : candidate.kind === "defend"
              ? 2
              : 0);

export const selectPremiumCandidates = (
    candidates: IEnumeratedCandidate[],
    assessments?: ReadonlyMap<IEnumeratedCandidate, PremiumTurnAssessment>,
): IEnumeratedCandidate[] => {
    const preferred = candidates.find((candidate) => candidate.kind === "incumbent");
    const alternatives = candidates
        .filter((candidate) => candidate !== preferred)
        .sort((a, b) => rankAlternative(b) - rankAlternative(a));
    const ordered = preferred ? [preferred, ...alternatives] : alternatives;
    const seen = new Set<string>();
    const unique = ordered.filter((candidate) => {
        const identity = premiumOptionIdentity(candidate);
        if (!identity || seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
    const purpose = (candidate: IEnumeratedCandidate): string =>
        assessments?.get(candidate)?.purpose ?? mainAction(candidate)?.type ?? "";
    const materialKey = (candidate: IEnumeratedCandidate): string => {
        const action = mainAction(candidate);
        const assessment = assessments?.get(candidate);
        return JSON.stringify([
            action ? premiumOptionIdentity({ ...candidate, actions: [action] }) : "",
            action?.type,
            candidate.targetId,
            action && "targetId" in action ? action.targetId : undefined,
            action?.type === "cast_spell" ? action.spellName : undefined,
            candidate.actions.find((action) => action.type === "select_attack_type")?.attackType ??
                assessment?.attackMode,
            Math.round(candidate.features.expectedDamage),
            candidate.features.expectedKill,
            candidate.features.spendsRangeShot,
            candidate.features.spendsSpellCharge,
            candidate.features.burnsResurrectionCharge,
            assessment?.position?.crossesLava,
            assessment?.position?.crossesWater,
            assessment?.position?.touchingEnemies.map((enemy) => enemy.id),
            candidate.shotFeatures
                ? [
                      candidate.shotFeatures.enemyDamage,
                      candidate.shotFeatures.friendlyFireDamage,
                      candidate.shotFeatures.primaryTargetDamage,
                      candidate.shotFeatures.aimTargetDamage,
                  ].map((value) => (value === undefined ? null : Math.round(value)))
                : undefined,
        ]);
    };
    if (!unique.length) return [];
    const selected = [unique[0]];
    const remaining = () =>
        unique.filter((candidate) => !selected.some((chosen) => materialKey(chosen) === materialKey(candidate)));
    const first =
        remaining().find((candidate) =>
            ["attack", "melee_attack", "range_attack", "area_throw_attack"].includes(purpose(candidate)),
        ) ?? remaining()[0];
    const supported = (candidate: IEnumeratedCandidate): boolean => {
        const assessment = assessments?.get(candidate);
        return (
            !assessment?.rangedInterception &&
            (!assessments || mainAction(candidate)?.type !== "range_attack" || Boolean(assessment?.damage))
        );
    };
    if (first && !(supported(selected[0]) && supported(first) && hasClearPremiumAttackAdvantage(selected[0], first)))
        selected.push(first);
    return selected;
};

export const premiumPlayerActions = (actions: GameAction[]): GameAction[] | undefined => {
    const result: GameAction[] = [];
    let move: Extract<GameAction, { type: "move_unit" }> | undefined;
    let completed = false;
    for (const action of actions) {
        if (action.type === "end_turn" && (move || completed)) continue;
        if (completed) return undefined;
        if (action.type === "select_attack_type") {
            if (move) return undefined;
            result.push(action);
            continue;
        }
        if (action.type === "move_unit") {
            if (move) return undefined;
            move = action;
            continue;
        }
        if (move) {
            if (action.type !== "melee_attack" || action.attackerId !== move.unitId) return undefined;
            result.push({ ...action, path: move.path, hasLavaCell: move.hasLavaCell, hasWaterCell: move.hasWaterCell });
            move = undefined;
        } else result.push(action);
        completed = true;
    }
    if (move) result.push(move);
    return result;
};

const describeAction = (
    action: GameAction,
    context: IDecisionContext,
    resolvedTargetId?: string,
    interception?: PremiumShotInterception,
): string => {
    const name = (id: string): string => {
        const target = context.unitsHolder.getAllUnits().get(id);
        return target ? `${target.getName()} at ${cellLabel(target.getBaseCell())}` : "the target";
    };
    switch (action.type) {
        case "select_attack_type":
            return action.attackType === PBTypes.AttackVals.MELEE_MAGIC
                ? "Select magic melee"
                : action.attackType === PBTypes.AttackVals.MELEE
                  ? "Select physical melee"
                  : action.attackType === PBTypes.AttackVals.RANGE
                    ? "Select ranged attacks"
                    : "";
        case "move_unit":
            return action.path.length ? `Move to ${cellLabel(action.path.at(-1)!)}` : "";
        case "melee_attack":
            return `Attack ${name(action.targetId)} from ${cellLabel(action.attackFrom)}`;
        case "range_attack": {
            if (interception) return premiumInterceptedShotLabel(interception);
            const shooter = context.unitsHolder.getAllUnits().get(action.attackerId);
            const firstHitId = shooter ? premiumRangeShot(shooter, action, context)?.primaryTargetId : undefined;
            const victimId = firstHitId || resolvedTargetId || action.targetId;
            const suffix =
                firstHitId && action.targetId && firstHitId !== action.targetId
                    ? ` along the line toward ${name(action.targetId)}`
                    : action.aimCell
                      ? `, aim at ${cellLabel(action.aimCell)}`
                      : " along the marked line";
            return `Shoot ${name(victimId || "")}${suffix}`;
        }
        case "area_throw_attack":
            return `Throw at ${cellLabel(action.targetCell)}`;
        case "cast_spell":
            return `Cast ${action.spellName}${action.targetId ? ` on ${name(action.targetId)}` : action.targetCell ? ` at ${cellLabel(action.targetCell)}` : ""}${action.targetOrientation !== undefined ? " (rotate the wall with Shift to choose its direction)" : ""}`;
        case "obstacle_attack": {
            return `Attack the obstacle at ${cellLabel(getCellForPosition(context.grid.getSettings(), action.targetPosition))}${action.attackFrom ? ` from ${cellLabel(action.attackFrom)}` : ""}`;
        }
        case "wait_turn":
            return "Wait on the hourglass";
        case "defend_turn":
            return "Use the luck shield";
        case "end_turn":
            return "End this turn";
        default:
            return "";
    }
};

export const buildPremiumTurnOptions = (
    unit: Unit,
    context: IDecisionContext,
    search: (unit: Unit, incumbent: GameAction[], context: IDecisionContext) => GameAction[],
    seed: number,
): IPremiumTurnOption[] => {
    const fight = context.fightProperties;
    if (!fight) return [];
    const singleton = FightStateManager.getInstance();
    const previousFight = singleton.getFightProperties();
    const battle = snapshotBattle(context.unitsHolder, context.grid, fight);
    const memory = captureAITargetMemory(context.unitsHolder);
    const random = captureDeterministicRandomState();
    const restore = () => {
        try {
            restoreBattle(battle, context.unitsHolder, context.grid, fight);
        } catch (error) {
            throw new SearchRollbackError([error]);
        }
    };
    try {
        singleton.setFightProperties(fight);
        setDeterministicRandomSource(makeRng(seed));
        const native = createAIStrategy(DEFAULT_AI_VERSION).decideTurn(unit, context);
        const incumbent = search(unit, native, context);
        const { candidates } = enumerateCandidates(unit, context, incumbent, {
            maxMoveDestinations: 12,
            maxMeleePairs: 24,
            maxShotAims: 24,
            maxAreaThrowCells: 12,
            preserveAttackTargetCoverage: true,
            enrichIncumbentMetadata: true,
        });
        const visible = candidates
            .flatMap((candidate) => {
                const actions = premiumPlayerActions(candidate.actions);
                return actions?.length ? [{ ...candidate, actions }] : [];
            })
            .filter(
                (candidate) =>
                    candidate.actions.some((action) => action.type !== "select_attack_type") &&
                    candidate.actions.every((action) => {
                        if (
                            action.type === "range_attack" &&
                            premiumRangeShot(unit, action, context)?.allowed === false
                        )
                            return false;
                        if (!("targetId" in action) || !action.targetId) return true;
                        const target = context.unitsHolder.getAllUnits().get(action.targetId);
                        if (!target) return false;
                        if (
                            target.getTeam() !== unit.getTeam() &&
                            (target.hasBuffActive("Hidden") || target.hasAbilityActive("Hidden"))
                        )
                            return false;
                        return (
                            action.type !== "cast_spell" ||
                            isTargetedSpellLineOfSightClear(
                                action.spellName,
                                context.grid,
                                (cell) => isCellWithinGrid(context.grid.getSettings(), cell),
                                unit.getBaseCell(),
                                target.getBaseCell(),
                                isInterceptedThrownSpell(action.spellName)
                                    ? (id) => context.unitsHolder.getAllUnits().get(id)?.getTeam() === unit.getTeam()
                                    : undefined,
                                target.getCells(),
                            )
                        );
                    }),
            );
        const assessments = new Map(
            visible.map((candidate) => [candidate, premiumTurnAssessment(unit, candidate, context)]),
        );
        return selectPremiumCandidates(visible, assessments)
            .map((candidate) => {
                const assessment = assessments.get(candidate)!;
                const reasons = [
                    candidate.kind === "incumbent"
                        ? "Recommended by v0.8 a19 combat search for this battlefield."
                        : "Highest-ranked legal fallback; the searched turn could not be suggested.",
                    ...premiumAssessmentReasons(assessment),
                ];
                if (!assessment.rangedInterception || assessment.rangedInterception.continuesAfterBarrels)
                    reasons.push(...premiumArtifactTurnReasons(unit, candidate, context));
                return {
                    id: premiumOptionId(candidate),
                    label: candidate.actions
                        .filter(
                            (action, actionIndex) =>
                                (action.type !== "end_turn" || candidate.actions.length === 1) &&
                                !(
                                    action.type === "move_unit" &&
                                    candidate.actions[actionIndex + 1]?.type === "melee_attack"
                                ),
                        )
                        .map((action) =>
                            describeAction(action, context, candidate.targetId, assessment.rangedInterception),
                        )
                        .filter(Boolean)
                        .join(" → "),
                    reasons,
                    actions: structuredClone(candidate.actions),
                    assessment,
                };
            })
            .filter((option) => option.label.length > 0)
            .slice(0, 1);
    } finally {
        try {
            restore();
        } finally {
            restoreAITargetMemory(context.unitsHolder, memory);
            restoreDeterministicRandomState(random);
            singleton.setFightProperties(previousFight);
        }
    }
};
