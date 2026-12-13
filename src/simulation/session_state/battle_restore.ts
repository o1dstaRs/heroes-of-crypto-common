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

import { Ability } from "../../abilities/ability";
import type { AbilityFactory } from "../../abilities/ability_factory";
import { AuraEffect } from "../../effects/aura_effect";
import { Effect } from "../../effects/effect";
import { AppliedAuraEffectProperties } from "../../effects/effect_properties";
import type { EffectFactory } from "../../effects/effect_factory";
import type { FightProperties } from "../../fights/fight_properties";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import type { Grid } from "../../grid/grid";
import type { GridSettings } from "../../grid/grid_settings";
import { AppliedSpell } from "../../spells/applied_spell";
import { FireWall, FireWalls } from "../../spells/fire_walls";
import { SmokeCloud, SmokeClouds } from "../../spells/smoke_clouds";
import { Spell } from "../../spells/spell";
import { Vine, Vines } from "../../spells/vines";
import { Unit } from "../../units/unit";
import type { UnitsHolder } from "../../units/units_holder";
import { snapshotBattle } from "../battle_snapshot";

import { buildUnitProperties } from "./creature_lookup";
import type { DamageStatisticHolder, IDamageStatisticHolderSnapshot } from "./damage_statistic_holder";

/*
 * Rebuilding a live game's battle from its restart state (moved from the server's PlaySession.restoreRestartState, so a
 * browser rebuilding a server battle gets the same one). Every class instance is reconstructed from live code
 * (prototypes never come from disk): units through the same factory that built them originally, then the persisted
 * plain field bags overlaid; rich lists (buffs/effects/auras/spells/abilities) re-attached through their data-only
 * prototypes. Throws on any inconsistency.
 */

/** One stack as the restart state stores it: its identity and its plain field bag. */
export interface IRestartUnit {
    readonly id: string;
    readonly team: TeamType;
    readonly creatureId: number;
    readonly summoned: boolean;
    readonly bag: Record<string, unknown>;
}

/** The battle half of a restart state: the stacks, the grid, fight and holder field bags and the damage statistics. */
export interface IRestartBattleBags {
    readonly units: readonly IRestartUnit[];
    readonly grid: Record<string, unknown>;
    readonly fight: Record<string, unknown>;
    readonly holder?: Record<string, unknown>;
    readonly damageStats?: IDamageStatisticHolderSnapshot;
}

/**
 * The holder fields that are history rather than caches: each stack's distance to its closest enemy at the last check
 * (the turn engine's narrowing compares against it) and whether the Ember Covenant was seeded, and for which teams.
 */
const HOLDER_HISTORY_FIELDS = ["distancesToClosestEnemies", "emberCovenantSeeded", "emberCovenantTeams"] as const;

type TeamAuraCells = Map<TeamType, Map<number, AppliedAuraEffectProperties[]>>;

const reviveTeamAuraCells = (value: unknown): TeamAuraCells | undefined => {
    if (!(value instanceof Map)) return undefined;
    const teams: TeamAuraCells = new Map();
    for (const [team, cells] of value as Map<TeamType, unknown>) {
        if (!(cells instanceof Map)) return undefined;
        const revived = new Map<number, AppliedAuraEffectProperties[]>();
        for (const [cell, auras] of cells as Map<number, unknown>) {
            if (!Array.isArray(auras)) return undefined;
            revived.set(
                cell,
                auras.map(
                    (aura) =>
                        Object.assign(
                            Object.create(AppliedAuraEffectProperties.prototype),
                            aura,
                        ) as AppliedAuraEffectProperties,
                ),
            );
        }
        teams.set(team, revived);
    }
    return teams;
};

/** The live objects a battle is restored into, as a game built them. */
export interface IRestoredBattle {
    readonly gridSettings: GridSettings;
    readonly grid: Grid;
    readonly unitsHolder: UnitsHolder;
    readonly fightProperties: FightProperties;
    readonly damageStatisticHolder: DamageStatisticHolder;
    readonly abilityFactory: AbilityFactory;
    readonly effectFactory: EffectFactory;
}

/**
 * The battle half of a restart state, as restoreBattleBags reads it back: every stack in holder order with its creature
 * id (from `creatureIdOf`, 0 when unknown), the grid, fight and holder field bags and the damage statistics.
 */
export const captureBattleBags = (
    battle: Pick<IRestoredBattle, "grid" | "unitsHolder" | "fightProperties" | "damageStatisticHolder">,
    creatureIdOf: (unitId: string) => number | undefined,
): IRestartBattleBags => {
    const snapshot = snapshotBattle(battle.unitsHolder, battle.grid, battle.fightProperties);
    const units = snapshot.unitOrder.map((unitId): IRestartUnit => {
        const unit = snapshot.unitRefs.get(unitId);
        return {
            id: unitId,
            team: unit?.getTeam() ?? (0 as TeamType),
            creatureId: creatureIdOf(unitId) ?? 0,
            summoned: !!(unit as unknown as { summoned?: boolean } | undefined)?.summoned,
            bag: snapshot.units.get(unitId) ?? {},
        };
    });
    return {
        units,
        grid: snapshot.grid,
        fight: snapshot.fight,
        holder: snapshot.holder,
        damageStats: battle.damageStatisticHolder.snapshot(),
    };
};

const overlayFields = (target: Record<string, unknown>, bag: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(bag)) {
        target[key] = value;
    }
};

const rehydrateSpell = (entry: Record<string, unknown>): Spell =>
    Object.assign(Object.create(Spell.prototype) as Spell, entry);

const rehydrateAbility = (entry: Record<string, unknown>): Ability => {
    const rebuilt = { ...entry } as Record<string, unknown>;
    if (rebuilt.effect) {
        rebuilt.effect = Object.assign(Object.create(Effect.prototype) as Effect, rebuilt.effect);
    }
    if (rebuilt.auraEffect) {
        rebuilt.auraEffect = Object.assign(Object.create(AuraEffect.prototype) as AuraEffect, rebuilt.auraEffect);
    }
    if (rebuilt.spell) {
        rebuilt.spell = rehydrateSpell(rebuilt.spell as Record<string, unknown>);
    }
    return Object.assign(Object.create(Ability.prototype) as Ability, rebuilt);
};

/** Persisted-bag overlay: plain fields assigned as-is, rich lists rebuilt onto live prototypes. */
export const overlayPersistedUnitBag = (unit: Unit, bag: Record<string, unknown>): void => {
    const target = unit as unknown as Record<string, unknown>;
    for (const [key, raw] of Object.entries(bag)) {
        if (key === "buffs" || key === "debuffs") {
            target[key] = ((raw as Record<string, unknown>[]) ?? []).map((entry) =>
                Object.assign(Object.create(AppliedSpell.prototype) as AppliedSpell, entry),
            );
        } else if (key === "effects") {
            target[key] = ((raw as Record<string, unknown>[]) ?? []).map((entry) =>
                Object.assign(Object.create(Effect.prototype) as Effect, entry),
            );
        } else if (key === "auraEffects") {
            target[key] = ((raw as Record<string, unknown>[]) ?? []).map((entry) =>
                Object.assign(Object.create(AuraEffect.prototype) as AuraEffect, entry),
            );
        } else if (key === "spells") {
            target[key] = ((raw as Record<string, unknown>[]) ?? []).map((entry) => rehydrateSpell(entry));
        } else if (key === "abilities") {
            target[key] = ((raw as Record<string, unknown>[]) ?? []).map((entry) => rehydrateAbility(entry));
        } else {
            target[key] = raw;
        }
    }
};

/**
 * The fight bag holds three cell-resident class stores (smoke, vines, fire walls) whose inner Maps hold class elements
 * with their own methods (minusLap et al): re-attach prototypes at both levels.
 */
const reviveCellStore = (bag: unknown, containerProto: object, innerField: string, elementProto: object): unknown => {
    const container = Object.assign(Object.create(containerProto), bag) as Record<string, unknown>;
    const inner = container[innerField];
    if (inner instanceof Map) {
        const revived = new Map<unknown, unknown>();
        for (const [key, element] of inner as Map<unknown, unknown>) {
            revived.set(
                key,
                element !== null && typeof element === "object"
                    ? Object.assign(Object.create(elementProto), element)
                    : element,
            );
        }
        container[innerField] = revived;
    }
    return container;
};

/**
 * Replace the battle's stacks, grid and fight fields, holder history and damage statistics with the persisted ones. The
 * fresh roster is discarded entirely (splits and summons may make the persisted one a different set of stacks), and every
 * persisted stack is rebuilt in holder-iteration order, which the turn engine depends on.
 *
 * The holder's aura cells and refresh key come back as the game left them. A fight refreshes auras before it rolls the
 * lap's luck, so the state a turn is decided in can hold auras from before the roll; recomputing them here would decide
 * that turn on different aura powers. Returns false when the state has no aura cache (an older save): the caller then
 * recomputes the auras, as it does placement zones.
 */
export const restoreBattleBags = (battle: IRestoredBattle, bags: IRestartBattleBags): boolean => {
    // The fight fields first: rebuilding a stack reads the fight it joins (through the process-wide FightStateManager
    // binding), so it must see this state's fight rather than whatever the battle last held.
    const fightBag = { ...bags.fight };
    if (fightBag.smokeClouds) {
        fightBag.smokeClouds = reviveCellStore(
            fightBag.smokeClouds,
            SmokeClouds.prototype,
            "clouds",
            SmokeCloud.prototype,
        );
    }
    if (fightBag.vines) {
        fightBag.vines = reviveCellStore(fightBag.vines, Vines.prototype, "vines", Vine.prototype);
    }
    if (fightBag.fireWalls) {
        fightBag.fireWalls = reviveCellStore(fightBag.fireWalls, FireWalls.prototype, "walls", FireWall.prototype);
    }
    overlayFields(battle.fightProperties as unknown as Record<string, unknown>, fightBag);
    // Then the holder's history, also before the rebuild: adding a stack re-applies the Ember Covenant to a team the
    // holder still lists, so a battle reused from an earlier turn would revive a covenant broken since. A state without
    // the holder bag leaves the covenant to the stacks' own buffs, as a fresh holder does.
    const holder = battle.unitsHolder as unknown as Record<string, unknown>;
    (holder.emberCovenantTeams as Set<unknown>).clear();
    for (const field of HOLDER_HISTORY_FIELDS) {
        const value = bags.holder?.[field];
        if (value instanceof Map) {
            holder[field] = new Map(value);
        } else if (value instanceof Set) {
            const teams = holder[field] as Set<unknown>;
            for (const team of value) teams.add(team);
        } else if (typeof value === "boolean") {
            holder[field] = value;
        }
    }
    const liveUnits = battle.unitsHolder.getAllUnits() as Map<string, Unit>;
    for (const [unitId, unit] of Array.from(liveUnits.entries())) {
        battle.grid.cleanupAll(unitId, unit.getAttackRange(), unit.isSmallSize());
    }
    liveUnits.clear();

    for (const persisted of bags.units) {
        const properties = buildUnitProperties(persisted.creatureId, persisted.team, 1);
        if (!properties) {
            throw new Error(`cannot rebuild creature ${persisted.creatureId}`);
        }
        const unit = Unit.createUnit(
            properties,
            battle.gridSettings,
            persisted.team,
            PBTypes.UnitVals.CREATURE,
            battle.abilityFactory,
            battle.effectFactory,
            persisted.summoned,
        );
        overlayPersistedUnitBag(unit, persisted.bag);
        const restoredId = unit.getId();
        if (restoredId !== persisted.id) {
            throw new Error(`unit id did not restore (${restoredId} != ${persisted.id})`);
        }
        battle.unitsHolder.addUnit(unit);
    }

    overlayFields(battle.grid as unknown as Record<string, unknown>, {
        artifactBarrels: new Map(),
        artifactBarrelLayoutActive: false,
        ...bags.grid,
    });
    if (bags.damageStats) {
        // Older persisted states (pre-field) simply skip this: their damage history is gone either way.
        battle.damageStatisticHolder.restore(bags.damageStats);
    }
    const auraCells = reviveTeamAuraCells(bags.holder?.teamsAuraEffects);
    const fingerprint = bags.holder?.auraRefreshFingerprint;
    holder.auraRefreshFingerprint = auraCells && Array.isArray(fingerprint) ? [...fingerprint] : undefined;
    holder.auraRefreshKnownEmpty = !!auraCells && bags.holder?.auraRefreshKnownEmpty === true;
    if (auraCells) holder.teamsAuraEffects = auraCells;
    return !!auraCells;
};
