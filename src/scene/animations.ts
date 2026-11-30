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

import type { IBoardObj, Unit } from "../units/unit";
import type { XY } from "../utils/math";

export interface IAnimationData {
    toPosition: XY;
    affectedUnit: IBoardObj;
    fromPosition?: XY;
    bodyUnit?: Unit;
}

/** Source of a secondary (non-primary-hit) damage instance applied during an attack exchange. */
export type SecondaryDamageSource =
    | "fire_shield"
    // Fireforged Sword: the enchanted blade's fire, reported apart from the steel that carried it.
    | "fireforged_sword"
    | "chain_lightning"
    | "petrifying_gaze"
    | "magic_mirror"
    // Flesh Shield aura: the aura owner soaks most of the damage dealt to a protected ally.
    | "flesh_shield"
    // Melee AOE: extra units struck by a sweeping/breath attack (Black Dragon Fire Breath,
    // Pikeman Lightning Spin, Hydra Skewer Strike) beyond the primary target.
    | "fire_breath"
    | "lightning_spin"
    | "skewer_strike"
    // Devour Essence (Hydra): the killer REJUVENATES after devouring a slain enemy. A HEAL, not a hit —
    // `amount` is the hp restored to `unitId` (the devourer) and `unitsDied` is always 0; the client
    // renders it as a green "+N" pop and a "rejuvinated" scene-log line.
    | "devour_essence"
    // Water Shield: the one-per-battle absorb — the shield ate the WHOLE hit (owner took nothing) and
    // broke. Log/ABSORBED-pop material only; renderers must never draw it as damage taken.
    | "water_shield"
    // Ember Covenant blocked this hit. Presentation only: the owner lost no HP.
    | "ember_covenant";

/**
 * A damage instance dealt by an ability that triggers DURING an attack but isn't the primary hit:
 * Fire Shield reflect, Chain Lightning bounces, Petrifying Gaze kills, Magic Mirror reflection. The
 * authoritative engine fills these on the attack's IVisibleDamage so the client can show a floating
 * number on the affected unit (at its impact-time position) and write a scene-log line — the engine's
 * own sceneLog only reaches the local sandbox, not ranked (which rebuilds purely from events).
 */
export interface ISecondaryDamage {
    source: SecondaryDamageSource;
    unitId: string;
    position: XY;
    amount: number;
    unitsDied: number;
    /**
     * Swing a Water Shield ate, when this entry's `amount` is the 0 the shield left. The Fireforged Sword
     * prices its burn from this and not from `amount`. Not a damage number to draw.
     */
    ignition?: number;
    /** This secondary hit absorbed a Magic Mirror rebound, so it is not offensive output by the caster. */
    rebounded?: boolean;
}

/** One disc's own flight and impact verdicts, independent of other throws in the same exchange. */
export interface IChakramFlight {
    attackerId: string;
    primaryTargetId: string;
    response: boolean;
    hitIndex: number;
    missed: boolean;
    arcs: NonNullable<IVisibleDamage["chakramArcs"]>;
    splash: NonNullable<IVisibleDamage["splash"]>;
}

/** A Gravechain's actual footprint graph and successful bindings, owned by one attack impact. */
export interface IGravechainWave {
    sourceUnitId: string;
    rootUnitId: string;
    response: boolean;
    hitIndex: number;
    links: {
        unitId: string;
        fromUnitId?: string;
        position: XY;
        depth: number;
        applied: boolean;
    }[];
}

export interface IVisibleDamage {
    amount: number;
    render: boolean;
    unitPosition: XY;
    unitIsSmall: boolean;
    unitId?: string;
    // The attack (or range response) fully MISSED the target — Dodge, Small Specie (level-4-attacker
    // dodge), or Boar Saliva. No damage was dealt; the client shows a "MISS" pop over `unitPosition`
    // instead of a damage number. `render` stays false on a miss (there is no damage to draw).
    missed?: boolean;
    /** A confirmed missed ordinary counter, which cannot be recovered from an HP diff. */
    missedResponse?: { unitId: string; position: XY };
    /** Damage and casualties from a committed melee reply. Present even if the reply dealt no damage. */
    meleeResponse?: { amount: number; unitsDied: number };
    // Unit ids whose Lucky Strike proc'd during this exchange (attacker and/or responder).
    // Drives the ranked scene-log line and the gold proc VFX: the engine's own sceneLog text
    // never reaches ranked, which rebuilds its log from these event payloads.
    luckyStrikeBy?: string[];
    /** Actual outgoing volleys, including artifact echoes and misses; authoritative for replay. */
    rangedVolleyCount?: number;
    /** Chance that succeeded for the artifact volley, recorded for ranked logs and replays. */
    extraRangedAttackChance?: number;
    hits?: { amount: number; unitsDied: number; missed?: boolean }[];
    /**
     * Zena's Chakram: one entry per bounce, in flight order (see resolveChakramTrajectory).
     * `cells` contains the departure footprint cell, the empty bridge and the arrival footprint cell.
     * Older recordings omit the departure cell. `hitUnitIds` names the victim reached by the bounce;
     * an empty list represents a shield catch. The client lands each victim's damage as the disc arrives.
     * `targetUnitId` and `mountainCells` retain the legacy wire shape. Cells, not world positions:
     * the engine has no view geometry. A counterthrow appends its own bounces after the initiating throw.
     */
    chakramArcs?: { targetUnitId: string; cells: XY[]; hitUnitIds?: string[]; mountainCells?: XY[] }[];
    /**
     * Every actually thrown Chakram, including dodged and zero-bounce throws. A crafted second throw
     * resolves its own current-board chain and misses, so repeated victims have separate impact entries.
     * Recorded ownership survives Break applied later in the exchange. The flat fields remain for old clients.
     */
    chakramFlights?: IChakramFlight[];
    // Per-affected-unit damage for AOE attacks (Large Caliber / Area Throw / Chakram). Each entry carries the
    // hit unit's id, its world position at the moment of impact, the damage dealt and how many of its
    // stack died — so the renderer can place a floating number on EVERY splashed unit, not just the
    // primary target. A Chakram response includes the initiating shot's entries in the same list.
    // `missed` entries carry no damage — the volley rolled a dodge against that unit. They are still
    // reported so the renderer can pop MISS over it and ranked can log it (ranked rebuilds its scene log
    // from events, never from the engine's own text).
    splash?: { unitId: string; position: XY; amount: number; unitsDied: number; missed?: boolean }[];
    // Secondary damage applied during this exchange (Fire Shield reflect, Chain Lightning bounces,
    // Petrifying Gaze kills, Magic Mirror reflection) — each rendered as its own floating number and
    // scene-log line. Empty/undefined when no such ability triggered.
    secondary?: ISecondaryDamage[];
    // One entry per Deep Wounds application/increment DURING this attack — so the orange claw slash plays
    // once for every application, not just the first. A double-attacker (e.g. Wolf's Double Punch) that
    // wounds on both hits produces TWO entries, hence two claws. `power` is the effect's total power at
    // that application (scales the claw). Empty/undefined when no Deep Wounds landed.
    deepWounds?: { unitId: string; power: number }[];
    /** Includes failed/immune relays so the chain follows the real graph, rather than skipping units. */
    gravechains?: IGravechainWave[];
    /** Actual Absolving Arrow cleanses, owned by the shot that passed through the ally. */
    absolutions?: {
        sourceUnitId: string;
        unitId: string;
        position: XY;
        liftedNames: string[];
        response: boolean;
        hitIndex: number;
    }[];
    /** Successful Borrowed Grace copies; exact copied buff, including counter-shots. */
    buffsStolen?: { thiefId: string; targetId: string; buffName: string; hitIndex?: number }[];
}
