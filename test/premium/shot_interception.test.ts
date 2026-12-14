import {
    AbilityFactory,
    AttackHandler,
    AttackVals,
    createSequenceGameRuntime,
    EffectFactory,
    FightStateManager,
    GameActionEngine,
    Grid,
    GridConstants,
    GridMath,
    GridSettings,
    GridVals,
    HoCConfig,
    HoCLib,
    MoveHandler,
    PathHelper,
    TeamVals,
    Unit,
    UnitsHolder,
    UnitVals,
    type GameAction,
    type IDecisionContext,
    type TeamType,
} from "../../src";
import type { IEnumeratedCandidate } from "../../src/ai/candidates";
import { Tier2Artifact } from "../../src/artifacts/artifact_properties";
import { snapshotBattle } from "../../src/simulation/battle_snapshot";
import { afterEach, describe, expect, test } from "bun:test";

import { buildPremiumTurnOptions, selectPremiumCandidates } from "../../src/premium/fight";
import { premiumInterceptedShotLabel, premiumRangeShot } from "../../src/premium/shot_interception";
import { premiumAssessmentReasons, premiumTurnAssessment } from "../../src/premium/turn_assessment";

const settings = new GridSettings(
    GridConstants.GRID_SIZE,
    GridConstants.MAX_Y,
    GridConstants.MIN_Y,
    GridConstants.MAX_X,
    GridConstants.MIN_X,
    GridConstants.MOVEMENT_DELTA,
    GridConstants.UNIT_SIZE_DELTA,
);
const previousFight = FightStateManager.getInstance().getFightProperties();
const previousRandom = HoCLib.captureDeterministicRandomState();
afterEach(() => {
    FightStateManager.getInstance().setFightProperties(previousFight);
    HoCLib.restoreDeterministicRandomState(previousRandom);
});

const fixture = (abilities: string[], count = 2, owned = false) => {
    FightStateManager.getInstance().reset();
    const grid = new Grid(settings, GridVals.NORMAL);
    const unitsHolder = new UnitsHolder(grid);
    const create = (team: TeamType, x: number, ranged: boolean) => {
        const effects = new EffectFactory();
        const names = ranged ? abilities : [];
        const unit = Unit.createUnit(
            {
                ...HoCConfig.getCreatureConfig(team, "Life", "Peasant", "", 100),
                attack_type: ranged ? AttackVals.RANGE : AttackVals.MELEE,
                attack_type_selected: ranged ? AttackVals.RANGE : AttackVals.MELEE,
                range_shots: ranged ? 10 : 0,
                shot_distance: 16,
                abilities: names,
                abilities_descriptions: names.map(() => ""),
                abilities_stack_powered: names.map(() => false),
                abilities_auras: names.map(() => false),
            },
            settings,
            team,
            UnitVals.CREATURE,
            new AbilityFactory(effects),
            effects,
            false,
        );
        const p = GridMath.getPositionForCell(
            { x, y: 7 },
            settings.getMinX(),
            settings.getStep(),
            settings.getHalfStep(),
        );
        unit.setPosition(p.x, p.y);
        expect(grid.occupyCells(unit.getCells(), unit.getId(), team, unit.getAttackRange(), false, false)).toBe(true);
        unitsHolder.addUnit(unit);
        return unit;
    };
    const actor = create(TeamVals.LEFT, 2, true);
    const target = create(TeamVals.RIGHT, 12, false);
    const barrels = [
        { x: 4, y: 7 },
        { x: 6, y: 7 },
        { x: 8, y: 7 },
    ].slice(0, count);
    if (owned) {
        expect(grid.placeArtifactBarrel(TeamVals.LEFT, 0, barrels[0])).toBe(true);
        expect(grid.placeArtifactBarrel(TeamVals.RIGHT, 0, barrels[1])).toBe(true);
    } else grid.setScatteredMountains(barrels);
    const sceneLog = { getLog: () => "", updateLog: () => {}, hasBeenUpdated: () => false };
    const attackHandler = new AttackHandler(settings, grid, sceneLog, {
        add: () => {},
        get: () => [],
        has: () => false,
        clear: () => {},
    });
    const fightProperties = FightStateManager.getInstance().getFightProperties();
    fightProperties.startFight();
    fightProperties.startTurn(actor.getTeam(), 1000);
    const context: IDecisionContext = {
        grid,
        matrix: grid.getMatrix(),
        unitsHolder,
        pathHelper: new PathHelper(settings),
        attackHandler,
        fightProperties,
    };
    const engine = new GameActionEngine({
        ...context,
        fightProperties,
        sceneLog,
        moveHandler: new MoveHandler(settings, grid, unitsHolder),
        getCurrentActiveUnitId: () => actor.getId(),
        runtime: createSequenceGameRuntime({ nowMillis: [1400] }),
    });
    const action: Extract<GameAction, { type: "range_attack" }> = {
        type: "range_attack",
        attackerId: actor.getId(),
        targetId: target.getId(),
    };
    const candidate: IEnumeratedCandidate = {
        kind: "incumbent",
        targetId: target.getId(),
        actions: [action],
        features: {
            moraleDelta: 0,
            luckDelta: 0,
            enemiesNotYetActedFrac: 0,
            alliesNotYetActedFrac: 0,
            lap: 1,
            hourglassSpent: 0,
            spendsRangeShot: 1,
            spendsSpellCharge: 0,
            burnsResurrectionCharge: 0,
            expectedDamage: 999,
            expectedKill: 1,
        },
        shotFeatures: {
            enemyDamage: 999,
            friendlyFireDamage: 0,
            primaryTargetDamage: 999,
            aimTargetDamage: 999,
            targetFirepower: 1,
            targetLevel: 1,
            targetIsRanged: 0,
            targetCanCastSpells: 0,
            targetNotYetActed: 1,
            targetWoundedFraction: 0,
            targetFocusFire: 0,
        },
    };
    return { actor, target, barrels, context, engine, action, candidate };
};

describe("Premium ranged interception", () => {
    for (const abilities of [["Double Shot"], ["Crafted Double Shot"], ["Through Shot", "Double Shot"]]) {
        test(`${abilities.join(" + ")} reports two barrel hits and no unit damage without changing state`, () => {
            const f = fixture(abilities, 3);
            const before = snapshotBattle(f.context.unitsHolder, f.context.grid, f.context.fightProperties!);
            const random = HoCLib.captureDeterministicRandomState();
            const assessment = premiumTurnAssessment(f.actor, f.candidate, f.context);
            expect(assessment.rangedInterception).toEqual({
                barrelCells: f.barrels.slice(0, 2),
                continuesAfterBarrels: false,
            });
            expect(assessment.damage).toBeUndefined();
            expect(assessment.purpose).toBe("obstacle");
            expect(premiumAssessmentReasons(assessment).join(" ")).toContain("does not hit the unit");
            expect(premiumInterceptedShotLabel(assessment.rangedInterception!)).toBe(
                "Clear the barrels at (4, 7), (6, 7)",
            );
            expect(snapshotBattle(f.context.unitsHolder, f.context.grid, f.context.fightProperties!)).toEqual(before);
            expect(HoCLib.captureDeterministicRandomState()).toEqual(random);
            const hp = f.target.getCumulativeHp();
            expect(f.engine.apply(f.action).completed).toBe(true);
            expect(f.target.getCumulativeHp()).toBe(hp);
            expect(f.context.grid.getScatteredMountainsStanding()).toEqual(f.barrels.slice(2));
        });
    }

    test("one barrel consumes the first projectile and the second reaches the unit", () => {
        const f = fixture(["Double Shot"], 1);
        const assessment = premiumTurnAssessment(f.actor, f.candidate, f.context);
        expect(assessment.rangedInterception).toEqual({ barrelCells: f.barrels, continuesAfterBarrels: true });
        expect(assessment.damage).toBeUndefined();
        expect(premiumAssessmentReasons(assessment).join(" ")).toContain("second continues");
        const hp = f.target.getCumulativeHp();
        expect(f.engine.apply(f.action).completed).toBe(true);
        expect(f.target.getCumulativeHp()).toBeLessThan(hp);
        expect(f.context.grid.getScatteredMountainsStanding()).toEqual([]);
    });

    test("blocked single shots are excluded from suggestions and rejected by the native engine", () => {
        const f = fixture([]);
        expect(premiumRangeShot(f.actor, f.action, f.context)).toEqual({ allowed: false });
        expect(premiumTurnAssessment(f.actor, f.candidate, f.context).damage).toBeUndefined();
        const options = buildPremiumTurnOptions(f.actor, f.context, () => [f.action], 1234);
        expect(options.length).toBeGreaterThan(0);
        expect(options.flatMap((option) => option.actions).some((action) => action.type === "range_attack")).toBe(
            false,
        );
        expect(f.engine.apply(f.action).completed).toBe(false);
    });

    test("barrel interactions keep a comparison even when raw candidate estimates show a large gap", () => {
        const f = fixture(["Double Shot"], 1);
        const alternative: IEnumeratedCandidate = {
            ...f.candidate,
            kind: "shot",
            actions: [{ ...f.action, aimSide: 1 }],
            features: { ...f.candidate.features, expectedDamage: 100 },
            shotFeatures: { ...f.candidate.shotFeatures!, enemyDamage: 100, primaryTargetDamage: 100 },
        };
        const candidates = [f.candidate, alternative];
        expect(selectPremiumCandidates(candidates)).toEqual([f.candidate]);
        const assessments = new Map(
            candidates.map((candidate) => [candidate, premiumTurnAssessment(f.actor, candidate, f.context)]),
        );
        expect(selectPremiumCandidates(candidates, assessments)).toEqual(candidates);
    });

    test("ranked suggestions describe owned barrels and remain accepted without mutating the live battle", () => {
        const f = fixture(["Double Shot"], 2, true);
        f.context.fightProperties!.setArtifactPerTeam(f.actor.getTeam(), 2, Tier2Artifact.LAST_FUSE);
        f.context.unitsHolder.applyArtifacts(f.context.fightProperties!);
        expect(f.actor.hasBuffActive("Last Fuse")).toBe(true);
        const before = snapshotBattle(f.context.unitsHolder, f.context.grid, f.context.fightProperties!);
        const options = buildPremiumTurnOptions(f.actor, f.context, () => [f.action], 1234);
        expect(options[0].label).toBe("Clear the barrels at (4, 7), (6, 7)");
        expect(options[0].assessment?.damage).toBeUndefined();
        expect(options[0].assessment?.recommended).toBe(true);
        expect(options[0].reasons.some((reason) => reason.startsWith("Last Fuse:"))).toBe(false);
        expect(snapshotBattle(f.context.unitsHolder, f.context.grid, f.context.fightProperties!)).toEqual(before);
        expect(f.engine.apply(options[0].actions[0]).completed).toBe(true);
        expect(f.context.grid.getScatteredMountainsStanding()).toEqual([]);
    });

    test.each(["Area Throw", "Large Caliber"])("%s bypasses line barrels even with Double Shot", (ability) => {
        const f = fixture([ability, "Double Shot"]);
        expect(premiumRangeShot(f.actor, f.action, f.context)).toEqual({
            allowed: true,
            primaryTargetId: f.target.getId(),
        });
        const hp = f.target.getCumulativeHp();
        expect(f.engine.apply(f.action).completed).toBe(true);
        expect(f.target.getCumulativeHp()).toBeLessThan(hp);
        expect(f.context.grid.getScatteredMountainsStanding()).toEqual(f.barrels);
    });

    test("Break disables barrel-clearing Double Shot", () => {
        const f = fixture(["Double Shot"]);
        f.actor.applyEffect(new EffectFactory().makeEffect("Break")!);
        expect(premiumRangeShot(f.actor, f.action, f.context)).toEqual({ allowed: false });
        expect(f.engine.apply(f.action).completed).toBe(false);
    });
});
