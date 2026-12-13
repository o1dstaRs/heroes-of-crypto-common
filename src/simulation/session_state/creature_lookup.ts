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

import CREATURES_JSON from "../../configuration/creatures.json";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import * as HoCConfig from "../../configuration/config_provider";
import type { UnitProperties } from "../../units/unit_properties";

/*
 * Creature ids to the unit properties a live game builds (moved from the server's src/simulation/creature_lookup.ts,
 * so a browser rebuilding a server battle builds the same units).
 */
export type FactionType = string;

export interface ICreatureLookup {
    name: string;
    faction: FactionType;
}

interface CreatureConfig {
    exp?: number;
}

const creatureIdToName: Map<number, string> = new Map();
const creatureNameToFaction: Map<string, FactionType> = new Map();

const creatureEnum = PBTypes.CreatureVals as unknown as Record<string, number>;

const buildLookups = (): void => {
    const creaturesJson = CREATURES_JSON as unknown as Record<string, Record<string, unknown>>;
    for (const faction of Object.keys(creaturesJson)) {
        const factionCreatures = creaturesJson[faction];
        if (!factionCreatures || typeof factionCreatures !== "object") {
            continue;
        }
        for (const creatureName of Object.keys(factionCreatures)) {
            const enumKey = creatureName.toUpperCase().replace(/ /g, "_");
            const id = creatureEnum[enumKey];
            if (typeof id === "number" && id > 0) {
                creatureIdToName.set(id, creatureName);
                creatureNameToFaction.set(creatureName, faction as FactionType);
            }
        }
    }
    void PBTypes;
    void HoCConfig;
};

export const getCreatureLookup = (creatureId: number): ICreatureLookup | undefined => {
    if (creatureIdToName.size === 0) {
        buildLookups();
    }
    const name = creatureIdToName.get(creatureId);
    if (!name) {
        return undefined;
    }
    const faction = creatureNameToFaction.get(name);
    if (!faction) {
        return undefined;
    }
    return { name, faction };
};

export const buildUnitProperties = (creatureId: number, team: TeamType, amount: number): UnitProperties | undefined => {
    const lookup = getCreatureLookup(creatureId);
    if (!lookup) {
        return undefined;
    }
    const textureName = `${lookup.name.toLowerCase().replace(/ /g, "_")}_128`;
    return HoCConfig.getCreatureConfig(team, lookup.faction as never, lookup.name, textureName, amount);
};

export const getCreatureExperience = (creatureId: number): number | undefined => {
    const lookup = getCreatureLookup(creatureId);
    if (!lookup) {
        return undefined;
    }

    const creaturesJson = CREATURES_JSON as unknown as Record<string, Record<string, CreatureConfig>>;
    const exp = creaturesJson[lookup.faction]?.[lookup.name]?.exp;
    return typeof exp === "number" && exp > 0 ? exp : undefined;
};

export const amountForCreatureExperienceBudget = (
    creatureId: number,
    experienceBudget: number,
    fallbackAmount: number,
): number => {
    const exp = getCreatureExperience(creatureId);
    if (!exp || !Number.isFinite(experienceBudget) || experienceBudget <= 0) {
        return fallbackAmount;
    }
    return Math.max(1, Math.ceil(experienceBudget / exp));
};

export const listKnownCreatureIds = (): number[] => {
    if (creatureIdToName.size === 0) {
        buildLookups();
    }
    return Array.from(creatureIdToName.keys());
};
