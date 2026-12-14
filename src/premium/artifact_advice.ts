import * as Artifact from "../artifacts/artifact_properties";
import { getGravechainTargets } from "../abilities/gravechain_ability";
import type { IDecisionContext } from "../ai/ai_strategy";
import type { IEnumeratedCandidate } from "../ai/candidates";
import { GIANTS_MAUL_BENEFICIARY_ABILITIES } from "../ai/setup/artifact_fit";
import { creatureInfo } from "../ai/setup/creature_score";
import {
    ARTIFACT_POWER,
    Tier1Artifact,
    Tier2Artifact,
    TIER1_ARTIFACT_LIST,
    TIER2_ARTIFACT_LIST,
} from "../artifacts/artifact_properties";
import { getSpellConfig } from "../configuration/config_provider";
import type { Unit } from "../units/unit";

export const premiumArtifactDetails = (tier: 1 | 2, id: number) => {
    const properties = tier === 1 ? Artifact.getTier1ArtifactProperties(id) : Artifact.getTier2ArtifactProperties(id);
    return {
        tier,
        id,
        name: properties.name,
        effect: Artifact.formatArtifactDescription(properties),
        cursed: properties.description.startsWith("Cursed:"),
        currentlySelectable: (tier === 1 ? TIER1_ARTIFACT_LIST : TIER2_ARTIFACT_LIST).some((item) => item.id === id),
    };
};

export type PremiumArtifactDetails = ReturnType<typeof premiumArtifactDetails>;

// The engine's own rules: the quiver marks native shooters only and changes nothing for a Sniper; the maul
// multiplies physical area damage and nothing else.
const farsightQuiverBeneficiary = (unit: { ranged: boolean; abilities: string }): boolean =>
    unit.ranged && !unit.abilities.includes("Sniper");
const giantsMaulBeneficiary = (unit: { abilities: string }): boolean =>
    GIANTS_MAUL_BENEFICIARY_ABILITIES.some((name) => unit.abilities.includes(name));

export const premiumArtifactAssessment = (
    tier: 1 | 2,
    id: number,
    ownIds: readonly number[],
    enemyIds: readonly number[],
    ownArtifactT1?: number,
) => {
    const own = [...new Set(ownIds)].flatMap((creature) => creatureInfo(creature) ?? []);
    const eligible =
        tier === 1 && id === Tier1Artifact.TOME_OF_AMPLIFICATION
            ? (unit: (typeof own)[number]) => unit.castsAmplifiableBuff
            : (tier === 1 && id === Tier1Artifact.MAGES_RING) || (tier === 2 && id === Tier2Artifact.ARCHMAGES_RING)
              ? (unit: (typeof own)[number]) => Boolean(unit.dealsMagicDamage)
              : tier === 2 && id === Tier2Artifact.QUIVER_OF_ECHOES
                ? (unit: (typeof own)[number]) => unit.ranged
                : (tier === 1 && id === Tier1Artifact.RIME_CHARM) || (tier === 2 && id === Tier2Artifact.GRAVECHAIN)
                  ? (unit: (typeof own)[number]) => unit.melee || unit.ranged
                  : tier === 2 && id === Tier2Artifact.AEGIS_OF_THE_ARCANE
                    ? (unit: (typeof own)[number]) => !unit.magicImmune
                    : tier === 2 && id === Tier2Artifact.FARSIGHT_QUIVER
                      ? farsightQuiverBeneficiary
                      : tier === 2 && id === Tier2Artifact.GIANTS_MAUL
                        ? giantsMaulBeneficiary
                        : tier === 2 && id === Tier2Artifact.LAST_FUSE
                          ? () => true
                          : undefined;
    const reasons = premiumArtifactFitReasons(tier, id, ownIds, enemyIds);
    if (tier === 2 && id === Tier2Artifact.GRAVECHAIN && ownArtifactT1 === Tier1Artifact.RIME_CHARM) {
        const movement =
            100 *
            (1 - getSpellConfig("Death", "Quagmire").power / 100) *
            (1 - getSpellConfig("Death", "Gravebound").power / 100);
        reasons.push(
            `Your Tier-1 Rime Charm applies Quagmire; Gravechain applies the separate Gravebound debuff. If both land, their movement multipliers combine to ${movement}% of base movement. Only Gravechain charges your army the movement-step penalty; Rime Charm does not.`,
        );
    }
    return {
        ...premiumArtifactDetails(tier, id),
        fit: {
            basis: own.length
                ? "Native kits of the supplied roster, before live resource exhaustion, temporary effects or future picks; not measured performance."
                : "No roster supplied; beneficiaries are unknown, not absent.",
            roster: own.map((unit) => unit.name),
            beneficiaries: eligible && own.length ? own.filter(eligible).map((unit) => unit.name) : undefined,
            nonBeneficiaries:
                eligible && own.length ? own.filter((unit) => !eligible(unit)).map((unit) => unit.name) : undefined,
            reasons,
        },
    };
};

export const premiumArtifactFitReasons = (
    tier: 1 | 2,
    id: number,
    ownIds: readonly number[],
    enemyIds: readonly number[],
): string[] => {
    const roster = (ids: readonly number[]) => [...new Set(ids)].flatMap((creature) => creatureInfo(creature) ?? []);
    const own = roster(ownIds);
    const enemy = roster(enemyIds);
    const beneficiaries = (units: typeof own, purpose: string) =>
        units.length
            ? `${purpose}: ${units.map((unit) => unit.name).join(", ")}.`
            : own.length
              ? `Your revealed roster currently has no ${purpose.toLowerCase()}; future picks may change its fit.`
              : `No roster was supplied; verify ${purpose.toLowerCase()} before recommending this artifact.`;
    const magic = own.filter((unit) => unit.dealsMagicDamage);
    if (tier === 1) {
        switch (id) {
            case Tier1Artifact.MAGES_RING:
                return [
                    beneficiaries(magic, "Magic-damage beneficiaries"),
                    "Magic melee alone does not count as magic damage; the benefit depends on actual damage spells and magical abilities.",
                ];
            case Tier1Artifact.TOME_OF_AMPLIFICATION:
                return [
                    beneficiaries(
                        own.filter((unit) => unit.castsAmplifiableBuff),
                        "Casters of amplifiable allied buffs",
                    ),
                    "Healing, resurrection, artifacts, auras and passive bonuses are excluded; having a spellbook alone is not enough.",
                ];
            case Tier1Artifact.RIME_CHARM:
                return [
                    `Each landed hit rolls independently at ${ARTIFACT_POWER.RIME_PROC_PERCENT}% plus the attacker's current luck, including counters and extra attacks. Existing Quagmire is not refreshed.`,
                    "This is currently a Tier-1 choice. Fully magic-immune targets cannot receive its spell debuff.",
                ];
            default:
                return [];
        }
    }
    switch (id) {
        case Tier2Artifact.ARCHMAGES_RING:
            return [
                beneficiaries(magic, "Magic-damage beneficiaries"),
                "Mage's Ring and Archmage's Ring add their magic-damage bonuses; they do not multiply each other.",
            ];
        case Tier2Artifact.AEGIS_OF_THE_ARCANE:
            return [
                enemy.some((unit) => unit.dealsMagicDamage)
                    ? `Revealed magic-damage threats: ${enemy
                          .filter((unit) => unit.dealsMagicDamage)
                          .map((unit) => unit.name)
                          .join(", ")}.`
                    : "No magic-damage threat is revealed yet; do not assume hidden enemy picks are casters.",
                "The separate magic-defense roll combines with existing resistance; already magic-immune allies gain no additional protection.",
            ];
        case Tier2Artifact.QUIVER_OF_ECHOES:
            return [
                beneficiaries(
                    own.filter((unit) => unit.ranged),
                    "Ranged beneficiaries",
                ),
                `Rolls ${ARTIFACT_POWER.QUIVER_OF_ECHOES_CHANCE}% plus current luck for one extra volley, not a second full Double Shot sequence. It consumes ammunition, so remaining shots and Dense Flesh matter.`,
            ];
        case Tier2Artifact.FARSIGHT_QUIVER:
            return [
                beneficiaries(own.filter(farsightQuiverBeneficiary), "Shooters that lose their range falloff"),
                "It does nothing for melee units, casters or a shooter that already has Sniper. One strong level-4 shooter is enough to make it worthwhile; without any shooter it has no effect.",
            ];
        case Tier2Artifact.GIANTS_MAUL:
            return [
                beneficiaries(own.filter(giantsMaulBeneficiary), "Physical area attackers"),
                `Only ${GIANTS_MAUL_BENEFICIARY_ABILITIES.join(", ")} deal the physical area damage it multiplies. Magical area damage such as Fire Breath is not affected.`,
            ];
        case Tier2Artifact.GRAVECHAIN:
            return [
                `Connects through touching enemy footprints, including diagonals, up to ${ARTIFACT_POWER.GRAVECHAIN_CONNECTIONS} links. Each enemy rolls ${ARTIFACT_POWER.GRAVECHAIN_CHANCE}% plus the attacker's current luck independently; failed, immune or already-bound links do not stop propagation.`,
                `Downside: every allied unit loses ${ARTIFACT_POWER.GRAVECHAIN_STEPS_PENALTY} movement step. Favor movement denial against connected enemies; enemy placement is still unknown during the draft.`,
            ];
        case Tier2Artifact.LAST_FUSE:
            return [
                `Enemy stacks destroyed by your Last Fuse holders detonate after removal; a successful resurrection prevents that explosion. The blast hits nearby allies of the defeated enemy and never your own units. Melee, ranged and spell kills can trigger it.`,
                `Explosion damage uses ${ARTIFACT_POWER.LAST_FUSE_PERCENT}% of the actual fatal hit, with a floor of ${ARTIFACT_POWER.LAST_FUSE_MIN_DAMAGE_PER_POWER} per attacker stack-power level, captured at the killing hit; the defeated target's power and original maximum health do not set this floor. Water Shield can absorb an explosion, and another enemy destroyed by the blast can continue the chain for the original owner using that captured attacker power.`,
            ];
        default:
            return [];
    }
};

export const premiumArtifactTurnReasons = (
    unit: Unit,
    candidate: IEnumeratedCandidate,
    context: IDecisionContext,
): string[] => {
    const attack = candidate.actions.find((action) => action.type === "melee_attack" || action.type === "range_attack");
    if (!attack || !("targetId" in attack)) return [];
    const target = context.unitsHolder.getAllUnits().get(attack.targetId);
    if (!target || target.getTeam() === unit.getTeam()) return [];
    const reasons: string[] = [];
    if (unit.hasBuffActive("Last Fuse")) {
        const cells = new Set(context.unitsHolder.cellsAroundUnit(target, false).map(({ x, y }) => `${x}:${y}`));
        const exposed = context.unitsHolder
            .getAllEnemyUnits(unit.getTeam())
            .filter(
                (enemy) =>
                    enemy.getId() !== target.getId() &&
                    !enemy.isDead() &&
                    enemy.getCells().some(({ x, y }) => cells.has(`${x}:${y}`)),
            );
        reasons.push(
            `Last Fuse: if this unit destroys ${target.getName()} without resurrecting, the defeated enemy explodes against its adjacent allies.${exposed.length ? ` Currently exposed enemies: ${exposed.map((enemy) => enemy.getName()).join(", ")}.` : " No other enemy currently touches this target."} Your allies are not damaged. Enemy deaths from the blast can start further explosions.`,
        );
    }
    const splash = [
        "Area Throw",
        "Large Caliber",
        "Through Shot",
        "Chakram",
        "Lightning Spin",
        "Fire Breath",
        "Skewer Strike",
    ].some((ability) => unit.hasAbilityActive(ability));
    if (
        unit.hasBuffActive("Gravechain") &&
        unit.getGravechainChance() > 0 &&
        !splash &&
        !target.willWaterShieldAbsorb(unit)
    ) {
        const eligible = getGravechainTargets(target, context.grid, context.unitsHolder).filter(
            (enemy) => !enemy.isDead() && enemy.getMagicResist() < 100 && !enemy.hasDebuffActive("Gravebound"),
        );
        if (eligible.length)
            reasons.push(
                `Gravechain: current connections include ${eligible.map((enemy) => enemy.getName()).join(", ")} as eligible recipients. On a landed, unabsorbed attack each surviving recipient rolls ${unit.getGravechainChance()}% independently; failed links still relay the chain. This is movement control, not additional damage or guaranteed applications.`,
            );
    }
    return reasons;
};
