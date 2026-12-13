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

import type { GameAction } from "../../engine/actions";
import { GridVals, TeamVals } from "../../generated/protobuf/v1/enums_reexports";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import type { IDecisionContext } from "../../ai/ai_strategy";
import { enumerateCandidates, type IEnumerateOptions } from "../../ai/candidates";
import { a19StrikerCount } from "../../ai/setup/a19_striker_rush";
import { creatureIdForName, creatureInfo } from "../../ai/setup/creature_score";
import type { ILookaheadDeps } from "../lookahead";
import { isOffensiveSpellMultiplier } from "../../spells/spell_damage";
import type { Unit } from "../../units/unit";

export const SPELL = "Empower";
const SMALL_CATALOG: IEnumerateOptions = {
    maxMoveDestinations: 1,
    maxMeleePairs: 2,
    maxShotAims: 1,
    maxAreaThrowCells: 1,
    enrichIncumbentMetadata: true,
};
type Decision = { actions: GameAction[]; projectedBonus: number };

function isDamageCaster(unit: Unit): boolean {
    const id = creatureIdForName(unit.getName());
    return id !== undefined && unit.getName() !== "Nightmare" && creatureInfo(id)?.rangedSpellDamage === true;
}

function chooseReadyEmpower(unit: Unit, incumbent: GameAction[], root: IDecisionContext): GameAction[] | undefined {
    const fight = root.fightProperties;
    if (!fight || !unit.hasSpellRemaining(SPELL) || !unit.getCanCastSpells()) return undefined;
    // Preserve the stock action if it already casts or deliberately clears an obstacle.
    if (incumbent.some((action) => action.type === "cast_spell" || action.type === "obstacle_attack")) return undefined;
    const catalog = enumerateCandidates(unit, root, incumbent, SMALL_CATALOG).candidates;
    const anchor = catalog[0]?.features;
    const attacks = incumbent.some(
        (action) =>
            action.type === "melee_attack" || action.type === "range_attack" || action.type === "area_throw_attack",
    );
    if (!anchor || (attacks && (anchor.expectedKill > 0 || anchor.expectedDamage <= 0))) return undefined;
    const charge = unit.getSpells().find((spell) => spell.getName() === SPELL && spell.getAmount() > 0);
    if (!charge) return undefined;
    const units = root.unitsHolder.getAllUnits();
    // The recipient has its own routes. Reuse the board and throw legality, never the support stack's path catalog.
    const recipientContext: IDecisionContext = {
        grid: root.grid,
        matrix: root.matrix,
        unitsHolder: root.unitsHolder,
        pathHelper: root.pathHelper,
        attackHandler: root.attackHandler,
        fightProperties: fight,
        decisionOrigin: "root",
    };
    let decision: Decision | undefined;
    for (const candidate of catalog) {
        if (candidate.spellName !== SPELL || !candidate.targetId) continue;
        const target = units.get(candidate.targetId);
        if (!target || target.getTeam() !== unit.getTeam() || target.isDead() || !isDamageCaster(target)) continue;
        if (
            target.getAmountAlive() < 2 ||
            target.hasBuffActive(SPELL) ||
            fight.hasAlreadyMadeTurn(target.getId()) ||
            !target.getCanCastSpells()
        )
            continue;
        const available = new Set(
            target
                .getSpells()
                .filter((spell) => spell.getAmount() > 0 && isOffensiveSpellMultiplier(spell.getMultiplierType()))
                .map((spell) => spell.getName()),
        );
        if (!available.size) continue;
        const casts = enumerateCandidates(target, recipientContext, [], SMALL_CATALOG).candidates;
        let bestCast: (typeof casts)[number] | undefined;
        for (const cast of casts) {
            if (
                cast.kind !== "spell" ||
                !cast.spellName ||
                !available.has(cast.spellName) ||
                cast.features.expectedDamage <= (bestCast?.features.expectedDamage ?? 0)
            )
                continue;
            bestCast = cast;
        }
        if (!bestCast?.spellName) continue;
        const priorPower = Math.max(1, 100 + target.getMagicDamageBonusPercentage());
        const projectedBonus = Math.floor((bestCast.features.expectedDamage * charge.getPower()) / priorPower);
        if (projectedBonus <= Math.max(0, anchor.expectedDamage, decision?.projectedBonus ?? 0)) continue;
        decision = { actions: candidate.actions, projectedBonus };
    }
    return decision?.actions;
}

/** Only the low-cost support split in the ranked rush matchup can assume this role. */
export function createNightmareEmpowerSupport(deps: ILookaheadDeps) {
    const supportMain = new Map<string, string>();
    return {
        ready() {
            supportMain.clear();
            const map = deps.grid.getGridType();
            if (map !== GridVals.NORMAL && map !== GridVals.BLOCK_CENTER && map !== GridVals.LAVA_CENTER) return;
            const allies = (side: TeamType) => deps.unitsHolder.getAllAllies(side).filter((unit) => !unit.isDead());
            for (const team of [TeamVals.LEFT, TeamVals.RIGHT] as const) {
                const own = allies(team);
                const nightmares = own.filter((unit) => unit.getName() === "Nightmare");
                if (nightmares.length !== 2 || !own.some(isDamageCaster)) continue;
                const single = nightmares.find((unit) => unit.getAmountAlive() === 1);
                const main = nightmares.find((unit) => unit.getAmountAlive() >= 2);
                if (!single || !main) continue;
                const other = team === TeamVals.LEFT ? TeamVals.RIGHT : TeamVals.LEFT;
                const opposing = new Set(
                    allies(other).flatMap((unit) => {
                        const id = creatureIdForName(unit.getName());
                        return id === undefined ? [] : [id];
                    }),
                );
                if (a19StrikerCount([...opposing]) >= 4) supportMain.set(single.getId(), main.getId());
            }
        },
        choose(unit: Unit, stock: GameAction[], root?: IDecisionContext): GameAction[] {
            const main = supportMain.get(unit.getId());
            if (
                !root ||
                !main ||
                unit.getAmountAlive() !== 1 ||
                deps.fightProperties.getCurrentLap() > 2 ||
                !deps.unitsHolder.getAllUnits().has(main)
            )
                return stock;
            return chooseReadyEmpower(unit, stock, root) ?? stock;
        },
    };
}
