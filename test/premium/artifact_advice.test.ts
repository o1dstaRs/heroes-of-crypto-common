import { CreatureVals, TeamVals, ToFactionName } from "../../src";
import type { IDecisionContext } from "../../src/ai/ai_strategy";
import type { IEnumeratedCandidate } from "../../src/ai/candidates";
import { creatureInfo } from "../../src/ai/setup/creature_score";
import { Tier1Artifact, Tier2Artifact } from "../../src/artifacts/artifact_properties";
import { getSpellConfig } from "../../src/configuration/config_provider";
import { FightProperties } from "../../src/fights/fight_properties";
import { Grid } from "../../src/grid/grid";
import { GRID_SIZE, MAX_X, MAX_Y, MIN_X, MIN_Y, MOVEMENT_DELTA, UNIT_SIZE_DELTA } from "../../src/grid/grid_constants";
import { getPositionForFootprintAnchor } from "../../src/grid/grid_math";
import { GridSettings } from "../../src/grid/grid_settings";
import { createCombatFactories, createUnitFromSpec } from "../../src/simulation/army";
import { Spell } from "../../src/spells/spell";
import { UnitsHolder } from "../../src/units/units_holder";
import { captureDeterministicRandomState } from "../../src/utils/lib";
import { describe, expect, test } from "bun:test";

import {
    premiumArtifactDetails,
    premiumArtifactFitReasons,
    premiumArtifactTurnReasons,
} from "../../src/premium/artifact_advice";

describe("Premium current artifact fit", () => {
    test("keeps current and historical tiers distinct", () => {
        expect(premiumArtifactDetails(1, Tier1Artifact.RIME_CHARM)).toMatchObject({
            tier: 1,
            name: "Rime Charm",
            currentlySelectable: true,
        });
        expect(premiumArtifactDetails(2, Tier2Artifact.RIME_CHARM)).toMatchObject({
            tier: 2,
            name: "Rime Charm",
            currentlySelectable: false,
        });
    });

    test("separates actual magic damage and amplifiable buffs from general spellcasting", () => {
        const roster = [CreatureVals.HYDRA, CreatureVals.ARBALESTER];
        expect(premiumArtifactFitReasons(2, Tier2Artifact.ARCHMAGES_RING, roster, []).join(" ")).toContain(
            "currently has no magic-damage beneficiaries",
        );
        expect(premiumArtifactFitReasons(1, Tier1Artifact.TOME_OF_AMPLIFICATION, roster, []).join(" ")).toContain(
            "Healing, resurrection",
        );
        const threats = premiumArtifactFitReasons(2, Tier2Artifact.AEGIS_OF_THE_ARCANE, roster, [
            CreatureVals.BLACK_DRAGON,
        ]).join(" ");
        expect(threats).toContain("Black Dragon");
        expect(threats).toContain("separate magic-defense roll");
    });

    test("explains new procs, ammunition costs, movement penalties and fatal-hit rules", () => {
        expect(
            premiumArtifactFitReasons(
                2,
                Tier2Artifact.QUIVER_OF_ECHOES,
                [CreatureVals.ORC, CreatureVals.HYDRA],
                [],
            ).join(" "),
        ).toContain("Ranged beneficiaries: Orc");
        expect(premiumArtifactFitReasons(2, Tier2Artifact.QUIVER_OF_ECHOES, [], []).join(" ")).toContain("Dense Flesh");
        expect(premiumArtifactFitReasons(2, Tier2Artifact.GRAVECHAIN, [], []).join(" ")).toContain(
            "enemy placement is still unknown",
        );
        expect(premiumArtifactFitReasons(2, Tier2Artifact.GRAVECHAIN, [], []).join(" ")).toContain(
            "immune or already-bound",
        );
        const fuse = premiumArtifactFitReasons(2, Tier2Artifact.LAST_FUSE, [], []).join(" ");
        expect(fuse).toContain("actual fatal hit");
        expect(fuse).toContain("25%");
        expect(fuse).toContain("25 per attacker stack-power level");
        expect(fuse).toContain("captured attacker power");
        expect(fuse).toContain("successful resurrection prevents");
    });
});

const battlefield = () => {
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
        grid.occupyCells(unit.getCells(), unit.getId(), team, unit.getAttackRange(), false, false);
        unitsHolder.addUnit(unit);
        return unit;
    };
    const attacker = add(CreatureVals.ORC, TeamVals.LEFT, 3);
    const target = add(CreatureVals.GOBLIN_KNIGHT, TeamVals.RIGHT, 7);
    const relay = add(CreatureVals.SQUIRE, TeamVals.RIGHT, 8);
    const end = add(CreatureVals.ARBALESTER, TeamVals.RIGHT, 9);
    const ally = add(CreatureVals.MONK, TeamVals.LEFT, 6);
    const fightProperties = new FightProperties();
    fightProperties.setArtifactPerTeam(TeamVals.LEFT, 2, Tier2Artifact.GRAVECHAIN);
    fightProperties.setArtifactPerTeam(TeamVals.RIGHT, 2, Tier2Artifact.LAST_FUSE);
    unitsHolder.applyArtifacts(fightProperties);
    const context = { grid, unitsHolder, fightProperties } as IDecisionContext;
    const candidate = {
        actions: [{ type: "range_attack", attackerId: attacker.getId(), targetId: target.getId() }],
    } as IEnumeratedCandidate;
    return { attacker, target, relay, end, ally, context, candidate };
};

describe("Premium live artifact explanations", () => {
    test("uses real footprint links and current luck without rolling effects or changing the battlefield", () => {
        const { attacker, relay, end, context, candidate } = battlefield();
        const properties = attacker.getUnitProperties();
        Object.assign(properties, { luck_authoritative: true, luck: 7, luck_mod: 0 });
        relay.applyDebuff(new Spell({ spellProperties: getSpellConfig("Death", "Gravebound"), amount: 1 }));
        const before = structuredClone(
            [...context.unitsHolder.getAllUnits().values()].map((unit) => unit.getUnitProperties()),
        );
        const random = captureDeterministicRandomState();
        const reasons = premiumArtifactTurnReasons(attacker, candidate, context);
        const control = reasons.find((reason) => reason.startsWith("Gravechain:"))!;
        expect(control).toContain(end.getName());
        expect(control).not.toContain(relay.getName());
        expect(control).toContain(`${attacker.getGravechainChance()}%`);
        expect(control).toContain("not additional damage");
        expect(captureDeterministicRandomState()).toEqual(random);
        expect([...context.unitsHolder.getAllUnits().values()].map((unit) => unit.getUnitProperties())).toEqual(before);
    });

    test("explains enemy on-kill blasts while excluding nearby friendly units", () => {
        const { attacker, ally, relay, context, candidate } = battlefield();
        context.fightProperties!.setArtifactPerTeam(TeamVals.LEFT, 2, Tier2Artifact.LAST_FUSE);
        context.unitsHolder.applyArtifacts(context.fightProperties!);
        const reason = premiumArtifactTurnReasons(attacker, candidate, context).find((reason) =>
            reason.startsWith("Last Fuse:"),
        )!;
        expect(reason).toContain(relay.getName());
        expect(reason).not.toContain(ally.getName());
        expect(reason).toContain("Your allies are not damaged");
        expect(reason).toContain("without resurrecting");
        expect(reason).toContain("further explosions");
        expect(reason).not.toContain("guaranteed");
    });
});

test("an enemy Last Fuse does not make finishing that enemy threaten adjacent allies", () => {
    const { attacker, context, candidate } = battlefield();
    expect(
        premiumArtifactTurnReasons(attacker, candidate, context).some((reason) => reason.startsWith("Last Fuse:")),
    ).toBe(false);
});
