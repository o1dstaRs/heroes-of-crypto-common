import { PlacementAugment } from "../augments/augment_properties";
import { MAX_UNITS_PER_TEAM } from "../constants";
import type { Unit } from "../units/unit";
import type { XY } from "../utils/math";
import { a19CloseScreenEnabled, a19ShieldScreenEnabled, a19SplitScreenEnabled } from "./split_screen";
import { planA19SupportSplits } from "./support_setup";
import {
    applyTacticalSplitPlacement,
    tacticalSplitUnitFromUnit,
    type ITacticalSplitOptions,
    type ITacticalSplitPlacementContext,
    type ITacticalSplitPlacementUnit,
    type ITacticalSplitStack,
    type TacticalSplitRole,
} from "./tactical_split_placement";

export type PremiumSplitRole = TacticalSplitRole | "rune";
export type IPremiumSplitStack = Omit<ITacticalSplitStack, "role"> & { readonly role: PremiumSplitRole };

/** One plan for Premium's draft projection and its authoritative Arrange army action. */
export function planA19PremiumSplits(
    units: readonly Unit[],
    maximumStacks: number,
    team: number,
    opponentCreatureIds: readonly number[],
): { sourceUnitId: string; amount: number; role: PremiumSplitRole }[] {
    const options: ITacticalSplitOptions = a19SplitScreenEnabled(team)
        ? {
              screen: true,
              shieldScreen: a19ShieldScreenEnabled(team),
              closeScreen: a19CloseScreenEnabled(team),
              opponentCreatureIds,
          }
        : {};
    const living = units.filter((unit) => !unit.isDead());
    const splitUnits = living.map(tacticalSplitUnitFromUnit);
    const blacksmiths = living.filter((unit) => unit.getName() === "Blacksmith");
    const blacksmith = blacksmiths[0];
    const cap = Math.floor(maximumStacks);
    const slots = Math.min(cap - living.length, cap - (MAX_UNITS_PER_TEAM - PlacementAugment.LEVEL_3));
    if (
        blacksmiths.length !== 1 ||
        living.length < 2 ||
        !Number.isSafeInteger(cap) ||
        slots <= 0 ||
        blacksmith.isSummoned() ||
        !blacksmith.isSmallSize() ||
        !Number.isSafeInteger(blacksmith.getAmountAlive()) ||
        blacksmith.getAmountAlive() < 2 ||
        !blacksmith
            .getSpells()
            .some(
                (spell) =>
                    spell.isRemaining() &&
                    spell.getMinimalCasterStackPower() <= 1 &&
                    (spell.getName() === "Armor Rune" || spell.getName() === "Weapon Rune"),
            )
    ) {
        return planA19SupportSplits(splitUnits, maximumStacks, options);
    }

    const sourceUnitId = blacksmith.getId();
    const otherPlans = planA19SupportSplits(splitUnits, maximumStacks, {
        ...options,
        unsplittableUnitIds: new Set([sourceUnitId]),
    });
    // Keep deliberate spell support and Water Shield screens before filling space with rune casters.
    const shieldId = otherPlans.find((plan) => plan.role === "shield")?.sourceUnitId;
    const reserved = otherPlans.filter((plan) => plan.role === "support" || plan.sourceUnitId === shieldId);
    const remaining = slots - reserved.length;
    // Craft requires power 4, which starts above 60% of the largest stack's XP.
    // Preserve the main stack's eligibility against its own roster without inferring enemy counts.
    const experience = blacksmith.getExp();
    const strongestAlly = living
        .filter((unit) => unit !== blacksmith)
        .reduce((highest, unit) => Math.max(highest, unit.getAmountAlive() * unit.getExp()), 0);
    const craftThreshold = strongestAlly * 0.6;
    const amount = blacksmith.getAmountAlive();
    const keep =
        experience > 0 && amount * experience > craftThreshold ? Math.floor(craftThreshold / experience) + 1 : 1;
    const count = Math.min(remaining, amount - keep);
    if (count <= 0) return otherPlans;
    return [
        ...reserved,
        ...Array.from({ length: count }, () => ({ sourceUnitId, amount: 1, role: "rune" as const })),
        ...otherPlans.filter((plan) => !reserved.includes(plan)).slice(0, remaining - count),
    ];
}

/** Place rune casters with the existing rear-cover rule and keep ordinary tactical split ordering. */
export function applyPremiumSplitPlacement(
    incumbent: ReadonlyMap<string, XY>,
    units: readonly ITacticalSplitPlacementUnit[],
    context: Omit<ITacticalSplitPlacementContext, "splitStacks"> & {
        readonly splitStacks: readonly IPremiumSplitStack[];
    },
): Map<string, XY> {
    const ordinary: ITacticalSplitStack[] = [];
    const runes: ITacticalSplitStack[] = [];
    for (const { unitId, role } of context.splitStacks) {
        if (role === "rune") runes.push({ unitId, role: "cover" });
        else ordinary.push({ unitId, role });
    }
    return applyTacticalSplitPlacement(incumbent, units, { ...context, splitStacks: ordinary.concat(runes) });
}
