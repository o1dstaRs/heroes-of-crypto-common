import { CreatureVals, TeamVals, ToFactionName } from "../../src";
import type { IDecisionContext } from "../../src/ai/ai_strategy";
import type { IEnumeratedCandidate } from "../../src/ai/candidates";
import { creatureInfo } from "../../src/ai/setup/creature_score";
import { Grid } from "../../src/grid/grid";
import { GRID_SIZE, MAX_X, MAX_Y, MIN_X, MIN_Y, MOVEMENT_DELTA, UNIT_SIZE_DELTA } from "../../src/grid/grid_constants";
import { getPositionForFootprintAnchor } from "../../src/grid/grid_math";
import { GridSettings } from "../../src/grid/grid_settings";
import { createCombatFactories, createUnitFromSpec } from "../../src/simulation/army";
import { UnitsHolder } from "../../src/units/units_holder";
import { captureDeterministicRandomState } from "../../src/utils/lib";
import { describe, expect, spyOn, test } from "bun:test";

import { selectPremiumCandidates } from "../../src/premium/fight";
import { premiumAssessmentReasons, premiumTurnAssessment } from "../../src/premium/turn_assessment";

const fixture = () => {
    const settings = new GridSettings(GRID_SIZE, MAX_Y, MIN_Y, MAX_X, MIN_X, MOVEMENT_DELTA, UNIT_SIZE_DELTA);
    const grid = new Grid(settings, 1);
    const unitsHolder = new UnitsHolder(grid);
    const factories = createCombatFactories();
    const add = (id: number, team: 1 | 2, x: number) => {
        const info = creatureInfo(id)!;
        const unit = createUnitFromSpec(
            { faction: ToFactionName[info.faction], creatureName: info.name, level: info.level, size: 1, amount: 10 },
            team,
            settings,
            factories.abilityFactory,
            factories.effectFactory,
        );
        const position = getPositionForFootprintAnchor(
            settings,
            { x, y: 7 },
            unit.getFootprintWidth(),
            unit.getFootprintHeight(),
        );
        unit.setPosition(position.x, position.y);
        unitsHolder.addUnit(unit);
        return unit;
    };
    const actor = add(CreatureVals.ORC, TeamVals.LEFT, 3);
    const primary = add(CreatureVals.GOBLIN_KNIGHT, TeamVals.RIGHT, 7);
    const aimed = add(CreatureVals.ARBALESTER, TeamVals.RIGHT, 9);
    const hidden = add(CreatureVals.SQUIRE, TeamVals.RIGHT, 5);
    const ally = add(CreatureVals.MONK, TeamVals.LEFT, 8);
    const features: IEnumeratedCandidate["features"] = {
        moraleDelta: 0,
        luckDelta: 0,
        enemiesNotYetActedFrac: 0,
        alliesNotYetActedFrac: 0,
        lap: 1,
        hourglassSpent: 0,
        spendsRangeShot: 1,
        spendsSpellCharge: 0,
        burnsResurrectionCharge: 0,
        expectedDamage: 60,
        expectedKill: 1,
    };
    const shot: IEnumeratedCandidate = {
        kind: "incumbent",
        targetId: primary.getId(),
        actions: [
            {
                type: "range_attack",
                attackerId: actor.getId(),
                targetId: aimed.getId(),
                aimCell: aimed.getBaseCell(),
                aimSide: 1,
            },
        ],
        features,
        shotFeatures: {
            enemyDamage: 100,
            friendlyFireDamage: 40,
            primaryTargetDamage: 65,
            aimTargetDamage: 35,
            targetFirepower: 1,
            targetLevel: 1,
            targetIsRanged: 0,
            targetCanCastSpells: 0,
            targetNotYetActed: 1,
            targetWoundedFraction: 0,
            targetFocusFire: 0,
        },
    };
    return { actor, primary, aimed, hidden, ally, shot, context: { grid, unitsHolder } as IDecisionContext };
};

describe("Premium supported turn assessments", () => {
    test("separates net tactical value, gross enemy loss, friendly loss and the first-hit stack without mutation", () => {
        const { actor, primary, aimed, shot, context } = fixture();
        const before = structuredClone(
            [...context.unitsHolder.getAllUnits().values()].map((unit) => unit.getUnitProperties()),
        );
        const random = captureDeterministicRandomState();
        const assessment = premiumTurnAssessment(actor, shot, context);
        expect(assessment.damage).toMatchObject({
            enemyHpLoss: 100,
            alliedHpLoss: 40,
            primaryHpLoss: 65,
            primaryTarget: { id: primary.getId() },
            aimedTarget: { id: aimed.getId(), hpLoss: 35 },
        });
        const reasons = premiumAssessmentReasons(assessment).join(" ");
        expect(reasons).toContain("about 100 across affected enemies");
        expect(reasons).toContain("about 40 from supported friendly splash");
        expect(reasons).toContain("different stacks");
        expect(reasons).toContain("not a damage band or a guaranteed kill");
        expect(reasons).not.toContain("about 60");
        expect(reasons).not.toContain("may finish");
        expect([...context.unitsHolder.getAllUnits().values()].map((unit) => unit.getUnitProperties())).toEqual(before);
        expect(captureDeterministicRandomState()).toEqual(random);
    });

    test("does not manufacture shot HP forecasts from raw utility, malformed metadata or hidden/dead primary targets", () => {
        const { actor, primary, shot, context } = fixture();
        expect(premiumTurnAssessment(actor, { ...shot, shotFeatures: undefined }, context).damage).toBeUndefined();
        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
            expect(
                premiumTurnAssessment(
                    actor,
                    { ...shot, shotFeatures: { ...shot.shotFeatures!, enemyDamage: value } },
                    context,
                ).damage,
            ).toBeUndefined();
        }
        const hidden = spyOn(primary, "hasBuffActive").mockImplementation((name) => name === "Hidden");
        expect(premiumTurnAssessment(actor, shot, context).damage).toBeUndefined();
        hidden.mockRestore();
        const dead = spyOn(primary, "isDead").mockReturnValue(true);
        expect(premiumTurnAssessment(actor, shot, context).damage).toBeUndefined();
        dead.mockRestore();
        expect(
            premiumTurnAssessment(
                actor,
                {
                    ...shot,
                    actions: [
                        {
                            type: "melee_attack",
                            attackerId: actor.getId(),
                            targetId: primary.getId(),
                            attackFrom: { x: 6, y: 7 },
                        },
                    ],
                },
                context,
            ).damage,
        ).toBeUndefined();
    });

    test("describes the proposed footprint and real action costs without treating adjacency as an attack forecast", () => {
        const { actor, primary, hidden, shot, context } = fixture();
        const visibility = spyOn(hidden, "hasBuffActive").mockImplementation((name) => name === "Hidden");
        const assessment = premiumTurnAssessment(
            actor,
            {
                ...shot,
                actions: [
                    {
                        type: "move_unit",
                        unitId: actor.getId(),
                        path: [
                            { x: 4, y: 7 },
                            { x: 6, y: 7 },
                        ],
                        hasLavaCell: true,
                    },
                ],
                shotFeatures: undefined,
            },
            context,
        );
        expect(assessment.position).toEqual({
            plannedAnchor: { x: 6, y: 7 },
            crossesLava: true,
            crossesWater: false,
            touchingEnemies: [{ id: primary.getId(), name: primary.getName() }],
        });
        expect(actor.getBaseCell()).toEqual({ x: 3, y: 7 });
        expect(premiumAssessmentReasons(assessment).join(" ")).toContain("not a forecast of their next attacks");
        visibility.mockRestore();
        const wait = premiumTurnAssessment(
            actor,
            {
                ...shot,
                actions: [{ type: "wait_turn", unitId: actor.getId() }],
                features: { ...shot.features, spendsRangeShot: 0, hourglassSpent: 1, moraleDelta: -3 },
            },
            context,
        );
        expect(premiumAssessmentReasons(wait).join(" ")).toContain("once-per-lap hourglass");
        expect(premiumAssessmentReasons(wait).join(" ")).toContain("morale -3");
    });

    test("retains the search preference and one comparison without dropping support warnings", () => {
        const { actor, ally, shot, context } = fixture();
        const attack = (aimSide: number): IEnumeratedCandidate => ({
            ...shot,
            kind: "shot",
            actions: [{ type: "range_attack", attackerId: actor.getId(), targetId: ally.getId(), aimSide }],
            features: { ...shot.features, expectedDamage: 999 },
        });
        const support: IEnumeratedCandidate = {
            kind: "spell",
            actions: [
                { type: "cast_spell", casterId: actor.getId(), targetId: ally.getId(), spellName: "Resurrection" },
            ],
            features: {
                ...shot.features,
                expectedDamage: 0,
                expectedKill: 0,
                spendsRangeShot: 0,
                spendsSpellCharge: 1,
                burnsResurrectionCharge: 1,
            },
        };
        const candidates = [attack(2), support, shot, attack(3)];
        const assessments = new Map(
            candidates.map((candidate) => [candidate, premiumTurnAssessment(actor, candidate, context)]),
        );
        const selected = selectPremiumCandidates(candidates, assessments);
        expect(selected).toEqual([shot, candidates[0]]);
        expect(selectPremiumCandidates([shot, support], assessments)).toEqual([shot, support]);
        expect(assessments.get(support)?.purpose).toBe("ally-spell");
        expect(assessments.get(support)?.position).toBeUndefined();
        const reasons = premiumAssessmentReasons(assessments.get(support)!).join(" ");
        expect(reasons).toContain("spell charge");
        expect(reasons).toContain("own resurrection charge");
    });
});
