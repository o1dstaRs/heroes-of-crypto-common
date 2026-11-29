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

import { PBTypes } from "../generated/protobuf/v1/types";
import { PlacementAugment } from "../augments/augment_properties";
import { MAX_UNITS_PER_TEAM } from "../constants";
import { SpellPowerType, SpellTargetType } from "../spells/spell_properties";
import { getFootprintCellsForAnchor } from "../grid/grid_math";
import type { XY } from "../utils/math";
import { creatureInfo } from "./setup/creature_score";

export type TacticalSplitRole = "aura" | "support" | "shield" | "cover" | "bait";

/** Detached, fair-information description used by the pre-fight split planner. */
export interface ITacticalSplitUnit {
    readonly id: string;
    readonly identity: string;
    readonly amount: number;
    readonly level: number;
    readonly small: boolean;
    readonly summoned: boolean;
    readonly attackType: number;
    readonly steps: number;
    readonly hpPerCreature: number;
    readonly auraUtilityCount: number;
    readonly supportSpellCount: number;
    readonly waterShieldUtilityCount: number;
    readonly rangedCoverCount: number;
    /** Footprint cells (1 for 1x1, 2 for 1x2/2x1, 4 for 2x2); absent = from `small`. Read by screen splits only. */
    readonly footprintCells?: number;
    /** The stack flies; absent = it does not. Read by close screens only. */
    readonly flying?: boolean;
}

/**
 * a19-split-screen-v1 (profile v35, `split_screen.ts`; the owner: "premium for some reason always decides to split ranges
 * instead of melee ... wolf is much better to split to cover, as it is 1x2 unit"). With `screen`, 1x2/2x1 stacks are
 * split sources, no shooter "cover" split is reserved, and every slot left after the aura/support/shield splits becomes
 * a one-model screen split of the best cheap body (lowest level, rectangle first, melee before shooter, largest stack).
 */
export interface ITacticalSplitOptions {
    readonly screen?: boolean;
    /**
     * a19-shield-screen-v1 (profile v36, `split_screen.ts`; the owner, November 25, 2026: "it is always better to split
     * mermaid if we have it, because it takes two shots to kill her"). With `screen`, a splittable Water Shield stack is
     * the screen body: its shield absorbs the first attack, so each one-model split costs the enemy two attacks.
     */
    readonly shieldScreen?: boolean;
    /**
     * a19-close-screen-v1 (profile v39, `split_screen.ts`; the owner, November 26, 2026: "split fairy into 1 units splits
     * instead of wolfs in this specific situation to have a chance to close ranges quickly. Wolf split because of larger
     * size generally better in defense"). With `screen`, an army that holds no shooter facing a shooter among
     * `opponentCreatureIds` takes its fastest cheap body as the screen body: the lowest level, a flyer first, then the
     * most steps (the split-screen order breaks ties). One enemy next to a shooter stops it firing.
     */
    readonly closeScreen?: boolean;
    /** The opponent creature ids this seat may see (public identities only); read by close screens only. */
    readonly opponentCreatureIds?: readonly number[];
    /** Main stacks reserved by the support planner. The remaining funded slots stay available to other units. */
    readonly unsplittableUnitIds?: ReadonlySet<string>;
}

export interface ITacticalSplitPlan {
    readonly sourceUnitId: string;
    readonly amount: 1;
    readonly role: TacticalSplitRole;
}

export interface ITacticalSplitPlacementUnit {
    readonly id: string;
    readonly small: boolean;
    /**
     * The real body, when the caller knows it. `small` can only ever say 1x1 or 2x2, so a rectangle read as
     * a square here reserved cells the incumbent does not hold and left the ones it does hold free — the
     * split then stacked a new unit onto an occupied cell. Optional so a caller that genuinely has only the
     * boolean still describes both shipped squares exactly.
     */
    readonly footprintWidth?: number;
    readonly footprintHeight?: number;
}

export interface ITacticalSplitStack {
    readonly unitId: string;
    readonly role: TacticalSplitRole;
}

export interface ITacticalSplitPlacementContext {
    readonly team: number;
    readonly gridType: number;
    readonly legalCellHashes: ReadonlySet<number>;
    /** New split stacks in planner priority order. Only the first becomes the isolated decoy. */
    readonly splitStacks: readonly ITacticalSplitStack[];
    /** This team's POLICY reasons along the side-board advance axis (X). Absent = classic Y. */
    readonly sideOrientedPlacement?: boolean;
}

/** Structural on purpose: server and client may temporarily consume different common package instances. */
export interface ITacticalSplitUnitSource {
    getId(): string;
    getName(): string;
    getAmountAlive(): number;
    getLevel(): number;
    isSmallSize(): boolean;
    isSummoned(): boolean;
    getAttackType(): number;
    getSteps(): number;
    getMaxHp(): number;
    getFootprintWidth?(): number;
    getFootprintHeight?(): number;
    canFly?(): boolean;
    getAbilities(): readonly { getAuraEffectName(): string | undefined; getName(): string }[];
    getSpells(): readonly {
        isRemaining(): boolean;
        isBuff(): boolean;
        getMinimalCasterStackPower(): number;
        getPowerType(): SpellPowerType;
        getSpellTargetType(): SpellTargetType;
    }[];
}

const cellKey = (cell: XY): number => (cell.x << 4) | cell.y;
const BASE_PLACEMENT_STACK_CAP = MAX_UNITS_PER_TEAM - PlacementAugment.LEVEL_3;
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const compareStable = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
    left.level - right.level ||
    left.hpPerCreature - right.hpPerCreature ||
    right.steps - left.steps ||
    compareText(left.identity, right.identity) ||
    compareText(left.id, right.id);

const compareUtility = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
    right.auraUtilityCount - left.auraUtilityCount || compareStable(left, right);

const compareSupport = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
    right.supportSpellCount - left.supportSpellCount || compareStable(left, right);

const compareShield = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
    right.waterShieldUtilityCount - left.waterShieldUtilityCount || compareStable(left, right);

const compareCover = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
    right.rangedCoverCount - left.rangedCoverCount || compareStable(left, right);

/**
 * Plan one-model utility stacks without mutating the army. The duplicate-identity guard is deliberate:
 * after a plan has been applied, the source and its one-model child share identity+level, so a retry returns
 * no further split for that creature. This makes the policy state-idempotent without hidden markers.
 */
export function planTacticalStackSplits(
    units: readonly ITacticalSplitUnit[],
    maximumStacks: number,
    options: ITacticalSplitOptions = {},
): ITacticalSplitPlan[] {
    const screen = options.screen === true;
    const cellsOf = (unit: ITacticalSplitUnit): number => unit.footprintCells ?? (unit.small ? 1 : 4);
    const living = units.filter((unit) => unit.amount > 0);
    const normalizedMaximum = Math.floor(maximumStacks);
    // Do not fragment an under-filled draft merely because the base rules tolerate six stacks. Only consume
    // capacity above that base ceiling: the slots actually opened by Placement and/or Board Units (Nature).
    let slots = Math.min(
        Math.max(0, normalizedMaximum - living.length),
        Math.max(0, normalizedMaximum - BASE_PLACEMENT_STACK_CAP),
    );
    if (!slots) return [];

    const identityCounts = new Map<string, number>();
    for (const unit of living) {
        identityCounts.set(unit.identity, (identityCounts.get(unit.identity) ?? 0) + 1);
    }
    const splittable = (unit: ITacticalSplitUnit): boolean =>
        !unit.summoned &&
        !options.unsplittableUnitIds?.has(unit.id) &&
        Number.isSafeInteger(unit.amount) &&
        unit.amount > 1 &&
        identityCounts.get(unit.identity) === 1;
    const eligible = living.filter((unit) => unit.small && splittable(unit));
    // a19-split-screen-v1: rectangles (1x2/2x1) are screen bodies only; aura/support/shield sources stay 1x1.
    const screenEligible = screen
        ? living.filter((unit) => (unit.small || cellsOf(unit) === 2) && splittable(unit))
        : eligible;
    const splitSources = new Set<string>();
    const plans: ITacticalSplitPlan[] = [];
    const take = (unit: ITacticalSplitUnit, role: TacticalSplitRole): void => {
        if (!slots) return;
        plans.push({ sourceUnitId: unit.id, amount: 1, role });
        splitSources.add(unit.id);
        slots -= 1;
    };

    // a19-shield-screen-v1 (profile v36): a splittable Water Shield stack takes the spare slots before any other split,
    // aura splits included (the owner: "it is always better to split mermaid if we have it").
    if (screen && options.shieldScreen) {
        const shieldBody = eligible
            .filter((candidate) => candidate.waterShieldUtilityCount > 0 && candidate.auraUtilityCount === 0)
            .sort(compareShield)[0];
        if (shieldBody) {
            for (let child = 0; child < shieldBody.amount - 1 && slots > 0; child += 1) {
                take(shieldBody, child === 0 ? "shield" : "bait");
            }
        }
    }

    const auraSources = eligible.filter((candidate) => candidate.auraUtilityCount > 0).sort(compareUtility);
    const support = eligible
        .filter((candidate) => candidate.supportSpellCount > 0 && candidate.auraUtilityCount === 0)
        .sort(compareSupport)[0];
    const shield = eligible
        .filter((candidate) => candidate.waterShieldUtilityCount > 0 && candidate.auraUtilityCount === 0)
        .sort(compareShield)[0];
    const cover = screen
        ? undefined
        : eligible
              .filter((candidate) => candidate.rangedCoverCount > 0 && candidate.auraUtilityCount === 0)
              .sort(compareCover)[0];
    const reservedUtility: Array<{ unit: ITacticalSplitUnit; role: TacticalSplitRole }> = [];
    for (const [unit, role] of [
        [support, "support"],
        [shield, "shield"],
        [cover, "cover"],
    ] as const) {
        if (unit && !reservedUtility.some((candidate) => candidate.unit.id === unit.id)) {
            reservedUtility.push({ unit, role });
        }
    }
    const reservedUtilitySlots = Math.min(reservedUtility.length, Math.max(0, slots - Number(auraSources.length > 0)));
    for (const unit of auraSources) {
        const maximumChildren = unit.supportSpellCount > 0 ? 1 : unit.amount - 1;
        for (let child = 0; child < maximumChildren && slots > reservedUtilitySlots; child += 1) {
            take(unit, "aura");
        }
    }

    for (const { unit, role } of reservedUtility) {
        if (!splitSources.has(unit.id)) take(unit, role);
    }

    if (screen) {
        const ranged = (unit: ITacticalSplitUnit): boolean => unit.rangedCoverCount > 0;
        const screenOrder = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
            left.level - right.level ||
            cellsOf(right) - cellsOf(left) ||
            Number(ranged(left)) - Number(ranged(right)) ||
            right.amount - left.amount ||
            compareStable(left, right);
        // a19-close-screen-v1 (profile v39): an army with no shooter of its own that faces a public shooter must close the
        // range, so its screen body is its fastest cheap one (lowest level, a flyer first, then the most steps).
        const closing =
            options.closeScreen === true &&
            !living.some((unit) => unit.attackType === PBTypes.AttackVals.RANGE) &&
            (options.opponentCreatureIds ?? []).some((creatureId) => creatureInfo(creatureId)?.ranged === true);
        const closeOrder = (left: ITacticalSplitUnit, right: ITacticalSplitUnit): number =>
            left.level - right.level ||
            Number(right.flying === true) - Number(left.flying === true) ||
            right.steps - left.steps ||
            screenOrder(left, right);
        const body = screenEligible
            .filter((candidate) => !splitSources.has(candidate.id) && candidate.auraUtilityCount === 0)
            .sort(closing ? closeOrder : screenOrder)[0];
        if (body) {
            for (let child = 0; child < body.amount - 1 && slots > 0; child += 1) take(body, "bait");
        }
        return plans;
    }

    // If room remains, peel at most two cheap/mobile native melee bodies from the single best bait source.
    // This preserves the replay's Fairy full+1+1 pull formation without turning every ordinary melee stack
    // into a cloud of singles; a one-slot Berserker board still produces exactly one child.
    const bait = eligible
        .filter(
            (candidate) =>
                !splitSources.has(candidate.id) &&
                (candidate.attackType === PBTypes.AttackVals.MELEE ||
                    candidate.attackType === PBTypes.AttackVals.MELEE_MAGIC),
        )
        .sort(compareStable)[0];
    if (bait) {
        const maximumChildren = Math.min(2, bait.amount - 1);
        for (let child = 0; child < maximumChildren && slots > 0; child += 1) {
            take(bait, "bait");
        }
    }

    return plans;
}

/** Build the planner's detached input from own-army state only. */
export function tacticalSplitUnitFromUnit(unit: ITacticalSplitUnitSource): ITacticalSplitUnit {
    const supportTargets = new Set<number>([
        SpellTargetType.ANY_ALLY,
        SpellTargetType.ALL_ALLIES,
        SpellTargetType.ALL_FLYING,
        SpellTargetType.ALLIES_AREA,
    ]);
    const supportSpellCount = unit
        .getSpells()
        .filter(
            (spell) =>
                spell.isRemaining() &&
                spell.getMinimalCasterStackPower() <= 1 &&
                (spell.isBuff() ||
                    spell.getPowerType() === SpellPowerType.HEAL ||
                    spell.getPowerType() === SpellPowerType.RESURRECT ||
                    supportTargets.has(spell.getSpellTargetType())),
        ).length;
    const attackType = unit.getAttackType();
    const abilities = unit.getAbilities();
    return {
        id: unit.getId(),
        identity: `${unit.getName()}:${unit.getLevel()}`,
        amount: unit.getAmountAlive(),
        level: unit.getLevel(),
        small: unit.isSmallSize(),
        summoned: unit.isSummoned(),
        attackType,
        steps: unit.getSteps(),
        hpPerCreature: unit.getMaxHp(),
        auraUtilityCount: abilities.filter((ability) => ability.getAuraEffectName() !== undefined).length,
        supportSpellCount,
        waterShieldUtilityCount: abilities.filter((ability) => ability.getName() === "Water Shield").length,
        rangedCoverCount: Number(attackType === PBTypes.AttackVals.RANGE || attackType === PBTypes.AttackVals.MAGIC),
        ...(unit.getFootprintWidth && unit.getFootprintHeight
            ? { footprintCells: unit.getFootprintWidth() * unit.getFootprintHeight() }
            : {}),
        ...(unit.canFly?.() ? { flying: true } : {}),
    };
}

const footprintFor = (unit: ITacticalSplitPlacementUnit, base: XY): XY[] => {
    const width = unit.footprintWidth ?? (unit.small ? 1 : 2);
    const height = unit.footprintHeight ?? (unit.small ? 1 : 2);
    // The 1x1 and 2x2 cases keep their exact cells and ORDER: the shared expansion walks -x then -y from
    // the anchor, which is the order the two hand-written lists spelled out.
    return getFootprintCellsForAnchor(base, width, height);
};

const chebyshev = (left: XY, right: XY): number => Math.max(Math.abs(left.x - right.x), Math.abs(left.y - right.y));

/**
 * Overlay split-stack placement on a normal strategy layout. Every full stack keeps its exact incumbent cell;
 * the first non-cover split becomes the isolated forward decoy and cover splits use protected rear corners.
 */
export function applyTacticalSplitPlacement(
    incumbent: ReadonlyMap<string, XY>,
    units: readonly ITacticalSplitPlacementUnit[],
    context: ITacticalSplitPlacementContext,
): Map<string, XY> {
    const result = new Map([...incumbent].map(([id, cell]) => [id, { x: cell.x, y: cell.y }]));
    if (!context.legalCellHashes.size) return result;

    const candidatesFor = (excludedId: string): { candidates: XY[]; alliedBases: XY[] } => {
        const occupied = new Set<number>();
        const alliedBases: XY[] = [];
        for (const unit of units) {
            if (unit.id === excludedId) continue;
            const base = result.get(unit.id);
            if (!base) continue;
            alliedBases.push(base);
            for (const cell of footprintFor(unit, base)) occupied.add(cellKey(cell));
        }
        return {
            candidates: [...context.legalCellHashes]
                .map((hash) => ({ x: hash >> 4, y: hash & 0xf }))
                .filter((cell) => !occupied.has(cellKey(cell))),
            alliedBases,
        };
    };
    const centerX = 7.5;
    // Axis of advance (X when this seat is side-oriented); lateral = the other axis. All the
    // sorts below (frontness/backness, corridor/edge distance, side preference) run through
    // these so the decoy/cover geometry rotates with the board.
    const sideOriented = context.sideOrientedPlacement === true;
    const along = (cell: XY): number => (sideOriented ? cell.x : cell.y);
    const lateralOf = (cell: XY): number => (sideOriented ? cell.y : cell.x);
    const isolationFor = (cell: XY, alliedBases: readonly XY[]): number =>
        alliedBases.length ? Math.min(...alliedBases.map((base) => chebyshev(cell, base))) : 16;
    const decoy = context.splitStacks[0];
    const decoyUnit = decoy ? units.find((unit) => unit.id === decoy.unitId) : undefined;
    if (decoy && decoy.role !== "cover" && decoyUnit?.small) {
        const { candidates, alliedBases } = candidatesFor(decoy.unitId);
        const frontness = (cell: XY): number =>
            context.team === PBTypes.TeamVals.LEFT ? along(cell) : 15 - along(cell);
        const mountainUtility =
            context.gridType === PBTypes.GridVals.BLOCK_CENTER &&
            (decoy.role === "aura" || decoy.role === "support" || decoy.role === "shield");
        candidates.sort((left, right) => {
            const frontDelta = frontness(right) - frontness(left);
            if (frontDelta) return frontDelta;
            if (mountainUtility) {
                const corridorDelta = Math.abs(lateralOf(left) - centerX) - Math.abs(lateralOf(right) - centerX);
                if (corridorDelta) return corridorDelta;
            }
            const isolationDelta = isolationFor(right, alliedBases) - isolationFor(left, alliedBases);
            if (isolationDelta) return isolationDelta;
            const edgeDelta = Math.abs(lateralOf(right) - centerX) - Math.abs(lateralOf(left) - centerX);
            if (edgeDelta) return edgeDelta;
            return context.team === PBTypes.TeamVals.LEFT
                ? lateralOf(left) - lateralOf(right)
                : lateralOf(right) - lateralOf(left);
        });
        if (candidates[0]) result.set(decoy.unitId, candidates[0]);
    }

    let coverIndex = 0;
    for (const cover of context.splitStacks.filter((split) => split.role === "cover")) {
        const coverUnit = units.find((unit) => unit.id === cover.unitId);
        if (!coverUnit?.small) continue;
        const { candidates, alliedBases } = candidatesFor(cover.unitId);
        const backness = (cell: XY): number =>
            context.team === PBTypes.TeamVals.LEFT ? 15 - along(cell) : along(cell);
        const preferLeft = context.team === PBTypes.TeamVals.LEFT ? coverIndex % 2 === 0 : coverIndex % 2 !== 0;
        const sideDistance = (cell: XY): number => (preferLeft ? lateralOf(cell) : 15 - lateralOf(cell));
        candidates.sort((left, right) => {
            const backDelta = backness(right) - backness(left);
            if (backDelta) return backDelta;
            const edgeDelta = Math.abs(lateralOf(right) - centerX) - Math.abs(lateralOf(left) - centerX);
            if (edgeDelta) return edgeDelta;
            const sideDelta = sideDistance(left) - sideDistance(right);
            if (sideDelta) return sideDelta;
            const isolationDelta = isolationFor(right, alliedBases) - isolationFor(left, alliedBases);
            if (isolationDelta) return isolationDelta;
            return context.team === PBTypes.TeamVals.LEFT ? left.x - right.x : right.x - left.x;
        });
        if (candidates[0]) {
            result.set(cover.unitId, candidates[0]);
            coverIndex += 1;
        }
    }
    return result;
}
