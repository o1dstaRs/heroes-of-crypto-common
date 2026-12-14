import {
    AbilityFactory,
    AttackHandler,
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
    createSequenceGameRuntime,
    type GameAction,
    type IDecisionContext,
    type TeamType,
} from "../../src";
import { afterEach, expect, test } from "bun:test";

import { buildPremiumTurnOptions } from "../../src/premium/fight";
import { premiumRangeShot } from "../../src/premium/shot_interception";

const gs = new GridSettings(
    GridConstants.GRID_SIZE,
    GridConstants.MAX_Y,
    GridConstants.MIN_Y,
    GridConstants.MAX_X,
    GridConstants.MIN_X,
    GridConstants.MOVEMENT_DELTA,
    GridConstants.UNIT_SIZE_DELTA,
);
const savedFight = FightStateManager.getInstance().getFightProperties();
const savedRandom = HoCLib.captureDeterministicRandomState();
afterEach(() => {
    FightStateManager.getInstance().setFightProperties(savedFight);
    HoCLib.restoreDeterministicRandomState(savedRandom);
});

const fixture = () => {
    FightStateManager.getInstance().reset();
    const grid = new Grid(gs, GridVals.LAVA_CENTER);
    const unitsHolder = new UnitsHolder(grid);
    const create = (faction: string, name: string, team: TeamType, amount: number, x: number, y: number) => {
        const effects = new EffectFactory();
        const unit = Unit.createUnit(
            HoCConfig.getCreatureConfig(team, faction, name, "", amount),
            gs,
            team,
            UnitVals.CREATURE,
            new AbilityFactory(effects),
            effects,
            false,
        );
        const position = GridMath.getPositionForFootprintAnchor(
            gs,
            { x, y },
            unit.getFootprintWidth(),
            unit.getFootprintHeight(),
        );
        unit.setPosition(position.x, position.y);
        expect(grid.occupyCells(unit.getCells(), unit.getId(), team, unit.getAttackRange(), false, false)).toBe(true);
        unitsHolder.addUnit(unit);
        return unit;
    };
    const elf = create("Nature", "Elf", TeamVals.RIGHT, 91, 13, 9);
    const fairy = create("Nature", "Fairy", TeamVals.LEFT, 139, 1, 12);
    const troglodyte = create("Chaos", "Troglodyte", TeamVals.LEFT, 125, 3, 11);
    const sceneLog = { getLog: () => "", updateLog: () => {}, hasBeenUpdated: () => false };
    const attackHandler = new AttackHandler(gs, grid, sceneLog, {
        add: () => {},
        get: () => [],
        has: () => false,
        clear: () => {},
    });
    const fightProperties = FightStateManager.getInstance().getFightProperties();
    fightProperties.startFight();
    fightProperties.startTurn(elf.getTeam(), 1000);
    const context: IDecisionContext = {
        grid,
        unitsHolder,
        attackHandler,
        matrix: grid.getMatrix(),
        pathHelper: new PathHelper(gs),
        fightProperties,
    };
    const engine = new GameActionEngine({
        ...context,
        fightProperties,
        sceneLog,
        moveHandler: new MoveHandler(gs, grid, unitsHolder),
        getCurrentActiveUnitId: () => elf.getId(),
        runtime: createSequenceGameRuntime({ nowMillis: [1400] }),
    });
    const shot = (aimSide: GridMath.RangeAttackCellSide): Extract<GameAction, { type: "range_attack" }> => ({
        type: "range_attack",
        attackerId: elf.getId(),
        targetId: fairy.getId(),
        aimCell: fairy.getBaseCell(),
        aimSide,
    });
    return { elf, fairy, troglodyte, context, engine, shot };
};

test("Premium excludes the back-edge Fairy ray even when a stale incumbent requests it", () => {
    const f = fixture();
    const action = f.shot(GridMath.RangeAttackCellSide.UP);
    expect(premiumRangeShot(f.elf, action, f.context)).toEqual({ allowed: false });
    const options = buildPremiumTurnOptions(f.elf, f.context, () => [action], 1234);
    expect(options.length).toBeGreaterThan(0);
    expect(
        options.some((option) =>
            option.actions?.some((a) => a.type === "range_attack" && a.targetId === f.fairy.getId()),
        ),
    ).toBe(false);
    expect(
        options.some((option) =>
            option.actions?.some((a) => a.type === "range_attack" && a.targetId === f.troglodyte.getId()),
        ),
    ).toBe(true);
});

test("a selectable intercepted line identifies the same first victim as authoritative combat", () => {
    const f = fixture();
    const action = f.shot(GridMath.RangeAttackCellSide.RIGHT);
    expect(premiumRangeShot(f.elf, action, f.context)).toEqual({
        allowed: true,
        primaryTargetId: f.troglodyte.getId(),
    });
    const fairyHp = f.fairy.getCumulativeHp();
    const troglodyteHp = f.troglodyte.getCumulativeHp();
    HoCLib.setDeterministicRandomSource(() => 0.5);
    expect(f.engine.apply(action).completed).toBe(true);
    expect(f.troglodyte.getCumulativeHp()).toBeLessThan(troglodyteHp);
    expect(f.fairy.getCumulativeHp()).toBe(fairyHp);
});

test("intercepted incumbent labels name Troglodyte and do not invent Fairy damage", () => {
    const f = fixture();
    const action = f.shot(GridMath.RangeAttackCellSide.RIGHT);
    const options = buildPremiumTurnOptions(f.elf, f.context, () => [action], 1234);
    const option = options.find((option) => option.assessment?.recommended)!;
    expect(option.label).toStartWith("Shoot Troglodyte");
    expect(option.label).toContain("toward Fairy");
    expect(option.assessment?.damage).toBeUndefined();
});
