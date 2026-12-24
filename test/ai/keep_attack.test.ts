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

import { describe, expect, test } from "bun:test";

import type { IEnumeratedCandidate } from "../../src/ai";
import {
    a19CandidateEndCells,
    a19IsPlainContactMove,
    applyA19KeepAttack,
    preferA19ShooterPin,
    type IA19KeepAttackRules,
} from "../../src/ai/keep_attack";
import type { GameAction } from "../../src/engine/actions";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { SearchDriver } from "../../src/simulation/search_driver";
import { withScopedAIEnvironment } from "../../src/simulation/v0_8_a13_search";
import { createCombatTestContext, createTestUnit, placeUnit } from "../helpers/combat";

const LEFT = PBTypes.TeamVals.LEFT,
    RIGHT = PBTypes.TeamVals.RIGHT;
const BOTH: IA19KeepAttackRules = { keepMeleeAttack: true, keepContactAttack: true };

function board(attackType = PBTypes.AttackVals.MELEE) {
    const combat = createCombatTestContext();
    const unit = createTestUnit({ team: LEFT, attackType });
    placeUnit(combat.grid, combat.unitsHolder, unit, { x: 2, y: 7 });
    const enemy = createTestUnit({ team: RIGHT });
    placeUnit(combat.grid, combat.unitsHolder, enemy, { x: 8, y: 7 });
    const id = unit.getId();
    const moveTo = (x: number, y: number): GameAction => ({ type: "move_unit", unitId: id, path: [{ x, y }] });
    const attack: GameAction[] = [
        moveTo(7, 7),
        { type: "melee_attack", attackerId: id, targetId: enemy.getId(), attackFrom: { x: 7, y: 7 } },
    ];
    return { ...combat, unit, enemy, id, moveTo, attack };
}

test("a tied melee attack can also pin an enemy shooter before its turn", () => {
    const b = board();
    const fightProperties = FightStateManager.getInstance().getFightProperties();
    const shooter = createTestUnit({ team: RIGHT, attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 });
    placeUnit(b.grid, b.unitsHolder, shooter, { x: 8, y: 9 });
    const pin: GameAction[] = [
        b.moveTo(7, 8),
        { type: "melee_attack", attackerId: b.id, targetId: b.enemy.getId(), attackFrom: { x: 7, y: 8 } },
    ];
    const candidates = [[], b.attack, pin, [b.moveTo(7, 8)]].map((actions) => ({ actions }));
    const context = { ...b, fightProperties };
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, 1, 1], [0, 1, 2, 3], 1)).toBe(2);
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, 0.95, 1], [0, 1, 2, 3], 1)).toBe(1);
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, -Infinity, 1], [0, 1, 2, 3], 1)).toBe(1);
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 0.5, 0.5, 0.5], [0, 1, 2, 3], 1)).toBe(1);
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, 1, 1], [0, 1, 3], 1)).toBe(1);
    fightProperties.addAlreadyMadeTurn(RIGHT, shooter.getId());
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, 1, 1], [0, 1, 2, 3], 1)).toBe(1);
});

test("a tie does not give extra credit for a shot an ally has already blocked", () => {
    const b = board();
    const shooter = createTestUnit({ team: RIGHT, attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 });
    placeUnit(b.grid, b.unitsHolder, shooter, { x: 8, y: 9 });
    placeUnit(b.grid, b.unitsHolder, createTestUnit({ team: LEFT }), { x: 8, y: 10 });
    const pin: GameAction[] = [
        b.moveTo(7, 8),
        { type: "melee_attack", attackerId: b.id, targetId: b.enemy.getId(), attackFrom: { x: 7, y: 8 } },
    ];
    const context = { ...b, fightProperties: FightStateManager.getInstance().getFightProperties() };
    const candidates = [[], b.attack, pin].map((actions) => ({ actions }));
    expect(preferA19ShooterPin(b.unit, context, candidates, [0, 1, 1], [0, 1, 2], 1)).toBe(1);
});

test("the final material tie-break preserves a pin selected by A19 search", () => {
    const b = board();
    const shooter = createTestUnit({ team: RIGHT, attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 });
    placeUnit(b.grid, b.unitsHolder, shooter, { x: 8, y: 9 });
    const context = {
        ...b,
        matrix: b.grid.getMatrix(),
        fightProperties: FightStateManager.getInstance().getFightProperties(),
    };
    const incumbent: GameAction[] = [{ type: "defend_turn", unitId: b.id }];
    const pin: GameAction[] = [
        b.moveTo(7, 8),
        { type: "melee_attack", attackerId: b.id, targetId: b.enemy.getId(), attackFrom: { x: 7, y: 8 } },
    ];
    const choose = (enabled: "0" | "1", rolloutCount = 16) =>
        withScopedAIEnvironment(
            {
                V07_SEARCH: "1",
                SEARCH_VERSIONS: "v0.8",
                SEARCH_A19_MATERIAL_ARBITRATION: "ties",
                SEARCH_A19_PREFER_SHOOTER_PIN: enabled,
            },
            () => {
                const driver = new SearchDriver(context as ConstructorParameters<typeof SearchDriver>[0]);
                const search = driver as unknown as {
                    chooseSearchDecision(): GameAction[];
                    a19MaterialEvidence: {
                        unitId: string;
                        candidates: { actions: GameAction[] }[];
                        means: number[];
                        materials: number[];
                        rolloutCount: number;
                    };
                };
                search.chooseSearchDecision = () => {
                    search.a19MaterialEvidence = {
                        unitId: b.id,
                        candidates: [incumbent, b.attack, pin].map((actions) => ({ actions })),
                        means: [0, 1, 1],
                        materials: [0.4, 0.9, 0.7],
                        rolloutCount,
                    };
                    return pin;
                };
                return driver.chooseDecision(
                    b.unit,
                    "v0.8",
                    incumbent,
                    context as Parameters<SearchDriver["chooseDecision"]>[3],
                );
            },
        );
    expect(choose("0")).toEqual(b.attack);
    expect(choose("1", 2)).toEqual(b.attack);
    expect(choose("1")).toEqual(pin);
});

test("a finalist pass keeps a pinning attack when another attack ties it and only leaves more material", () => {
    const b = board();
    const shooter = createTestUnit({ team: RIGHT, attackType: PBTypes.AttackVals.RANGE, rangeShots: 5 });
    placeUnit(b.grid, b.unitsHolder, shooter, { x: 8, y: 9 });
    const context = { ...b, fightProperties: FightStateManager.getInstance().getFightProperties() };
    const attack = { kind: "melee", actions: b.attack } as IEnumeratedCandidate;
    const pin = {
        kind: "melee",
        actions: [
            b.moveTo(7, 8),
            { type: "melee_attack", attackerId: b.id, targetId: b.enemy.getId(), attackFrom: { x: 7, y: 8 } },
        ],
    } as IEnumeratedCandidate;
    const keeps = (chosen: IEnumeratedCandidate, picked: IEnumeratedCandidate, score = 1, enabled = "1") =>
        withScopedAIEnvironment(
            { V07_SEARCH: "1", SEARCH_VERSIONS: "v0.8", SEARCH_A19_PREFER_SHOOTER_PIN: enabled },
            () => new SearchDriver(context as ConstructorParameters<typeof SearchDriver>[0]),
        ).keepsShooterPin(b.unit, chosen, picked, score);
    expect(keeps(pin, attack)).toBe(true);
    expect(keeps(attack, pin)).toBe(false);
    expect(keeps(pin, attack, 0.9)).toBe(false);
    expect(keeps(pin, attack, 1, "0")).toBe(false);
    // The script's own move has no part in the rule, here as in the search.
    expect(keeps({ ...pin, kind: "incumbent" }, attack)).toBe(false);
    expect(keeps(pin, { ...attack, kind: "incumbent" })).toBe(false);
});

describe("a19-keep-attack-v1", () => {
    test("end cells follow the move path and the cell an attack is made from", () => {
        const b = board();
        expect(a19CandidateEndCells(b.unit, [])).toEqual([{ x: 2, y: 7 }]);
        expect(a19CandidateEndCells(b.unit, [b.moveTo(5, 5)])).toEqual([{ x: 5, y: 5 }]);
        expect(a19CandidateEndCells(b.unit, b.attack)).toEqual([{ x: 7, y: 7 }]);
    });

    test("a plain contact move moves next to an enemy, diagonals included, and does not attack", () => {
        const b = board();
        expect(a19IsPlainContactMove(b.unit, [b.moveTo(7, 7)], b.unitsHolder)).toBe(true);
        expect(a19IsPlainContactMove(b.unit, [b.moveTo(7, 8)], b.unitsHolder)).toBe(true);
        expect(a19IsPlainContactMove(b.unit, [b.moveTo(6, 7)], b.unitsHolder)).toBe(false);
        expect(a19IsPlainContactMove(b.unit, b.attack, b.unitsHolder)).toBe(false);
        expect(a19IsPlainContactMove(b.unit, [{ type: "wait_turn", unitId: b.id }], b.unitsHolder)).toBe(false);
    });

    test("rule 1: when the native choice attacks in melee, only another attack can replace it", () => {
        const b = board();
        const candidates = [
            { actions: b.attack },
            { actions: [b.moveTo(4, 7)] },
            { actions: [{ type: "defend_turn", unitId: b.id }] as GameAction[] },
        ];
        const means = [0.5, 0.6, 0.55];
        expect(
            applyA19KeepAttack(b.unit, candidates, means, b.unitsHolder, {
                keepMeleeAttack: true,
                keepContactAttack: false,
            }),
        ).toBe(2);
        expect(means).toEqual([0.5, 0.6 - 1, 0.55 - 1]);
    });

    test("rule 2: while an attack is scored, a plain move into contact cannot win; other moves are untouched", () => {
        const b = board();
        const candidates = [
            { actions: [b.moveTo(3, 7)] },
            { actions: [b.moveTo(7, 7)] },
            { actions: [b.moveTo(5, 7)] },
            { actions: b.attack },
        ];
        const means = [0.5, 0.7, 0.6, 0.55];
        expect(applyA19KeepAttack(b.unit, candidates, means, b.unitsHolder, BOTH)).toBe(1);
        expect(means).toEqual([0.5, 0.7 - 1, 0.6, 0.55]);
    });

    test("nothing changes without a scored attack, for illegal candidates, for the native choice or for ranged units", () => {
        const b = board();
        const noAttack = [{ actions: [b.moveTo(3, 7)] }, { actions: [b.moveTo(7, 7)] }];
        const plain = [0.5, 0.7];
        expect(applyA19KeepAttack(b.unit, noAttack, plain, b.unitsHolder, BOTH)).toBe(0);
        expect(plain).toEqual([0.5, 0.7]);
        const illegal = [{ actions: [b.moveTo(7, 7)] }, { actions: [b.moveTo(7, 8)] }, { actions: b.attack }];
        const withIllegal = [0.5, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
        expect(applyA19KeepAttack(b.unit, illegal, withIllegal, b.unitsHolder, BOTH)).toBe(0);
        expect(withIllegal).toEqual([0.5, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]);
        const native = [{ actions: [b.moveTo(7, 7)] }, { actions: b.attack }];
        const nativeMeans = [0.5, 0.4];
        expect(applyA19KeepAttack(b.unit, native, nativeMeans, b.unitsHolder, BOTH)).toBe(0);
        expect(nativeMeans).toEqual([0.5, 0.4]);
        const shooter = board(PBTypes.AttackVals.RANGE);
        const shooterMeans = [0.5, 0.7];
        const shooterCandidates = [{ actions: shooter.attack }, { actions: [shooter.moveTo(7, 7)] }];
        expect(applyA19KeepAttack(shooter.unit, shooterCandidates, shooterMeans, shooter.unitsHolder, BOTH)).toBe(0);
        expect(shooterMeans).toEqual([0.5, 0.7]);
    });

    test("switches off independently", () => {
        const b = board();
        const candidates = [{ actions: b.attack }, { actions: [b.moveTo(7, 8)] }];
        const off = [0.5, 0.7];
        expect(
            applyA19KeepAttack(b.unit, candidates, off, b.unitsHolder, {
                keepMeleeAttack: false,
                keepContactAttack: false,
            }),
        ).toBe(0);
        expect(off).toEqual([0.5, 0.7]);
        const contactOnly = [0.5, 0.7];
        expect(
            applyA19KeepAttack(b.unit, candidates, contactOnly, b.unitsHolder, {
                keepMeleeAttack: false,
                keepContactAttack: true,
            }),
        ).toBe(1);
        expect(contactOnly).toEqual([0.5, 0.7 - 1]);
    });
});
