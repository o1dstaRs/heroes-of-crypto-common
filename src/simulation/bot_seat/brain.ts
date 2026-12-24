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
import { captureAITargetMemory } from "../../ai/ai";
import type { IAIStrategy } from "../../ai/ai_strategy";
import { createAIStrategy } from "../../ai/ranked_profile";
import { aiVersionForUnit } from "../../ai/unit_ai_overrides";
import { AbilityFactory } from "../../abilities/ability_factory";
import { EffectFactory } from "../../effects/effect_factory";
import type { GameAction } from "../../engine/actions";
import { createDefaultGameRuntime, type IGameRuntime } from "../../engine/runtime";
import { FightProperties } from "../../fights/fight_properties";
import { FightStateManager } from "../../fights/fight_state_manager";
import { PBTypes } from "../../generated/protobuf/v1/types";
import type { GridType, TeamType } from "../../generated/protobuf/v1/types_gen";
import { Grid } from "../../grid/grid";
import { GRID_SIZE, MAX_X, MAX_Y, MIN_X, MIN_Y, MOVEMENT_DELTA, UNIT_SIZE_DELTA } from "../../grid/grid_constants";
import { GridSettings } from "../../grid/grid_settings";
import { PathHelper } from "../../grid/path_helper";
import { AttackHandler } from "../../handlers/attack_handler";
import { MoveHandler } from "../../handlers/move_handler";
import { UnitsHolder } from "../../units/units_holder";
import type { INativeHarness } from "../lookahead";
import {
    createBattleActionEngine,
    createBattleTurnEngine,
    MemorySceneLog,
    type IBattleHost,
    type IUnitMetadata,
} from "../session_state/battle_host";
import { restoreBattleBags, type IRestartUnit } from "../session_state/battle_restore";
import { DamageStatisticHolder, type IDamageStatisticHolderSnapshot } from "../session_state/damage_statistic_holder";
import { deserializeState } from "../session_state/state_codec";

import { decideStrategyTurn } from "./decide_turn";
import type { FinalistPassOutcome } from "./finalist_pass";
import { lavaRouteSeat } from "./lava_route_search";
import { createA19ResearchStrategy, type A19ResearchStrategyFactory } from "./research_strategy";
import { createBattleSearchDeps } from "./search_deps";
import { BOT_SEARCH_AI_VERSION, BOT_SEARCH_CIRCUIT_BREAKER_MS, type BotSearchProfile } from "./search_profile";
import { BotSeatSearchSession, type BotSearchDriverFactory, type IBotSearchLog } from "./search_session";
import { BotSeatStrategies, type IAiRestartState, type IBotSeatInfo } from "./seat_strategies";

/*
 * A bot seat's brain outside the game process. It keeps its own copy of a live game's battle, restores the game's
 * restart state at each bot turn and decides that turn exactly as the game itself would (same strategies, memory and
 * search), without playing it. The server's bot brain workers run it; a browser can run it beside its WebAssembly engine.
 */

/** The live game's play phase, as the server's play_protocol.ts numbers it (PlayPhase.PLAY). */
export const LIVE_PLAY_PHASE = 2;

/** A seat as the brain needs it. `search` is the host's answer for the seat (its tier, or the host's default). */
export interface IBotSeatBrainSeat extends IBotSeatInfo {
    readonly team: TeamType;
    readonly search: boolean;
}

/** Everything a brain is built from, once per fight. */
export interface IBotSeatBrainSeed {
    readonly gameId: string;
    readonly gridType: GridType;
    readonly profile: BotSearchProfile;
    /** The search driver's seed for its private rollout streams (the server derives it from the game id). */
    readonly searchSeed: number;
    readonly seats: readonly IBotSeatBrainSeat[];
    /** The restart state (without replay) at which the live game would have readied its search driver. */
    readonly fightStartState: string;
}

/** One decided turn: the actions to play, their journal version and the focus memory they leave. */
export interface IBotSeatBrainDecision {
    readonly actions: GameAction[];
    readonly journalVersion: string;
    readonly targetMemory: Array<[string, string]>;
}

export interface IBotSeatBrainOptions {
    /** The search the host builds for its seats (the server's createHostBotSeatSearchDriver, or a test's). */
    readonly driverFactory: BotSearchDriverFactory;
    /** A fresh strategy of a registered version; defaults to common's registry. */
    readonly rankedFightStrategyFactory?: (version: string) => IAIStrategy;
    readonly a19StrategyFactory?: A19ResearchStrategyFactory;
    readonly nativeHarness?: Readonly<INativeHarness>;
    readonly nowMillis?: () => number;
    /** A searched turn longer than this opens the timing circuit. */
    readonly circuitBreakerMs?: number;
    /** The host's think time, reported beside the search profile. */
    readonly thinkMs?: number;
    readonly runtime?: () => IGameRuntime;
    readonly log?: IBotSearchLog;
}

/** The decision-relevant part of a live game's restart state. */
interface IRestartEnvelope {
    readonly v: number;
    readonly phase: number;
    readonly currentActiveUnitId?: string;
    readonly unitMeta: Array<[string, IUnitMetadata]>;
    readonly grid: Record<string, unknown>;
    readonly fight: Record<string, unknown>;
    readonly holder?: Record<string, unknown>;
    readonly units: IRestartUnit[];
    readonly damageStats?: IDamageStatisticHolderSnapshot;
    readonly ai?: IAiRestartState;
    readonly fightStart?: {
        readonly leftRoster: Array<[number, number]>;
        readonly rightRoster: Array<[number, number]>;
    };
}

const consoleLog: IBotSearchLog = {
    info: (message) => console.info(message),
    warn: (message) => console.warn(message),
    error: (message, cause) => (cause === undefined ? console.error(message) : console.error(message, cause)),
};

const registeredStrategy = (version: string): IAIStrategy => {
    const strategy = createAIStrategy(version);
    if (strategy.version !== version) {
        throw new Error(`ranked_ai_fight_strategy_version_mismatch:${version}:${strategy.version}`);
    }
    return strategy;
};

export class BotSeatBrainQuarantineError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "BotSeatBrainQuarantineError";
    }
}

export class BotSeatBrain {
    private readonly battle: IBattleHost;
    private readonly strategies: BotSeatStrategies;
    private readonly search: BotSeatSearchSession;
    private readonly seats: ReadonlyMap<TeamType, IBotSeatBrainSeat>;
    private readonly runtime: () => IGameRuntime;
    private readonly nativeHarness?: Readonly<INativeHarness>;
    private readonly unitMetadata = new Map<string, IUnitMetadata>();
    private readonly sceneLog = new MemorySceneLog();
    private phase = 0;
    private activeUnitId = "";
    private leftRoster: Array<[number, number]> = [];
    private rightRoster: Array<[number, number]> = [];
    private lastFinalistPass?: FinalistPassOutcome;
    public constructor(
        private readonly seed: IBotSeatBrainSeed,
        options: IBotSeatBrainOptions,
    ) {
        this.seats = new Map(seed.seats.map((seat) => [seat.team, seat]));
        this.runtime = options.runtime ?? createDefaultGameRuntime;
        this.nativeHarness = options.nativeHarness;
        const gridSettings = new GridSettings(GRID_SIZE, MAX_Y, MIN_Y, MAX_X, MIN_X, MOVEMENT_DELTA, UNIT_SIZE_DELTA);
        const fightProperties = new FightProperties();
        fightProperties.setSideOrientedPlacement(true);
        const effectFactory = new EffectFactory();
        const abilityFactory = new AbilityFactory(effectFactory);
        const damageStatisticHolder = new DamageStatisticHolder();
        const grid = new Grid(gridSettings, seed.gridType);
        const unitsHolder = new UnitsHolder(grid);
        const sceneLog = this.sceneLog;
        this.battle = {
            gridSettings,
            grid,
            unitsHolder,
            fightProperties,
            damageStatisticHolder,
            abilityFactory,
            effectFactory,
            pathHelper: new PathHelper(gridSettings),
            attackHandler: new AttackHandler(gridSettings, grid, sceneLog, damageStatisticHolder),
            moveHandler: new MoveHandler(gridSettings, grid, unitsHolder),
            sceneLog,
            unitMetadata: this.unitMetadata,
            getActiveUnitId: () => this.activeUnitId,
        };
        this.strategies = new BotSeatStrategies({
            profile: seed.profile,
            seatForTeam: (team) => this.seats.get(team),
            rankedFightStrategyFactory: options.rankedFightStrategyFactory ?? registeredStrategy,
            a19StrategyFactory: options.a19StrategyFactory ?? createA19ResearchStrategy,
        });
        const nowMillis = options.nowMillis ?? (() => Date.now());
        const log = options.log ?? consoleLog;
        const gameTag = seed.gameId.slice(0, 8);
        this.search = new BotSeatSearchSession({
            gameTag,
            driverFactory: options.driverFactory,
            log,
            createDeps: () =>
                createBattleSearchDeps(this.battle, {
                    engine: createBattleActionEngine(this.battle, { runtime: this.runtime() }),
                    turnEngine: createBattleTurnEngine(this.battle, this.runtime()),
                    strategyForTeam: (team) => this.strategies.rolloutStrategyForTeam(team),
                    setActiveUnitId: (id) => {
                        this.activeUnitId = id;
                    },
                    nativeHarness: this.nativeHarness,
                }),
            matchInfo: () => ({
                seed: seed.searchSeed,
                greenVersion: this.strategies.rolloutStrategyForTeam(PBTypes.TeamVals.LEFT).version,
                redVersion: this.strategies.rolloutStrategyForTeam(PBTypes.TeamVals.RIGHT).version,
            }),
            lavaRouteTeam: () => this.lavaRouteTeam(),
            fightStarted: () => this.phase === LIVE_PLAY_PHASE && fightProperties.hasFightStarted(),
            nowMillis,
            circuitBreakerMs: () => options.circuitBreakerMs ?? BOT_SEARCH_CIRCUIT_BREAKER_MS,
            thinkMs: () => options.thinkMs,
            saveGameState: () => {
                const metadata = new Map([...this.unitMetadata].map(([id, entry]) => [id, { ...entry }] as const));
                const sceneLogSnapshot = this.sceneLog.snapshot();
                return [
                    () => {
                        this.unitMetadata.clear();
                        for (const [id, entry] of metadata) this.unitMetadata.set(id, { ...entry });
                    },
                    () => this.sceneLog.restore(sceneLogSnapshot),
                ];
            },
            quarantine: (reason, cause) => {
                this.search.circuitState = "hard_open";
                log.error(`[server-ai] game=${gameTag} brain quarantined=${reason}`, cause);
                throw new BotSeatBrainQuarantineError(reason);
            },
        });
        this.withOwnFight(() => {
            this.restore(seed.fightStartState);
            this.prepareSearch();
        });
    }
    /** The turn's decision from the battle restored to `state` (the live game's restart state at this turn). */
    public decide(team: TeamType, state: string): IBotSeatBrainDecision {
        return this.withOwnFight(() => this.decideRestored(team, state));
    }
    /**
     * Run with the process-wide FightStateManager bound to this brain's fight, and hand the binding back as found: the
     * combat handlers read synergy data from the singleton, and a game process hosting a brain beside live games (a
     * test, or a host without workers) must not have its next unbound read land on the brain's copy.
     */
    private withOwnFight<T>(run: () => T): T {
        const manager = FightStateManager.getInstance();
        const previous = manager.getFightProperties();
        manager.setFightProperties(this.battle.fightProperties);
        try {
            return run();
        } finally {
            manager.setFightProperties(previous);
        }
    }
    private decideRestored(team: TeamType, state: string): IBotSeatBrainDecision {
        this.lastFinalistPass = undefined;
        this.restore(state);
        if (this.phase !== LIVE_PLAY_PHASE || !this.activeUnitId) {
            throw new Error("no_active_turn");
        }
        const activeUnit = this.battle.unitsHolder.getAllUnits().get(this.activeUnitId);
        const seat = this.seats.get(team);
        if (!activeUnit || !seat || activeUnit.getTeam() !== team) {
            throw new Error("not_this_team_turn");
        }
        // A mindless unit plays its pinned version whoever owns the army (common's ai/unit_ai_overrides).
        const strategyVersion = aiVersionForUnit(activeUnit, seat.aiVersion ?? DEFAULT_AI_VERSION);
        const strategy = this.strategies.strategyForTeam(team, strategyVersion);
        const searchApplies =
            seat.persistentAi && this.search.circuitState !== "hard_open" && this.searchEnabled(seat, strategyVersion);
        const { actions, journalVersion } = decideStrategyTurn(
            this.battle,
            strategy,
            activeUnit,
            strategyVersion,
            searchApplies
                ? {
                      profile: this.seed.profile,
                      search: (unit, version, incumbent, context, profile) => {
                          const decision = this.search.search(unit, version, incumbent, context, profile);
                          if (decision.searched) this.lastFinalistPass = this.search.driver?.finalistPass;
                          return decision;
                      },
                  }
                : undefined,
        );
        return {
            actions: actions.map((action) => structuredClone(action)),
            journalVersion,
            targetMemory: [...captureAITargetMemory(this.battle.unitsHolder)],
        };
    }
    /** The fight is over or gone: the search driver closes the match. */
    public end(winner?: string, endReason?: string): void {
        const driver = this.search.endMatch();
        try {
            this.withOwnFight(() => driver?.onMatchEnd(winner, endReason));
        } catch (err) {
            consoleLog.error(`[server-ai] game=${this.seed.gameId.slice(0, 8)} brain search match-end failed:`, err);
        }
    }
    /** Whether the brain's search circuit still allows search. */
    public get searchCircuit(): string {
        return this.search.circuitState;
    }
    /**
     * Searched turns the clock stopped before the turn budget did (the Zig ladder's IBrainSearchReport.clockCuts): a
     * host slower than the budget assumes plays shallower than the server would. 0 for a search without that ladder.
     */
    public get searchClockCuts(): number {
        return (this.search.driver as { readonly clockCuts?: number } | undefined)?.clockCuts ?? 0;
    }
    /** How the last decided turn's finalist pass ended (./finalist_pass.ts); undefined when it had none. */
    public get finalistPass(): FinalistPassOutcome | undefined {
        return this.lastFinalistPass;
    }
    private searchEnabled(seat: IBotSeatBrainSeat, strategyVersion: string): boolean {
        return strategyVersion === BOT_SEARCH_AI_VERSION && seat.search;
    }
    /** The live game readies its first searching bot seat's driver as the fight starts (PlaySession.prepareBotSearchForFight). */
    private prepareSearch(): void {
        for (const seat of this.seed.seats) {
            const strategyVersion = seat.aiVersion ?? DEFAULT_AI_VERSION;
            if (seat.persistentAi && this.searchEnabled(seat, strategyVersion)) {
                this.search.ensureDriver(strategyVersion, this.seed.profile);
                return;
            }
        }
    }
    private lavaRouteTeam(): TeamType | undefined {
        if (this.battle.grid.getGridType() !== PBTypes.GridVals.LAVA_CENTER) return undefined;
        const liveCreatures = (roster: Array<[number, number]>): number[] =>
            roster.filter(([, amount]) => amount > 0).map(([id]) => id);
        const team = lavaRouteSeat(liveCreatures(this.leftRoster), liveCreatures(this.rightRoster));
        const seat = team === undefined ? undefined : this.seats.get(team);
        if (seat?.persistentAi && this.searchEnabled(seat, seat.aiVersion ?? DEFAULT_AI_VERSION)) {
            return team;
        }
        return undefined;
    }
    /** PlaySession.restoreRestartState, for the parts a decision reads. */
    private restore(state: string): void {
        const env = deserializeState(state) as IRestartEnvelope;
        if (!env || env.v !== 1 || !Array.isArray(env.units)) {
            throw new Error("unrecognized restart-state payload");
        }
        this.unitMetadata.clear();
        const aurasRestored = restoreBattleBags(this.battle, env);
        this.phase = env.phase;
        this.activeUnitId = env.currentActiveUnitId ?? "";
        if (this.activeUnitId && !this.battle.unitsHolder.getAllUnits().has(this.activeUnitId)) {
            throw new Error("restart state refers to a missing active unit");
        }
        for (const [unitId, meta] of env.unitMeta) {
            this.unitMetadata.set(unitId, meta);
        }
        this.strategies.restoreRestartState(this.battle.unitsHolder, env.ai);
        if (!aurasRestored) this.battle.unitsHolder.refreshAuraEffectsIfNeeded();
        this.leftRoster = env.fightStart?.leftRoster ?? [];
        this.rightRoster = env.fightStart?.rightRoster ?? [];
    }
}
