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

import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
    AI_VERSIONS,
    DEFAULT_AI_VERSION,
    getAIStrategy,
    LATEST_AI_VERSION,
    type IDecisionContext,
    type IEnumeratedCandidate,
} from "../../src/ai";
import { StrategyV0_8 } from "../../src/ai/versions/v0_8";
import { StrategyV0_8S } from "../../src/ai/versions/v0_8s";
import {
    selectV08STargetPressureCandidate,
    V08_TARGET_PRESSURE_START_LAP,
    V08S_URGENT_FINISH_START_LAP,
} from "../../src/ai/versions/v0_8s_finish";
import { getSpellConfig } from "../../src/configuration/config_provider";
import { FightStateManager } from "../../src/fights/fight_state_manager";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { PathHelper } from "../../src/grid/path_helper";
import { SceneLogMock } from "../../src/scene/scene_log_mock";
import { buildRoster, makeRng } from "../../src/simulation/army";
import { runMatch } from "../../src/simulation/battle_engine";
import { Spell } from "../../src/spells/spell";
import type { Unit } from "../../src/units/unit";
import { createCombatTestContext, createTestUnit, placeUnit, testGridSettings } from "../helpers/combat";

const SEARCH_ENV_KEYS = [
    "V07_SEARCH",
    "Q2_WAIT_ABLATION",
    "Q2_ORACLE",
    "SEARCH_VERSIONS",
    "V08_A13_SEARCH",
    "V08_RANGED_POSITION_VERSIONS",
] as const;
const savedSearchEnv = Object.fromEntries(SEARCH_ENV_KEYS.map((key) => [key, process.env[key]]));
const LEFT = PBTypes.TeamVals.LEFT;
const RIGHT = PBTypes.TeamVals.RIGHT;
const MELEE = PBTypes.AttackVals.MELEE;
const RANGE = PBTypes.AttackVals.RANGE;

const candidate = (
    actor: Unit,
    target: Unit,
    options: {
        damage: number;
        kill?: 0 | 1;
        kind?: "melee" | "shot";
        move?: boolean;
        primaryDamage?: number;
    },
): IEnumeratedCandidate => {
    const kind = options.kind ?? "melee";
    return {
        kind,
        targetId: target.getId(),
        actions: [
            ...(options.move ? [{ type: "move_unit", unitId: actor.getId(), path: [{ x: 6, y: 6 }] } as const] : []),
            kind === "shot"
                ? ({ type: "range_attack", attackerId: actor.getId(), targetId: target.getId() } as const)
                : ({
                      type: "melee_attack",
                      attackerId: actor.getId(),
                      targetId: target.getId(),
                      attackFrom: actor.getBaseCell(),
                  } as const),
        ],
        ...(kind === "shot"
            ? {
                  shotFeatures: {
                      primaryTargetDamage: options.primaryDamage ?? options.damage,
                  } as IEnumeratedCandidate["shotFeatures"],
              }
            : {}),
        features: {
            moraleDelta: 0,
            luckDelta: 0,
            enemiesNotYetActedFrac: 0,
            alliesNotYetActedFrac: 0,
            lap: 6,
            hourglassSpent: 0,
            spendsRangeShot: kind === "shot" ? 1 : 0,
            spendsSpellCharge: 0,
            burnsResurrectionCharge: 0,
            expectedDamage: options.damage,
            expectedKill: options.kill ?? 0,
        },
    };
};

function schedulerFixture(): {
    actor: Unit;
    context: IDecisionContext;
    placeTarget: (target: Unit, cell: { x: number; y: number }) => Unit;
} {
    const combat = createCombatTestContext();
    const actor = createTestUnit({ team: LEFT, name: "Scheduler", attackType: MELEE, attack: 10 });
    placeUnit(combat.grid, combat.unitsHolder, actor, { x: 5, y: 5 });
    return {
        actor,
        context: {
            grid: combat.grid,
            matrix: combat.grid.getMatrix(),
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            attackHandler: combat.attackHandler,
            fightProperties: FightStateManager.getInstance().getFightProperties(),
        },
        placeTarget: (target, cell) => {
            placeUnit(combat.grid, combat.unitsHolder, target, cell);
            return target;
        },
    };
}

beforeEach(() => {
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
    for (const key of SEARCH_ENV_KEYS) {
        const value = savedSearchEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

describe("v0.8 search measurement alias", () => {
    it("is registered immediately before v0.8 without becoming latest or default", () => {
        const alias = getAIStrategy("v0.8s");
        expect(alias).toBeInstanceOf(StrategyV0_8);
        expect(alias.version).toBe("v0.8s");
        expect(Object.getOwnPropertyNames(StrategyV0_8S.prototype)).toEqual(["constructor"]);
        expect(AI_VERSIONS.indexOf("v0.8s")).toBe(AI_VERSIONS.indexOf("v0.8") - 1);
        expect(LATEST_AI_VERSION).toBe("v0.8");
        expect(DEFAULT_AI_VERSION).toBe("v0.8");
    });

    it("plays byte-identically to v0.8 before the lap-6 experiment boundary", () => {
        process.env.V08_A13_SEARCH = "0";
        // Isolate the measurement alias from the separately scoped production ranged-positioning probe.
        // By default that probe intentionally applies to v0.8 but not its v0.8s control seat.
        process.env.V08_RANGED_POSITION_VERSIONS = "";
        const seed = 20260719;
        const roster = buildRoster(makeRng(seed));
        const config = { redVersion: "v0.7", roster, seed, maxLaps: 5 } as const;
        const baseline = runMatch({ ...structuredClone(config), greenVersion: "v0.8" });
        const aliased = runMatch({ ...structuredClone(config), greenVersion: "v0.8s" });

        expect(aliased.outcome.green.version).toBe("v0.8s");
        aliased.outcome.green.version = "v0.8";
        expect(aliased).toEqual(baseline);
    });

    it("pins plain v0.7 and the baked a13 direct-policy baseline byte-for-byte", () => {
        process.env.V08_A13_SEARCH = "0";
        const seed = 20260719;
        const digest = (version: "v0.7" | "v0.8"): string => {
            const roster = buildRoster(makeRng(seed));
            const result = runMatch({ greenVersion: version, redVersion: "v0.7", roster, seed, maxLaps: 60 });
            return createHash("sha256").update(JSON.stringify(result)).digest("hex");
        };

        // Re-pinned after the hasUnactedTeammate wait gate changed these seeded action traces. Two isolated
        // runs produced the same hashes with no rejected actions or rejected waits for either version.
        // Re-pinned again after enabling Wandering Mage (Chaos L1) grew the L1 draft pool 15 -> 16, which shifts
        // every seeded roster draw and therefore both traces. Two isolated runs reproduced these hashes.
        // Re-pinned again after enabling Zena (Chaos L2) grew the L2 draft pool 12 -> 13, shifting the same
        // seeded draw. Two isolated runs reproduced these hashes.
        // Re-pinned after the L2/L3 catalogs grew (Wyvern..Nightmare) and poison began stacking; both shift the
        // same seeded draw and its combat trace.
        // Re-pinned after v0.1's validated MOVE/fallback route began completing an adjacent melee as a
        // standalone move + stationary strike. That base contract propagates through v0.7; two isolated runs
        // reproduced this trace with no rejected actions.
        // Re-pinned after primary v0.1 move-and-strike began using the same explicit move lifecycle as its
        // fallback route. Fire Wall, Vine, smoke, moved-state, and movement events now resolve before the
        // stationary strike instead of being bypassed by an integrated path. Two isolated runs reproduced it.
        // Re-pinned after Tsar Cannon's shot range grew 8.5 -> 9.5 and its damage, attack, and armor increased;
        // both sides field these units across the seeded draws, so every trace containing one diverges from that
        // point on. Two isolated runs reproduced this digest byte-identically.
        // Re-pinned for the pure-fractional steps call (getSteps no longer rounds, 2026-08-06): every
        // x.5-x.9-step unit reaches one straight cell less, so all seeded movement diverges. Two isolated
        // runs reproduced this digest byte-identically.
        // Re-pinned 2026-08-16 for the squared ranged falloff: falloff bands are squares of WHOLE cells
        // (the fractional shot_distance stat is floored on the board) measured in king moves, and a band's
        // last cell stays full strength, so every seeded trace diverges at its first shot. Two isolated
        // runs reproduced this digest byte-identically.
        // Re-pinned 2026-08-25 for the mounted class shipping 2x1 with the size-2 art tier (Point X3):
        // the seeded rosters field mounted stacks, and a two-cell body changes placement, pathing and
        // adjacency from the first lap, so both traces diverge from placement on. Two isolated runs
        // reproduced this digest byte-identically.
        // Re-pinned 2026-08-29 after Warding Mane became a board-wide living-source Blessing: seeded
        // Manticore fights no longer depend on a two-cell radius. Two isolated runs reproduced this digest.
        // Re-pinned 2026-10-18 for Dryad's cost and Cyclops's attack/damage tuning. The previous config
        // reproduces the old digests; two isolated runs of this config agree with zero rejected actions.
        // Re-pinned 2026-10-20 for area-counter splash journaling: only impactDamage/secondaryHits on
        // two recorded actions change. Comparing with the committed handler preserved every decision,
        // battle outcome and other result field, with zero rejected actions. Two isolated runs agree.
        // Re-pinned 2026-11-04 for Cyclops: 75 HP, 19-23 damage, 20 armor. The prior config restores
        // 7cf65956b787dbc67313ca1f05d8e8cc667df574c7c646582c4ffd160fbd85f1; two updated runs agree.
        // Re-pinned 2026-11-05 for Abomination +2 armor, Healer +1 and Blacksmith +1. The old-armor
        // control restores aa5a6f53ac14d4bab234928e98069b330c0f2e2ebd1f8e4e11f5f81001050f4f;
        // two updated runs agree with zero rejected actions.
        // Re-pinned 2026-11-19 for the requested six-unit HP/armor balance pass. The old-stat control
        // restores 855a02781d7fda61e46203e9dde56b97535b8588bcbceb423c14a322182defeb;
        // two new-stat runs agree with zero rejected actions.
        // Re-pinned for Cyclops XP 124, Attack 20 and Triumphant Roar. Two isolated runs agree.
        // Re-pinned for Cyclops armor 20 -> 19. Restoring 20 reproduces the prior digest.
        // Two isolated runs agree with zero rejected actions.
        expect(digest("v0.7")).toBe("01f8a685f2aa0014de560b413c93f30bc3574eedbc6f59bab791b1521db2c16d");
        // Re-pinned after a stack of ONE with its Resurrection charge started raising itself (floor(1/2) was
        // 0, so a lone Angel simply died). Only the v0.8 trace moves — the v0.7 line above still reproduces,
        // so the fights where it matters are v0.8's. Two isolated runs reproduced this hash.
        // Re-pinned with the same MOVE/fallback completion change plus truthful Through Shot/physical-AOE
        // damage metadata used by v0.8's direct finish scheduler. Two isolated runs reproduced this trace.
        // Re-pinned after v0.8's Healer sustain router began preserving real front-stack HP instead of casting
        // armor over an available heal. The v0.7 control hash above remains byte-identical, both runs finish
        // with zero rejected actions, and two clean-source runs reproduced the v0.8 trace below.
        // Re-pinned with the same Tsar Cannon range / Dryad damage balance change; two isolated runs
        // reproduced this digest byte-identically alongside the v0.7 control above.
        // Re-pinned after splash-target selection makes Gargantuan and Cyclops prefer higher-net-damage clusters,
        // then again after Tsar Cannon's range, damage, attack, and armor buff. The v0.7 control above still
        // reproduces byte-identically.
        // Two isolated runs reproduced this digest.
        // Re-pinned 2026-08-15 for the Deep-Wounds-applied-once engine fix (the attack handler and Double
        // Punch each folded 1 + power/100 into the ability multiplier that calculateAttackDamage applied
        // again, squaring the bonus) — v0.8's melee damage estimate mirrored that duplicate and now applies
        // it once too, so its pricing and this trace both move. The v0.7 control hash above still reproduces
        // byte-identically. Two isolated runs reproduced this digest.
        // Re-pinned 2026-08-16 with the same squared-falloff change as the v0.7 control above; v0.8's own
        // ranged pricing mirrors the engine bands, so its trace moves too. Two isolated runs reproduced it.
        // Re-pinned 2026-08-25 with the same mounted-class 2x1 catalog change as the v0.7 control above.
        // Two isolated runs reproduced it.
        // Re-pinned 2026-08-29 with the same Warding Mane Blessing change as the v0.7 control above.
        // Two isolated runs reproduced it.
        // Re-pinned 2026-09-12 for the Through Shot LINE policy: v0.8 now takes the shot that pierces the most
        // valuable set of enemies, including a free line aimed at a world point (test/ai/through_shot_free_aim).
        // The seeded rosters field Tsar Cannons, so the v0.8 trace diverges at its first such shot; the v0.7
        // digest above is untouched (the frozen versions only gain the line behind V06_THROUGH_SHOT). Two
        // isolated runs reproduced this digest byte-identically.
        // Re-pinned 2026-09-25: only melee may follow a move in the same turn. v0.8's ranged positioning no
        // longer steps a shooter forward and then fires (the engine now rejects that shot), so its trace moves;
        // the v0.7 control above is untouched (v0.7 never planned move-then-shoot). Two isolated runs reproduced
        // this digest, both with zero rejected actions.
        // The same 2026-10-18 balance tuning changes this trace too, with identical verification.
        // The same area-counter journal update changes only those observation counters here too.
        // The same Cyclops update moves this trace. The prior config restores
        // ad13ab7449c986e8e53ceafae5af3305afce41113c39feceaafefc7f6ee29b53; two updated runs agree.
        // The same 2026-11-05 armor changes move this trace. The old-armor control restores
        // 6157cbf8d772939d93da0b55db9a5829ef846d979329c3d073c1a5acafcf734c; two updated runs agree.
        // The same 2026-11-19 balance pass moves this trace. The old-stat control restores
        // 917c16b76a800c614b0a6d82b5e53684d477aecedafd821962b30848fc4cf17c;
        // two new-stat runs agree with zero rejected actions.
        // The same Cyclops update moves this trace. Two isolated runs agree.
        // The 20 -> 19 armor change also moves the v0.8 trace. The control and both new runs agree.
        expect(digest("v0.8")).toBe("05cb24920bcd4fe7c5d11135a845baf8b1e92c8e2e3ca45e8664e9957f5f8c3b");
    });

    it("takes an immediate kill before harder unfinished work", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const killable = placeTarget(createTestUnit({ team: RIGHT, name: "Kill now", maxHp: 10, amountAlive: 1 }), {
            x: 5,
            y: 6,
        });
        const blocker = placeTarget(
            createTestUnit({ team: RIGHT, name: "Long blocker", maxHp: 100, amountAlive: 10 }),
            { x: 7, y: 5 },
        );
        const kill = candidate(actor, killable, { damage: 10, kill: 1 });
        const hard = candidate(actor, blocker, { damage: 1 });

        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [hard, kill])).toBe(kill);
    });

    it("groups delivery by target and prefers kill, damage, then stationary attack", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const target = placeTarget(createTestUnit({ team: RIGHT, name: "Shared target", maxHp: 100, amountAlive: 1 }), {
            x: 5,
            y: 6,
        });
        const moving = candidate(actor, target, { damage: 20, move: true });
        const stationary = candidate(actor, target, { damage: 20 });
        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [moving, stationary])).toBe(stationary);

        const stronger = candidate(actor, target, { damage: 30, move: true });
        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [stationary, stronger])).toBe(stronger);

        const kill = candidate(actor, target, { damage: 10, kill: 1, move: true });
        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [stronger, kill])).toBe(kill);
    });

    it("prices repeated Wild Regeneration into hardest-work target selection", () => {
        const regeneration = schedulerFixture();
        const ordinary = regeneration.placeTarget(
            createTestUnit({ team: RIGHT, name: "Ordinary", maxHp: 15, amountAlive: 10 }),
            { x: 5, y: 6 },
        );
        const regenerating = regeneration.placeTarget(
            createTestUnit({
                team: RIGHT,
                name: "Regenerator",
                maxHp: 100,
                amountAlive: 1,
                abilities: ["Wild Regeneration"],
            }),
            { x: 7, y: 5 },
        );
        const ordinaryDelivery = candidate(regeneration.actor, ordinary, { damage: 100 });
        const regenerationDelivery = candidate(regeneration.actor, regenerating, { damage: 100 });
        expect(
            selectV08STargetPressureCandidate(regeneration.actor, regeneration.context.unitsHolder, [
                ordinaryDelivery,
                regenerationDelivery,
            ]),
        ).toBe(regenerationDelivery);
    });

    it("defers nonlethal melee into fresh Dulling Defense while another positive target exists", () => {
        const dulling = schedulerFixture();
        const plainTank = dulling.placeTarget(
            createTestUnit({ team: RIGHT, name: "Plain tank", maxHp: 120, amountAlive: 1 }),
            { x: 5, y: 6 },
        );
        const dullingTank = dulling.placeTarget(
            createTestUnit({
                team: RIGHT,
                name: "Dulling tank",
                maxHp: 100,
                amountAlive: 1,
                abilities: ["Dulling Defense"],
            }),
            { x: 7, y: 5 },
        );
        const plainDelivery = candidate(dulling.actor, plainTank, { damage: 20 });
        const dullingDelivery = candidate(dulling.actor, dullingTank, { damage: 20 });
        expect(
            selectV08STargetPressureCandidate(dulling.actor, dulling.context.unitsHolder, [
                plainDelivery,
                dullingDelivery,
            ]),
        ).toBe(plainDelivery);
        expect(selectV08STargetPressureCandidate(dulling.actor, dulling.context.unitsHolder, [dullingDelivery])).toBe(
            dullingDelivery,
        );
    });

    it("does not defer a knight who will not answer", () => {
        const dulling = schedulerFixture();
        const plainTank = dulling.placeTarget(
            createTestUnit({ team: RIGHT, name: "Plain tank", maxHp: 100, amountAlive: 1, attack: 10 }),
            { x: 5, y: 6 },
        );
        const dullingTank = dulling.placeTarget(
            createTestUnit({
                team: RIGHT,
                name: "Dulling tank",
                maxHp: 100,
                amountAlive: 1,
                attack: 10,
                abilities: ["Dulling Defense"],
            }),
            { x: 7, y: 5 },
        );
        const dullingDelivery = candidate(dulling.actor, dullingTank, { damage: 20 });
        const plainDelivery = candidate(dulling.actor, plainTank, { damage: 20 });
        const fightProperties = dulling.context.fightProperties;

        expect(
            selectV08STargetPressureCandidate(
                dulling.actor,
                dulling.context.unitsHolder,
                [dullingDelivery, plainDelivery],
                V08_TARGET_PRESSURE_START_LAP,
                fightProperties,
            ),
        ).toBe(plainDelivery);

        fightProperties!.addRepliedAttack(dullingTank.getId());
        expect(
            selectV08STargetPressureCandidate(
                dulling.actor,
                dulling.context.unitsHolder,
                [dullingDelivery, plainDelivery],
                V08_TARGET_PRESSURE_START_LAP,
                fightProperties,
            ),
        ).toBe(dullingDelivery);
    });

    it("treats the knight's own swing as a reason to attack the unit he can still dull", () => {
        const { context, placeTarget } = schedulerFixture();
        const knight = createTestUnit({
            team: LEFT,
            name: "Knight",
            attack: 10,
            abilities: ["Dulling Defense"],
        });
        const ordinary = createTestUnit({ team: LEFT, name: "Ordinary", attack: 10 });
        const spent = placeTarget(
            createTestUnit({ team: RIGHT, name: "Spent", maxHp: 100, amountAlive: 1, attack: 1 }),
            { x: 5, y: 6 },
        );
        const cuttable = placeTarget(
            createTestUnit({ team: RIGHT, name: "Cuttable", maxHp: 100, amountAlive: 1, attack: 12 }),
            { x: 7, y: 5 },
        );
        const bulky = placeTarget(
            createTestUnit({ team: RIGHT, name: "Bulky", maxHp: 200, amountAlive: 1, attack: 1 }),
            { x: 8, y: 8 },
        );
        const spentDelivery = candidate(knight, spent, { damage: 20 });
        const cuttableDelivery = candidate(knight, cuttable, { damage: 20 });
        const bulkyDelivery = candidate(knight, bulky, { damage: 20 });
        const shot = candidate(knight, cuttable, { kind: "shot", damage: 20 });
        const biggerShot = candidate(knight, cuttable, { kind: "shot", damage: 40 });
        const kill = candidate(knight, spent, { damage: 20, kill: 1 });

        expect(selectV08STargetPressureCandidate(knight, context.unitsHolder, [spentDelivery, cuttableDelivery])).toBe(
            cuttableDelivery,
        );
        expect(
            selectV08STargetPressureCandidate(ordinary, context.unitsHolder, [spentDelivery, cuttableDelivery]),
        ).toBe(spentDelivery);
        expect(selectV08STargetPressureCandidate(knight, context.unitsHolder, [cuttableDelivery, bulkyDelivery])).toBe(
            bulkyDelivery,
        );
        expect(selectV08STargetPressureCandidate(knight, context.unitsHolder, [shot, cuttableDelivery])).toBe(
            cuttableDelivery,
        );
        expect(selectV08STargetPressureCandidate(knight, context.unitsHolder, [cuttableDelivery, biggerShot])).toBe(
            biggerShot,
        );
        expect(selectV08STargetPressureCandidate(knight, context.unitsHolder, [cuttableDelivery, kill])).toBe(kill);
    });

    it("preserves the exact same-target incumbent unless an alternative creates an immediate kill", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const target = placeTarget(createTestUnit({ team: RIGHT, name: "Same target", maxHp: 100, amountAlive: 1 }), {
            x: 5,
            y: 6,
        });
        const incumbent = {
            ...candidate(actor, target, { damage: 10 }),
            kind: "incumbent" as const,
        } satisfies IEnumeratedCandidate;
        const strongerStandCell = candidate(actor, target, { damage: 30, move: true });
        const finishingStandCell = candidate(actor, target, { damage: 10, kill: 1, move: true });

        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [strongerStandCell, incumbent])).toBe(
            incumbent,
        );
        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [incumbent, finishingStandCell])).toBe(
            finishingStandCell,
        );
    });

    it("finishes the most-wounded reachable target before opening fresh hard work", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const wounded = createTestUnit({ team: RIGHT, name: "Wounded focus", maxHp: 100, amountAlive: 1 });
        wounded.applyDamage(60, 0, new SceneLogMock());
        placeTarget(wounded, { x: 5, y: 6 });
        const freshHard = placeTarget(
            createTestUnit({ team: RIGHT, name: "Fresh hard", maxHp: 100, amountAlive: 10 }),
            { x: 7, y: 5 },
        );
        const focusedDelivery = candidate(actor, wounded, { damage: 10 });
        const freshDelivery = candidate(actor, freshHard, { damage: 1 });

        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [freshDelivery, focusedDelivery])).toBe(
            focusedDelivery,
        );
    });

    it("uses primary-target shot damage rather than aggregate AOE damage for remaining work", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const splashPrimary = placeTarget(
            createTestUnit({ team: RIGHT, name: "Splash primary", maxHp: 100, amountAlive: 1 }),
            { x: 5, y: 6 },
        );
        const directPrimary = placeTarget(
            createTestUnit({ team: RIGHT, name: "Direct primary", maxHp: 200, amountAlive: 1 }),
            { x: 7, y: 5 },
        );
        const splash = candidate(actor, splashPrimary, { kind: "shot", damage: 200, primaryDamage: 10 });
        const direct = candidate(actor, directPrimary, { kind: "shot", damage: 80, primaryDamage: 80 });

        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [direct, splash])).toBe(splash);
    });

    it("never forces a positive-primary shot whose friendly-fire-adjusted damage is non-positive", () => {
        const { actor, context, placeTarget } = schedulerFixture();
        const unsafeTarget = placeTarget(
            createTestUnit({ team: RIGHT, name: "Unsafe primary", maxHp: 100, amountAlive: 1 }),
            { x: 5, y: 6 },
        );
        const cleanTarget = placeTarget(
            createTestUnit({ team: RIGHT, name: "Clean primary", maxHp: 100, amountAlive: 1 }),
            { x: 7, y: 5 },
        );
        const friendlyFire = candidate(actor, unsafeTarget, {
            kind: "shot",
            damage: -50,
            primaryDamage: 100,
            kill: 1,
        });
        const clean = candidate(actor, cleanTarget, { kind: "shot", damage: 10, primaryDamage: 10 });

        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [friendlyFire])).toBeUndefined();
        expect(selectV08STargetPressureCandidate(actor, context.unitsHolder, [friendlyFire, clean])).toBe(clean);
    });

    it("keeps a non-dominant stronger-ranged screen waiting through lap 8 and forces an advance at lap 9", () => {
        const combat = createCombatTestContext();
        const fightProperties = FightStateManager.getInstance().getFightProperties();
        const screen = createTestUnit({ team: LEFT, name: "Screen", attackType: MELEE, initiative: 2 });
        const ownShooter = createTestUnit({
            team: LEFT,
            name: "Strong shooter",
            attackType: RANGE,
            amountAlive: 1,
            rangeShots: 10,
            damageMin: 100,
            damageMax: 100,
        });
        const enemyShooter = createTestUnit({
            team: RIGHT,
            name: "Weak shooter",
            attackType: RANGE,
            amountAlive: 1,
            maxHp: 100,
            rangeShots: 1,
            damageMin: 1,
            damageMax: 1,
        });
        placeUnit(combat.grid, combat.unitsHolder, screen, { x: 5, y: 3 });
        placeUnit(combat.grid, combat.unitsHolder, ownShooter, { x: 2, y: 2 });
        placeUnit(combat.grid, combat.unitsHolder, enemyShooter, { x: 12, y: 13 });
        fightProperties.setTeamUnitsAlive(LEFT, 2);
        fightProperties.setTeamUnitsAlive(RIGHT, 1);
        const context: IDecisionContext = {
            grid: combat.grid,
            matrix: combat.grid.getMatrix(),
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            attackHandler: combat.attackHandler,
            fightProperties,
        };
        while (fightProperties.getCurrentLap() < V08S_URGENT_FINISH_START_LAP - 1) fightProperties.flipLap();

        expect(new StrategyV0_8S().decideTurn(screen, context)).toEqual([
            { type: "wait_turn", unitId: screen.getId() },
        ]);
        fightProperties.flipLap();
        const urgent = new StrategyV0_8S().decideTurn(screen, context);
        expect(urgent.some((action) => action.type === "wait_turn")).toBe(false);
        expect(urgent.some((action) => action.type === "move_unit")).toBe(true);
    });

    it("closes on a sole surviving enemy summon in the lap-9 sprint", () => {
        const combat = createCombatTestContext();
        const fightProperties = FightStateManager.getInstance().getFightProperties();
        const actor = createTestUnit({ team: LEFT, name: "Summon finisher", attackType: MELEE, initiative: 2 });
        const ownShooter = createTestUnit({
            team: LEFT,
            name: "Strong shooter",
            attackType: RANGE,
            amountAlive: 1,
            rangeShots: 10,
            damageMin: 100,
            damageMax: 100,
        });
        const summonedEnemy = createTestUnit({
            team: RIGHT,
            name: "Last summon",
            attackType: RANGE,
            maxHp: 100,
            amountAlive: 1,
            rangeShots: 1,
            damageMin: 1,
            damageMax: 1,
            summoned: true,
        });
        placeUnit(combat.grid, combat.unitsHolder, actor, { x: 5, y: 3 });
        placeUnit(combat.grid, combat.unitsHolder, ownShooter, { x: 2, y: 2 });
        placeUnit(combat.grid, combat.unitsHolder, summonedEnemy, { x: 12, y: 13 });
        fightProperties.setTeamUnitsAlive(LEFT, 2);
        // Summons are intentionally absent from original-stack accounting. The terminal sprint must use the
        // living board state instead of treating this fight as already empty.
        fightProperties.setTeamUnitsAlive(RIGHT, 0);
        while (fightProperties.getCurrentLap() < V08S_URGENT_FINISH_START_LAP) fightProperties.flipLap();
        const context: IDecisionContext = {
            grid: combat.grid,
            matrix: combat.grid.getMatrix(),
            unitsHolder: combat.unitsHolder,
            pathHelper: new PathHelper(testGridSettings),
            attackHandler: combat.attackHandler,
            fightProperties,
        };

        const production = new StrategyV0_8().decideTurn(actor, context);
        const alias = new StrategyV0_8S().decideTurn(actor, context);
        expect(alias).toEqual(production);
        expect(production.some((action) => action.type === "wait_turn" || action.type === "defend_turn")).toBe(false);
        const move = production.find((action) => action.type === "move_unit");
        expect(move).toBeDefined();
        const destination = move?.type === "move_unit" ? move.path.at(-1) : undefined;
        expect(destination).toBeDefined();
        const enemyCell = summonedEnemy.getBaseCell();
        const distance = (cell: { x: number; y: number }): number =>
            Math.abs(cell.x - enemyCell.x) + Math.abs(cell.y - enemyCell.y);
        expect(distance(destination!)).toBeLessThan(distance(actor.getBaseCell()));
    });

    it("keeps taking a clean shot regardless of ranged posture instead of turning superiority into a skip", () => {
        const decide = (ownAmount: number, ownDamage: number, enemyAmount: number, enemyDamage: number) => {
            const combat = createCombatTestContext();
            const fightProperties = FightStateManager.getInstance().getFightProperties();
            const shooter = createTestUnit({
                team: LEFT,
                name: "Own shooter",
                attackType: RANGE,
                amountAlive: ownAmount,
                damageMin: ownDamage,
                damageMax: ownDamage,
                rangeShots: 1,
                shotDistance: 1,
                initiative: 2,
            });
            const ownScreen = createTestUnit({ team: LEFT, name: "Own screen", attackType: MELEE });
            const enemyShooter = createTestUnit({
                team: RIGHT,
                name: "Enemy shooter",
                attackType: RANGE,
                amountAlive: enemyAmount,
                damageMin: enemyDamage,
                damageMax: enemyDamage,
                rangeShots: 1,
                shotDistance: 1,
            });
            const enemyScreen = createTestUnit({ team: RIGHT, name: "Enemy screen", attackType: MELEE });
            placeUnit(combat.grid, combat.unitsHolder, shooter, { x: 5, y: 2 });
            placeUnit(combat.grid, combat.unitsHolder, ownScreen, { x: 7, y: 2 });
            placeUnit(combat.grid, combat.unitsHolder, enemyScreen, { x: 5, y: 8 });
            placeUnit(combat.grid, combat.unitsHolder, enemyShooter, { x: 12, y: 14 });
            enemyShooter.applyBuff(
                new Spell({
                    spellProperties: getSpellConfig("System", "Hidden"),
                    amount: 1,
                }),
            );
            fightProperties.setTeamUnitsAlive(LEFT, 2);
            fightProperties.setTeamUnitsAlive(RIGHT, 2);
            const context: IDecisionContext = {
                grid: combat.grid,
                matrix: combat.grid.getMatrix(),
                unitsHolder: combat.unitsHolder,
                pathHelper: new PathHelper(testGridSettings),
                attackHandler: combat.attackHandler,
                fightProperties,
            };
            return new StrategyV0_8S().decideTurn(shooter, context);
        };

        // The weaker ranged side must act rather than wait for the superior shooter to dictate the engagement.
        const actuallyWeaker = decide(1, 10, 100, 1);
        expect(actuallyWeaker.some((action) => action.type === "wait_turn")).toBe(false);
        expect(actuallyWeaker.some((action) => action.type === "range_attack")).toBe(true);

        // The stronger ranged side may hold its screen, but the shooter itself still takes an available shot.
        const actuallyStronger = decide(100, 1, 1, 10);
        expect(actuallyStronger.some((action) => action.type === "wait_turn")).toBe(false);
        expect(actuallyStronger.some((action) => action.type === "range_attack")).toBe(true);
    });
});
