import { expect, test } from "bun:test";

import { planA19PremiumSplits } from "../../src/ai/premium_split_placement";
import { PBTypes } from "../../src/generated/protobuf/v1/types";
import { createTestUnit } from "../helpers/combat";

const team = PBTypes.TeamVals.LEFT;
const runes = ["System:Craft", "System:Armor Rune", "System:Weapon Rune"];

test("spends only Blacksmiths above Craft's threshold on additional rune casters", () => {
    const blacksmith = createTestUnit({ name: "Blacksmith", exp: 10, amountAlive: 9, spells: runes });
    const dryad = createTestUnit({ name: "Dryad", exp: 10, amountAlive: 10, abilities: ["Guiding Winds Aura"] });
    const plan = planA19PremiumSplits([blacksmith, dryad], 9, team, []);
    expect(plan).toEqual([
        { sourceUnitId: blacksmith.getId(), amount: 1, role: "rune" },
        { sourceUnitId: blacksmith.getId(), amount: 1, role: "rune" },
        { sourceUnitId: dryad.getId(), amount: 1, role: "aura" },
    ]);
    expect(planA19PremiumSplits([blacksmith, dryad], 6, team, [])).toEqual([]);
});

test("respects an existing Blacksmith split, absent runes and the Water Shield screen", () => {
    const blacksmith = createTestUnit({ name: "Blacksmith", amountAlive: 100, spells: runes });
    const existing = createTestUnit({ name: "Blacksmith", amountAlive: 1, spells: runes });
    const noRunes = createTestUnit({ name: "Blacksmith", amountAlive: 100, spells: ["System:Craft"] });
    const dryad = createTestUnit({ name: "Dryad", amountAlive: 90, abilities: ["Guiding Winds Aura"] });
    const mermaid = createTestUnit({ name: "Mermaid", amountAlive: 100, abilities: ["Water Shield"] });
    for (const army of [
        [blacksmith, existing, dryad],
        [noRunes, dryad],
    ]) {
        expect(planA19PremiumSplits(army, 9, team, []).some(({ role }) => role === "rune")).toBe(false);
    }
    expect(planA19PremiumSplits([blacksmith, dryad, mermaid], 8, team, [])).toEqual([
        { sourceUnitId: mermaid.getId(), amount: 1, role: "shield" },
        { sourceUnitId: mermaid.getId(), amount: 1, role: "bait" },
    ]);
});
