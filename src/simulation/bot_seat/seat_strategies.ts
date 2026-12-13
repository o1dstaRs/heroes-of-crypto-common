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

import { DEFAULT_AI_VERSION } from "../../ai";
import { captureAITargetMemory, restoreAITargetMemory } from "../../ai/ai";
import type { IAIStrategy } from "../../ai/ai_strategy";
import type { IPremiumSplitStack } from "../../ai/premium_split_placement";
import { armyProfileOwner, type IV07ArmyProfile } from "../../ai/versions/v0_7";
import { StrategyV0_8 } from "../../ai/versions/v0_8";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { TeamType } from "../../generated/protobuf/v1/types_gen";
import type { UnitsHolder } from "../../units/units_holder";

import {
    a19ResearchStrategyEnabled,
    type A19ResearchStrategyFactory,
    type IA19ResearchStrategy,
} from "./research_strategy";
import {
    BOT_SEARCH_A13_FALLBACK_PROFILE,
    BOT_SEARCH_AI_VERSION,
    isA19Profile,
    type A19Profile,
    type BotSearchProfile,
} from "./search_profile";

/*
 * The strategies a live game's seats play and what the bots remember beyond the board (moved from the server's
 * PlaySession, so a browser deciding a server bot's turn uses the same strategies with the same memory). Every strategy
 * is match-local: version implementations may retain placement and army-profile state.
 */

/** A saved strategy instance: which of the game's strategies an army profile belongs to. */
export type AiStrategySlot =
    | { readonly kind: "a19"; readonly team: TeamType; readonly version: string }
    | { readonly kind: "ranked"; readonly team: TeamType; readonly version: string }
    | { readonly kind: "fallback"; readonly team: TeamType };

/**
 * What the bots remember beyond the board: their placement preparation, tactical splits, focus targets and the army
 * profiles placement primed. A fight resumed after a deploy and a bot brain replica decide from it.
 */
export interface IAiRestartState {
    readonly a19Prepared: TeamType[];
    readonly splitDone: TeamType[];
    readonly splitStacks: Array<[TeamType, IPremiumSplitStack[]]>;
    readonly targetMemory: Array<[string, string]>;
    readonly armyProfiles: Array<{ slot: AiStrategySlot; team: TeamType; profile: IV07ArmyProfile }>;
}

/** What the strategies need to know about a seat. */
export interface IBotSeatInfo {
    /** A bot seat for the whole match ("vs AI"), not a human's takeover. */
    readonly persistentAi: boolean;
    /** The seat's encoded AI version; undefined plays the shipped default. */
    readonly aiVersion?: string;
}

export interface IBotSeatStrategiesOptions {
    /** One immutable bot identity for placement, live policy, rollouts and search throughout the match. */
    readonly profile: BotSearchProfile;
    readonly seatForTeam: (team: TeamType) => IBotSeatInfo | undefined;
    /** A fresh strategy of a registered version (the game checks the versions it allows). */
    readonly rankedFightStrategyFactory: (version: string) => IAIStrategy;
    readonly a19StrategyFactory: A19ResearchStrategyFactory;
    /** An army profile that cannot be restored: the fight resumes and the strategy re-derives it. */
    readonly onArmyProfileRestoreFailed?: (slot: AiStrategySlot, error: Error) => void;
}

export class BotSeatStrategies {
    /** Fresh, post-split A19 strategy per persistent bot team; never populated by constructor placement. */
    public readonly a19ByTeam = new Map<TeamType, IA19ResearchStrategy>();
    /** Match-local base strategies isolate the explicit A13 rollback from the promoted v0.8 registry. */
    public readonly v08FallbackByTeam = new Map<TeamType, IAIStrategy>();
    /**
     * Every ordinary registered strategy, keyed by team and effective version: mindless units deliberately switch an
     * owning seat to v0.1 for only that unit's turn.
     */
    public readonly rankedByTeamAndVersion = new Map<string, IAIStrategy>();
    /** A19's first post-setup Board preparation (probe/split/clear) runs once per team. */
    public readonly a19PreparedTeams = new Set<TeamType>();
    /** One authoritative split pass per AI seat; retries and reconnects may re-run placement but never peel again. */
    public readonly tacticalSplitDoneTeams = new Set<TeamType>();
    /** Newly-created utility stacks, in planner order, used by the placement overlay to select one decoy. */
    public readonly tacticalSplitStacksByTeam = new Map<TeamType, IPremiumSplitStack[]>();
    public constructor(private readonly options: IBotSeatStrategiesOptions) {}
    public get profile(): BotSearchProfile {
        return this.options.profile;
    }
    /** The A19 profile a team plays, or undefined for a seat that plays a registered strategy. */
    public a19ProfileForTeam(team: TeamType, strategyVersion: string): A19Profile | undefined {
        const seat = this.options.seatForTeam(team);
        const profile = this.options.profile;
        if (
            !isA19Profile(profile) ||
            !a19ResearchStrategyEnabled(seat?.persistentAi ?? false, seat?.aiVersion, strategyVersion, profile)
        ) {
            return undefined;
        }
        return profile;
    }
    /**
     * Resolve one team's live strategy. A persistent v0.8 bot uses its match-pinned A19 profile, created lazily once
     * its placement preparation is done (it then knows its split stacks); before that it plays the registered strategy.
     */
    public strategyForTeam(team: TeamType, strategyVersion: string): IAIStrategy {
        const seat = this.options.seatForTeam(team);
        const explicitA13Fallback =
            seat?.persistentAi === true &&
            seat.aiVersion === BOT_SEARCH_AI_VERSION &&
            this.options.profile === BOT_SEARCH_A13_FALLBACK_PROFILE;
        if (strategyVersion === BOT_SEARCH_AI_VERSION && explicitA13Fallback) {
            return this.v08Fallback(team);
        }

        const researchProfile = this.a19ProfileForTeam(team, strategyVersion);
        if (!researchProfile) {
            return this.rankedStrategyForTeam(team, strategyVersion);
        }

        const cached = this.a19ByTeam.get(team);
        if (cached) {
            return cached;
        }

        if (!this.a19PreparedTeams.has(team)) {
            return this.rankedStrategyForTeam(team, strategyVersion);
        }

        const splitChildUnitIds = Object.freeze(
            (this.tacticalSplitStacksByTeam.get(team) ?? []).map((splitStack) => splitStack.unitId),
        );
        const strategy = this.createA19TeamStrategy(strategyVersion, splitChildUnitIds, researchProfile);
        this.a19ByTeam.set(team, strategy);
        return strategy;
    }
    public createA19TeamStrategy(
        strategyVersion: string,
        splitChildUnitIds: readonly string[],
        profile: A19Profile,
    ): IA19ResearchStrategy {
        const strategy = this.options.a19StrategyFactory(splitChildUnitIds, profile);
        if (strategy.version !== strategyVersion) {
            throw new Error(`a19_research_strategy_version_mismatch:${strategyVersion}:${strategy.version}`);
        }
        return strategy;
    }
    public rankedStrategyForTeam(team: TeamType, strategyVersion: string): IAIStrategy {
        const key = `${team}:${strategyVersion}`;
        let strategy = this.rankedByTeamAndVersion.get(key);
        if (!strategy) {
            strategy = this.options.rankedFightStrategyFactory(strategyVersion);
            this.rankedByTeamAndVersion.set(key, strategy);
        }
        return strategy;
    }
    /**
     * The opponent model inside search rollouts: a bot seat replies with its own encoded strategy version; a human
     * seat is modelled with the shipped default AI.
     */
    public rolloutStrategyForTeam(team: TeamType): IAIStrategy {
        return this.strategyForTeam(team, this.options.seatForTeam(team)?.aiVersion ?? DEFAULT_AI_VERSION);
    }
    /** The game's strategy instance for a saved slot, created the way strategyForTeam creates it. */
    public strategyForSlot(slot: AiStrategySlot): IAIStrategy | undefined {
        switch (slot.kind) {
            case "a19":
                this.strategyForTeam(slot.team, slot.version);
                return this.a19ByTeam.get(slot.team);
            case "ranked":
                return this.rankedStrategyForTeam(slot.team, slot.version);
            case "fallback":
                return this.v08Fallback(slot.team);
        }
    }
    public captureRestartState(unitsHolder: UnitsHolder): IAiRestartState {
        const armyProfiles: IAiRestartState["armyProfiles"] = [];
        const addProfiles = (slot: AiStrategySlot, strategy: IAIStrategy): void => {
            const owner = armyProfileOwner(strategy);
            for (const team of [PBTypes.TeamVals.LEFT, PBTypes.TeamVals.RIGHT]) {
                const profile = owner?.getArmyProfile(unitsHolder, team);
                if (profile) {
                    armyProfiles.push({ slot, team, profile: { ...profile } });
                }
            }
        };
        for (const [team, strategy] of this.a19ByTeam) {
            addProfiles({ kind: "a19", team, version: strategy.version }, strategy);
        }
        for (const [key, strategy] of this.rankedByTeamAndVersion) {
            const separator = key.indexOf(":");
            const team = Number(key.slice(0, separator)) as TeamType;
            addProfiles({ kind: "ranked", team, version: key.slice(separator + 1) }, strategy);
        }
        for (const [team, strategy] of this.v08FallbackByTeam) {
            addProfiles({ kind: "fallback", team }, strategy);
        }
        return {
            a19Prepared: [...this.a19PreparedTeams],
            splitDone: [...this.tacticalSplitDoneTeams],
            splitStacks: [...this.tacticalSplitStacksByTeam].map(([team, stacks]) => [
                team,
                stacks.map((stack) => ({ ...stack })),
            ]),
            targetMemory: [...captureAITargetMemory(unitsHolder)],
            armyProfiles,
        };
    }
    /** Saves from before the field restore no AI memory: the bots start over, as they always did after a deploy. */
    public restoreRestartState(unitsHolder: UnitsHolder, saved: IAiRestartState | undefined): void {
        if (!saved) {
            return;
        }
        this.a19PreparedTeams.clear();
        for (const team of saved.a19Prepared) this.a19PreparedTeams.add(team);
        this.tacticalSplitDoneTeams.clear();
        for (const team of saved.splitDone) this.tacticalSplitDoneTeams.add(team);
        this.tacticalSplitStacksByTeam.clear();
        for (const [team, stacks] of saved.splitStacks) {
            this.tacticalSplitStacksByTeam.set(
                team,
                stacks.map((stack) => ({ ...stack })),
            );
        }
        restoreAITargetMemory(unitsHolder, new Map(saved.targetMemory));
        for (const { slot, team, profile } of saved.armyProfiles) {
            try {
                armyProfileOwner(this.strategyForSlot(slot))?.restoreArmyProfile(unitsHolder, team, profile);
            } catch (err) {
                this.options.onArmyProfileRestoreFailed?.(slot, err as Error);
            }
        }
    }
    private v08Fallback(team: TeamType): IAIStrategy {
        let fallback = this.v08FallbackByTeam.get(team);
        if (!fallback) {
            fallback = new StrategyV0_8();
            this.v08FallbackByTeam.set(team, fallback);
        }
        return fallback;
    }
}
