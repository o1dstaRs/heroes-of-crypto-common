import { describe, expect, test } from "bun:test";

import {
    A19_COUNTER_MODEL_ID,
    a19CounterModelFor,
    a19CounterDraftCreature,
    a19CounterDraftEnabled,
    a19CounterDraftGateOpen,
    a19CounterDraftLogit,
    a19CounterRushKeepModel,
    a19CounterScorer,
    a19OpponentReadsRush,
} from "../../src/ai/setup/a19_counter_draft";
import { a19ClosingPickCreature } from "../../src/ai/setup/a19_closing_pick";
import { creatureInfo } from "../../src/ai/setup/creature_score";
import MODEL from "../../src/ai/setup/draft_models/a19_counter_draft_v1.json";
import MODEL_V2 from "../../src/ai/setup/draft_models/a19_counter_draft_v2.json";
import MODEL_V5 from "../../src/ai/setup/draft_models/a19_counter_draft_v5.json";

const id = (name: string): number => MODEL.creatureIds.find((c) => creatureInfo(c)?.name === name)!;
const level = (l: number): number[] => MODEL.creatureIds.filter((c) => creatureInfo(c)?.level === l);

describe("a19-counter-draft-v1", () => {
    test("profile v37 scores with counter model v2; A19_COUNTER_MODEL=v1 selects v1; anything else is refused", () => {
        expect(A19_COUNTER_MODEL_ID).toBe("a19-counter-model-v2");
        expect(a19CounterModelFor(undefined).id).toBe("a19-counter-model-v2");
        expect(a19CounterModelFor("").model).toBe(MODEL_V2);
        expect(a19CounterModelFor(" V1 ").id).toBe("a19-counter-draft-v1");
        expect(a19CounterModelFor("v1").model).toBe(MODEL);
        expect(() => a19CounterModelFor("v3")).toThrow("invalid_a19_counter_model:v3");
    });

    test("model v2 keeps v1's creatures, order and prior and is antisymmetric", () => {
        expect(MODEL_V2.creatureIds).toEqual(MODEL.creatureIds);
        expect(MODEL_V2.prior).toEqual(MODEL.prior);
        expect(MODEL_V2.strength.length).toBe(57);
        for (let i = 0; i < 57; i++)
            for (let j = 0; j < 57; j++) expect(MODEL_V2.counter[i][j]).toBeCloseTo(-MODEL_V2.counter[j][i], 9);
        expect(MODEL_V2.policyId).toBe("a19-counter-model-v2");
    });

    test("model v5 keeps v2's creatures, order and prior and is antisymmetric", () => {
        expect(a19CounterModelFor("v5").id).toBe("a19-counter-model-v5");
        expect(a19CounterModelFor(" V5 ").model).toBe(MODEL_V5);
        expect(MODEL_V5.policyId).toBe("a19-counter-model-v5");
        expect(MODEL_V5.creatureIds).toEqual(MODEL_V2.creatureIds);
        expect(MODEL_V5.prior).toEqual(MODEL_V2.prior);
        expect(MODEL_V5.priorSha256).toBe(MODEL_V2.priorSha256);
        expect(MODEL_V5.strength.length).toBe(57);
        for (let i = 0; i < 57; i++)
            for (let j = 0; j < 57; j++) expect(MODEL_V5.counter[i][j]).toBeCloseTo(-MODEL_V5.counter[j][i], 9);
    });

    test("a per-call counter model scores one decision; without one the process's model scores", () => {
        expect(a19CounterScorer()).toBe(a19CounterScorer(undefined));
        expect(a19CounterScorer().id).toBe(A19_COUNTER_MODEL_ID);
        expect(a19CounterScorer("v5")).toBe(a19CounterScorer("v5"));
        expect(() => a19CounterScorer("v3")).toThrow("invalid_a19_counter_model:v3");
        const own = [id("Peasant"), id("Squire"), id("Wolf"), id("Fairy")];
        const opp = [id("Crusader"), id("Hydra")];
        expect(a19CounterDraftLogit(own, opp, a19CounterScorer("v2"))).toBe(a19CounterDraftLogit(own, opp));
        expect(a19CounterDraftLogit(own, opp, a19CounterScorer("v5"))).not.toBe(a19CounterDraftLogit(own, opp));
        const seen = [id("Leprechaun"), id("Trent"), id("Monk")];
        const ownFive = [id("Peasant"), id("Berserker"), id("Satyr"), id("Battle Mage"), id("Crusader")];
        const draft = {
            available: level(4),
            ownCreatureIds: ownFive,
            knownOpponentCreatureIds: seen,
            bannedCreatureIds: [],
            remainingPickLevels: [4],
            level: 4,
            seed: "game:2",
        };
        expect(a19CounterDraftCreature(draft)).toBe(id("Hydra"));
        expect(a19CounterDraftCreature({ ...draft, counterModel: "v2" })).toBe(id("Hydra"));
        expect(a19CounterDraftCreature({ ...draft, counterModel: "v5" })).toBe(id("Thunderbird"));
        const closing = {
            level: 4,
            available: level(4),
            current: id("Hydra"),
            ownCreatureIds: [...own, id("Griffin")],
            knownOpponentCreatureIds: [id("Elf"), id("Arbalester")],
            bannedCreatureIds: [],
            seed: "game:1",
        };
        expect(a19ClosingPickCreature(closing)).toBeUndefined();
        expect(a19ClosingPickCreature({ ...closing, counterModel: "v2" })).toBeUndefined();
        expect(a19ClosingPickCreature({ ...closing, counterModel: "v5" })).toBe(id("Thunderbird"));
    });

    test("profile v59's rush keep: v2 when the visible opponent reads as a rush, else v5", () => {
        // Nothing seen never reads as a rush; one striker does, one non-striker does not.
        expect(a19OpponentReadsRush([])).toBe(false);
        expect(a19CounterRushKeepModel([])).toBe("v5");
        expect(a19OpponentReadsRush([id("Wolf")])).toBe(true);
        expect(a19CounterRushKeepModel([id("Wolf"), id("Wolf")])).toBe("v2");
        expect(a19OpponentReadsRush([id("Elf")])).toBe(false);
        expect(a19CounterRushKeepModel([id("Elf"), id("Arbalester")])).toBe("v5");
        // Whenever the counter draft's gate is open the view reads as a rush; from two seen they agree exactly.
        const ids = MODEL.creatureIds;
        for (let i = 0; i < ids.length; i += 3)
            for (let j = i + 1; j < ids.length; j += 5) {
                const two = [ids[i], ids[j]];
                expect(a19OpponentReadsRush(two)).toBe(a19CounterDraftGateOpen(two));
                const three = [ids[i], ids[j], ids[(i + j) % ids.length]];
                if (a19CounterDraftGateOpen(three)) expect(a19OpponentReadsRush(three)).toBe(true);
            }
        // The closing pick case above: two visible shooters do not read as a rush, so v59 closes with v5.
        const closing = {
            level: 4,
            available: level(4),
            current: id("Hydra"),
            ownCreatureIds: [id("Peasant"), id("Squire"), id("Wolf"), id("Fairy"), id("Griffin")],
            knownOpponentCreatureIds: [id("Elf"), id("Arbalester")],
            bannedCreatureIds: [],
            seed: "game:1",
        };
        const model = a19CounterRushKeepModel(closing.knownOpponentCreatureIds);
        expect(a19ClosingPickCreature({ ...closing, counterModel: model })).toBe(id("Thunderbird"));
    });

    test("the model is complete and antisymmetric", () => {
        expect(MODEL.creatureIds.length).toBe(57);
        expect(MODEL.strength.length).toBe(57);
        for (let i = 0; i < 57; i++)
            for (let j = 0; j < 57; j++) expect(MODEL.counter[i][j]).toBeCloseTo(-MODEL.counter[j][i], 9);
        const a = [id("Zena"), id("Hydra")];
        const b = [id("Crusader"), id("Griffin")];
        expect(a19CounterDraftLogit(a, b)).toBeCloseTo(-a19CounterDraftLogit(b, a), 9);
    });

    test("the gate needs two visible creatures and a melee read", () => {
        expect(a19CounterDraftGateOpen([])).toBe(false);
        expect(a19CounterDraftGateOpen([id("Crusader")])).toBe(false);
        expect(a19CounterDraftGateOpen([id("Crusader"), id("Hydra")])).toBe(true);
        // Two shooters read as a shooter army: the striker draft keeps the rush.
        expect(a19CounterDraftGateOpen([id("Elf"), id("Arbalester")])).toBe(false);
    });

    test("a closed gate leaves the caller's choice; an open one picks from the offer, deterministically", () => {
        const available = level(3).slice(0, 6);
        const base = {
            available,
            ownCreatureIds: [id("Peasant"), id("Squire")],
            bannedCreatureIds: [],
            remainingPickLevels: [3, 4],
            level: 3,
            seed: "game:2",
        };
        expect(a19CounterDraftCreature({ ...base, knownOpponentCreatureIds: [id("Elf")] })).toBeUndefined();
        const open = { ...base, knownOpponentCreatureIds: [id("Crusader"), id("Hydra")] };
        const chosen = a19CounterDraftCreature(open);
        expect(chosen).toBeDefined();
        expect(available).toContain(chosen!);
        expect(a19CounterDraftCreature(open)).toBe(chosen);
    });

    test("per-seat switch: on unless 0", () => {
        const saved = process.env.A19_COUNTER_DRAFT_LEFT;
        try {
            delete process.env.A19_COUNTER_DRAFT_LEFT;
            expect(a19CounterDraftEnabled(2)).toBe(true);
            process.env.A19_COUNTER_DRAFT_LEFT = "0";
            expect(a19CounterDraftEnabled(2)).toBe(false);
        } finally {
            if (saved === undefined) delete process.env.A19_COUNTER_DRAFT_LEFT;
            else process.env.A19_COUNTER_DRAFT_LEFT = saved;
        }
    });
});
