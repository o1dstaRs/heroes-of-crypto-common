/**
 * User-adopted Satyr contact/support policy; the original research checkpoint is unchanged.
 * Contact means a legal melee delivery by the recipient or an enemy attack whose
 * resolved primary target is the recipient.
 */
import type { IDecisionContext } from "./ai_strategy";
import { enumerateCandidates, type IEnumeratedCandidate } from "./candidates";
import { isSatyrHelpingHandRecipient } from "./satyr_helping_hand";
import { isMindlessAiUnit } from "./unit_ai_overrides";
import type { GameAction } from "../engine/actions";
import { FightStateManager } from "../fights/fight_state_manager";
import { PBTypes } from "../generated/protobuf/v1/types";
import { advanceDeltaBetween } from "../grid/grid_math";
import type { Unit } from "../units/unit";
import {
    captureDeterministicRandomState,
    restoreDeterministicRandomState,
    setDeterministicRandomSource,
} from "../utils/lib";
import { makeRng } from "../simulation/army";
import { restoreBattle, snapshotBattle } from "../simulation/battle_snapshot";
import type { ILookaheadDeps } from "../simulation/lookahead";
import { SearchRollbackError } from "../simulation/search_driver";
import { getDistance, type XY } from "../utils/math";

interface ISatyrIncomingHit {
    attackerId: string;
    damage: number;
    initiative: number;
    pending: boolean;
}

export interface ISatyrUnitContact {
    id: string;
    name: string;
    amount: number;
    hp: number;
    armor: number;
    meleeTargets: string[];
    incomingMelee: number;
    incomingRanged: number;
    /** Sum of each enemy's best direct damage delivery. */
    exposure: number;
    incoming: ISatyrIncomingHit[];
    mainLevelOne: boolean;
    engaged: boolean;
    approaching: boolean;
    helpingHandCaster?: string;
    helpingHandPenalty?: string;
}

export interface ISatyrContactDecision {
    actions: GameAction[];
    reason:
        | "ineligible"
        | "keep-attack"
        | "help-engaged-ally"
        | "summon-before-contact"
        | "safer-backline"
        | "save-helping-hand"
        | "keep-stock"
        | "budget-exhausted";
    before?: ISatyrUnitContact[];
    proposals: Array<{
        actions: GameAction[];
        failure: string | null;
        value?: number;
        casterExposure?: number;
        casterHp?: number;
        blockedMainStacks?: number;
    }>;
}

const attacks = (actions: readonly GameAction[]): boolean =>
    actions.some((a) => a.type === "melee_attack" || a.type === "range_attack" || a.type === "area_throw_attack");
const hidden = (unit: Unit): boolean => unit.hasBuffActive("Hidden") || unit.hasAbilityActive("Hidden");
const catalog = (unit: Unit, context: IDecisionContext, moves = 1): IEnumeratedCandidate[] =>
    enumerateCandidates(unit, { ...context, matrix: context.grid.getMatrix(), decisionPathCatalog: undefined }, [], {
        maxMoveDestinations: moves,
    }).candidates;

export function observeA19SatyrContact(
    caster: Unit,
    context: IDecisionContext,
    checkBudget: () => void = () => undefined,
): ISatyrUnitContact[] {
    const own = context.unitsHolder.getAllAllies(caster.getTeam()).filter((u) => !u.isDead());
    const enemies = context.unitsHolder.getAllEnemyUnits(caster.getTeam()).filter((u) => !u.isDead() && !hidden(u));
    const meleeRecipients = own.filter(isSatyrHelpingHandRecipient);
    const emptyPressure = () => ({ melee: 0, ranged: 0, hits: [] as ISatyrIncomingHit[] });
    const incoming = new Map<string, ReturnType<typeof emptyPressure>>();
    const approaching = new Set<string>();
    for (const enemy of enemies) {
        checkBudget();
        const canAdvanceToContact =
            enemy.getAttackType() === PBTypes.AttackVals.MELEE ||
            enemy.getAttackType() === PBTypes.AttackVals.MELEE_MAGIC;
        const pending = !context.fightProperties?.hasAlreadyMadeTurn(enemy.getId());
        const best = new Map<string, { melee: number; ranged: number; spell: number }>();
        for (const candidate of catalog(enemy, context)) {
            if (canAdvanceToContact && candidate.kind === "move" && candidate.targetCell) {
                const destination = candidate.targetCell;
                for (const ally of meleeRecipients) {
                    const current = getDistance(ally.getBaseCell(), enemy.getBaseCell());
                    const after = getDistance(ally.getBaseCell(), destination);
                    if (after < current && after <= ally.getSteps() + 1) approaching.add(ally.getId());
                }
            }
            if (!candidate.targetId || candidate.features.expectedDamage <= 0) continue;
            const kind = candidate.kind === "melee" ? "melee" : candidate.kind === "spell" ? "spell" : "ranged";
            const current = best.get(candidate.targetId) ?? { melee: 0, ranged: 0, spell: 0 };
            current[kind] = Math.max(current[kind], candidate.features.expectedDamage);
            best.set(candidate.targetId, current);
        }
        for (const [id, damage] of best) {
            const hit = Math.max(damage.melee, damage.ranged, damage.spell);
            const sum = incoming.get(id) ?? emptyPressure();
            sum.melee += damage.melee;
            sum.ranged += damage.ranged;
            sum.hits.push({ attackerId: enemy.getId(), damage: hit, initiative: enemy.getInitiative(), pending });
            incoming.set(id, sum);
        }
    }
    return own.map((u) => {
        checkBudget();
        const mainLevelOne = meleeRecipients.includes(u);
        const meleeTargets = mainLevelOne
            ? [
                  ...new Set(
                      catalog(u, context)
                          .filter((c) => c.kind === "melee" && c.targetId)
                          .map((c) => c.targetId!),
                  ),
              ]
            : [];
        const pressure = incoming.get(u.getId()) ?? emptyPressure();
        const exposure = pressure.hits.reduce((sum, hit) => sum + hit.damage, 0);
        return {
            id: u.getId(),
            name: u.getName(),
            amount: u.getAmountAlive(),
            hp: u.getCumulativeHp(),
            armor: u.getBaseArmor(),
            meleeTargets,
            incomingMelee: pressure.melee,
            incomingRanged: pressure.ranged,
            exposure,
            incoming: pressure.hits,
            mainLevelOne,
            engaged: mainLevelOne && (meleeTargets.length > 0 || exposure > 0),
            approaching: approaching.has(u.getId()),
            helpingHandCaster: u.getUnitProperties().helping_hand_caster_id || undefined,
            helpingHandPenalty: u.getUnitProperties().helping_hand_penalty_id || undefined,
        };
    });
}

/**
 * Exact engine application for the gift, donor penalty, reinforcement and move geometry.
 * The threat estimates describe direct attacks at the projected positions. Each enemy contributes at most one attack.
 */
export function chooseA19SatyrContactDecision(
    caster: Unit,
    context: IDecisionContext,
    incumbent: GameAction[],
    deps: ILookaheadDeps,
    deadlineAt: number | null = null,
): ISatyrContactDecision {
    const result: ISatyrContactDecision = { actions: incumbent, reason: "ineligible", proposals: [] };
    if (
        caster.getName() !== "Satyr" ||
        caster.isDead() ||
        isMindlessAiUnit(caster) ||
        context.decisionOrigin === "rollout"
    )
        return result;
    const side = deps.fightProperties.isSideAxisPolicyTeam(caster.getTeam());
    const forwardOf = (cell: XY) => advanceDeltaBetween(caster.getTeam(), caster.getBaseCell(), cell, side);
    const allies = context.unitsHolder.getAllAllies(caster.getTeam()).filter((ally) => !ally.isDead());
    const linked = allies.find((ally) => ally.getUnitProperties().helping_hand_caster_id === caster.getId());
    const charge = caster.getSpells().find((spell) => spell.getName() === "Helping Hand" && spell.isRemaining());
    const coverDepth = Math.max(
        ...allies
            .filter((ally) => ally === linked || isSatyrHelpingHandRecipient(ally))
            .map((ally) => forwardOf(ally.getBaseCell())),
    );
    const melee = incumbent.find((action) => action.type === "melee_attack");
    const leavesCover =
        (linked !== undefined || charge !== undefined) &&
        coverDepth !== -Infinity &&
        melee !== undefined &&
        forwardOf(melee.attackFrom) > Math.max(0, coverDepth);
    // Still take attacks from cover, including self-defence. Check a chase that exposes the donor before committing.
    if (attacks(incumbent) && !leavesCover) return { ...result, reason: "keep-attack" };
    const expired = Symbol("satyr-support-deadline");
    const checkBudget = () => {
        if (deadlineAt !== null && performance.now() >= deadlineAt) throw expired;
    };
    if (deadlineAt !== null && performance.now() >= deadlineAt) return { ...result, reason: "budget-exhausted" };
    const random = captureDeterministicRandomState();
    const snapshot = snapshotBattle(deps.unitsHolder, deps.grid, deps.fightProperties);
    const stats = deps.captureDamageStats();
    const active = deps.getActiveUnitId();
    const restoreAuxiliary = deps.captureAuxiliaryState?.();
    const restore = () => {
        const errors: unknown[] = [];
        for (const step of [
            () => restoreBattle(snapshot, deps.unitsHolder, deps.grid, deps.fightProperties),
            () => deps.restoreDamageStats(stats),
            () => restoreAuxiliary?.(),
            () => deps.setActiveUnitId(active),
            () => FightStateManager.getInstance().setFightProperties(deps.fightProperties),
            () => restoreDeterministicRandomState(random),
        ]) {
            try {
                step();
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) throw new SearchRollbackError(errors);
    };
    try {
        setDeterministicRandomSource(makeRng(811_818_031));
        const before = observeA19SatyrContact(caster, context, checkBudget);
        result.before = before;
        result.reason = "keep-stock";
        const casterBefore = before.find((u) => u.id === caster.getId())!;
        const ready = before.filter((u) => u.engaged || u.approaching);
        const choices = catalog(caster, context, 0);
        const project = (actions: GameAction[], absorbRoll?: number) => {
            checkBudget();
            restore();
            // The two raw draws make a 53-bit sample. A roll below 100 occupies only the low word.
            setDeterministicRandomSource(absorbRoll === undefined ? makeRng(811_818_031) : () => absorbRoll / 2 ** 32);
            let failure: string | null = null;
            let completed = false;
            try {
                for (const action of actions) {
                    const applied = deps.engine.apply(action);
                    if (!applied.completed) {
                        if (action.type === "select_attack_type") continue;
                        failure = applied.rejectionReason ?? "declined";
                        break;
                    }
                    if (action.type !== "select_attack_type") completed = true;
                    if (applied.events.some((e) => e.type === "turn_completed" || e.type === "fight_finished")) break;
                }
                if (!completed) failure ??= "no productive action";
                const after = failure ? undefined : observeA19SatyrContact(caster, context, checkBudget);
                const self = after?.find((u) => u.id === caster.getId());
                const wolves = actions.some(
                    (action) => action.type === "cast_spell" && action.spellName === "Summon Wolves",
                )
                    ? deps.unitsHolder
                          .getAllAllies(caster.getTeam())
                          .find((u) => u.isSummoned() && u.getName() === "Wolf" && !u.isDead())
                    : undefined;
                const receipt: ISatyrContactDecision["proposals"][number] = {
                    actions,
                    failure,
                    casterExposure: self?.exposure,
                    casterHp: self?.hp,
                };
                result.proposals.push(receipt);
                return { after, self, receipt, wolfCells: wolves?.getCells() ?? [] };
            } finally {
                restore();
            }
        };
        const aura = caster.getBuff("Absorb Penalties Aura");
        const absorptionChance = aura ? Math.max(0, Math.min(100, Math.floor(aura.getPower()))) / 100 : 0;
        const order = new Map([...deps.fightProperties.getUpNextQueueIterable()].map((id, index) => [id, index]));
        const helpValue = (choice: IEnumeratedCandidate, targetBefore: ISatyrUnitContact, roll?: number) => {
            const { after, self, receipt } = project(choice.actions, roll);
            const targetAfter = after?.find((u) => u.id === targetBefore.id);
            // Price the attacks that can arrive before the recipient gets a turn with the buff.
            // An ally that already acted gets another turn next lap, ahead of enemies with lower initiative.
            const hasActed = deps.fightProperties.hasAlreadyMadeTurn(targetBefore.id);
            const initiative = deps.unitsHolder.getAllUnits().get(targetBefore.id)?.getInitiative() ?? 0;
            const targetOrder = order.get(targetBefore.id) ?? Infinity;
            const threat = (row: ISatyrUnitContact) =>
                row.incoming.reduce((damage, hit) => {
                    const canHitInTime = hasActed
                        ? hit.pending || hit.initiative >= initiative
                        : hit.pending && (order.get(hit.attackerId) ?? -1) < targetOrder;
                    return damage + (canHitInTime ? hit.damage : 0);
                }, 0);
            if (
                !after ||
                !self ||
                !targetAfter ||
                targetAfter.helpingHandCaster !== caster.getId() ||
                threat(self) >= self.hp
            )
                return undefined;

            let donorCost = 0;
            for (const prior of before) {
                if (prior.id === targetBefore.id) continue;
                const next = after.find((u) => u.id === prior.id);
                if (!next) return undefined;
                const atRisk = threat(next);
                if (next.hp < prior.hp && threat(prior) < prior.hp && atRisk >= next.hp) return undefined;
                const costWeight = Math.max(0.25, Math.min(1, atRisk / Math.max(1, next.hp)));
                donorCost += Math.max(0, prior.hp - next.hp) * costWeight + Math.max(0, atRisk - threat(prior));
            }
            const targetSurvives = threat(targetAfter) < targetAfter.hp;
            const value =
                (targetSurvives || targetBefore.meleeTargets.length ? targetAfter.hp - targetBefore.hp : 0) +
                (targetSurvives ? threat(targetBefore) - threat(targetAfter) : 0) -
                donorCost;
            receipt.value = value;
            return value;
        };
        let bestHelp: { choice: IEnumeratedCandidate; value: number } | undefined;
        if (ready.length && !leavesCover) {
            for (const choice of choices) {
                if (choice.spellName !== "Helping Hand") continue;
                const target = ready.find((u) => u.id === choice.targetId);
                if (!target) continue;
                // Peasant can absorb the penalty that accompanies its own gift. Budget for both real outcomes.
                const unabsorbed = absorptionChance < 1 ? helpValue(choice, target, aura ? 99 : undefined) : 0;
                const absorbed = absorptionChance > 0 ? helpValue(choice, target, 0) : 0;
                if (unabsorbed === undefined || absorbed === undefined) continue;
                const value = (1 - absorptionChance) * unabsorbed + absorptionChance * absorbed;
                if (value > (bestHelp?.value ?? 0)) bestHelp = { choice, value };
            }
        }
        if (bestHelp) return { ...result, actions: bestHelp.choice.actions, reason: "help-engaged-ally" };

        if (!ready.some((u) => u.engaged) && !leavesCover) {
            let bestWolf: { choice: IEnumeratedCandidate; risk: number; blocked: number; forward: number } | undefined;
            const recipients = allies.filter(isSatyrHelpingHandRecipient);
            const lateral = (cell: XY) => (side ? cell.y : cell.x);
            for (const choice of choices) {
                if (choice.spellName !== "Summon Wolves") continue;
                const { self, receipt, wolfCells } = project(choice.actions);
                if (!self || !wolfCells.length) continue;
                // Keep the first steps directly in front of the melee stacks free. Wolves can screen beside them.
                const blocked = recipients.filter((u) =>
                    u.getCells().some((from) =>
                        wolfCells.some((cell) => {
                            const advance = advanceDeltaBetween(caster.getTeam(), from, cell, side);
                            return advance > 0 && advance <= 2 && lateral(from) === lateral(cell);
                        }),
                    ),
                ).length;
                receipt.blockedMainStacks = blocked;
                const risk = self.exposure / Math.max(1, self.hp);
                const forward = Math.max(...wolfCells.map(forwardOf));
                if (
                    risk >= 1 ||
                    (casterBefore.exposure >= casterBefore.hp / 2 && self.exposure >= casterBefore.exposure)
                )
                    continue;
                if (
                    !bestWolf ||
                    blocked < bestWolf.blocked ||
                    (blocked === bestWolf.blocked &&
                        (risk < bestWolf.risk || (risk === bestWolf.risk && forward > bestWolf.forward)))
                )
                    bestWolf = { choice, risk, blocked, forward };
            }
            if (bestWolf) return { ...result, actions: bestWolf.choice.actions, reason: "summon-before-contact" };
        }

        const pureMove =
            incumbent.some((a) => a.type === "move_unit") &&
            incumbent.every((a) => ["move_unit", "select_attack_type", "end_turn"].includes(a.type));
        if (pureMove || leavesCover || casterBefore.exposure >= casterBefore.hp / 2) {
            const moves = choices
                .filter((c) => c.kind === "move" && c.targetCell && forwardOf(c.targetCell) < Math.max(0, coverDepth))
                .sort((a, b) => forwardOf(a.targetCell!) - forwardOf(b.targetCell!))
                .slice(0, 6);
            const holds = choices.filter((c) => c.kind === "wait" || c.kind === "defend");
            const base = project(incumbent).self;
            let bestRisk = base ? base.exposure / Math.max(1, base.hp) : Infinity;
            const stockMove = incumbent.find((a) => a.type === "move_unit");
            let bestAhead =
                leavesCover ||
                (stockMove !== undefined &&
                    coverDepth !== -Infinity &&
                    forwardOf(stockMove.path.at(-1) ?? caster.getBaseCell()) >= coverDepth);
            let best: IEnumeratedCandidate | undefined;
            for (const choice of [...holds, ...moves]) {
                const { self } = project(choice.actions);
                if (!self) continue;
                const risk = self.exposure / Math.max(1, self.hp);
                const ahead =
                    coverDepth !== -Infinity && forwardOf(choice.targetCell ?? caster.getBaseCell()) >= coverDepth;
                if (risk < bestRisk || (!leavesCover && risk === bestRisk && bestAhead && !ahead)) {
                    bestRisk = risk;
                    bestAhead = ahead;
                    best = choice;
                }
            }
            if (best) return { ...result, actions: best.actions, reason: "safer-backline" };
        }
        if (incumbent.some((a) => a.type === "cast_spell" && a.spellName === "Helping Hand")) {
            const alternative =
                (casterBefore.exposure < casterBefore.hp / 2 &&
                    choices.find((c) => c.spellName === "Courage" && ready.some((u) => u.id === c.targetId))) ||
                choices.find((c) => c.kind === (ready.length ? "defend" : "wait")) ||
                choices.find((c) => c.kind === "defend");
            if (alternative) return { ...result, actions: alternative.actions, reason: "save-helping-hand" };
        }
        checkBudget();
        return result;
    } catch (error) {
        if (error === expired) return { ...result, actions: incumbent, reason: "budget-exhausted" };
        throw error;
    } finally {
        restore();
    }
}
