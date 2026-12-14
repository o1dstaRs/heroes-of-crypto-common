/**
 * Premium's suggested turns for a player's own stack, searched from a copy of the battle instead of the live game.
 *
 * The server used to search them inside the game process. A browser can now run the same search beside its WebAssembly
 * engine (common's zig/ffi/wasm_brain.ts), so the brain takes the battle as the server sends it at the player's turn
 * (capturePremiumTurnState) and searches as the server did: the default AI's own turn, then the production search over
 * it, then the same candidate list and assessments (buildPremiumTurnOptions).
 *
 * The state is the public battle: during a fight both armies, their artifacts, augments and positions are visible to
 * both players. It carries no player ids, bot memory or draft bookkeeping. Dice come from crypto.getRandomValues in a
 * live game, so a copy of the battle cannot predict them.
 */
import { DEFAULT_AI_VERSION } from "../ai";
import type { IDecisionContext } from "../ai/ai_strategy";
import { createDecisionPathCatalog } from "../ai/decision_path_catalog";
import { createAIStrategy } from "../ai/ranked_profile";
import { AbilityFactory } from "../abilities/ability_factory";
import { EffectFactory } from "../effects/effect_factory";
import type { GameAction } from "../engine/actions";
import { createDefaultGameRuntime, type IGameRuntime } from "../engine/runtime";
import { FightProperties } from "../fights/fight_properties";
import { FightStateManager } from "../fights/fight_state_manager";
import type { GridType, TeamType } from "../generated/protobuf/v1/types_gen";
import { Grid } from "../grid/grid";
import { GRID_SIZE, MAX_X, MAX_Y, MIN_X, MIN_Y, MOVEMENT_DELTA, UNIT_SIZE_DELTA } from "../grid/grid_constants";
import { GridSettings } from "../grid/grid_settings";
import { PathHelper } from "../grid/path_helper";
import { AttackHandler } from "../handlers/attack_handler";
import { MoveHandler } from "../handlers/move_handler";
import { isMindlessAiUnit } from "../ai/unit_ai_overrides";
import type { Unit } from "../units/unit";
import { UnitsHolder } from "../units/units_holder";
import type { BotSearchDriverFactory } from "../simulation/bot_seat/search_session";
import type { IBotSearchDriver } from "../simulation/bot_seat/deepening_search";
import { createBattleSearchDeps } from "../simulation/bot_seat/search_deps";
import { BOT_SEARCH_PRODUCTION_PROFILE } from "../simulation/bot_seat/search_profile";
import type { ILookaheadDeps, INativeHarness } from "../simulation/lookahead";
import {
    castlingTargetsForActive,
    createBattleActionEngine,
    createBattleTurnEngine,
    MemorySceneLog,
    type IBattleHost,
    type IUnitMetadata,
} from "../simulation/session_state/battle_host";
import {
    captureBattleBags,
    restoreBattleBags,
    type IRestartBattleBags,
} from "../simulation/session_state/battle_restore";
import { DamageStatisticHolder } from "../simulation/session_state/damage_statistic_holder";
import { deserializeState, serializeState } from "../simulation/session_state/state_codec";
import type { IAIStrategy } from "../ai/ai_strategy";

import { buildPremiumTurnOptions, type IPremiumTurnAdvice } from "./fight";
import { PREMIUM_TURN_STATE_VERSION } from "./turn_state_version";

/** Bumped whenever the state's shape changes; a brain refuses any other. */
export { PREMIUM_TURN_STATE_VERSION };

/** The battle at a player's turn, as capturePremiumTurnState writes it. */
export interface IPremiumTurnState extends IRestartBattleBags {
    readonly v: number;
    /** The game's action sequence at this turn: the suggestion's identity, and part of its search seed. */
    readonly sequence: number;
    readonly currentActiveUnitId: string;
    readonly unitMeta: Array<[string, IUnitMetadata]>;
}

/**
 * A turn handed to the player's browser to search (PremiumTurnBrain) in place of the server's suggestions: the advice's
 * identity with the battle (capturePremiumTurnState) and the brain's seed.
 */
export interface IPremiumBrowserTurn extends Omit<IPremiumTurnAdvice, "status"> {
    readonly status: "browser";
    readonly state: string;
    readonly seed: IPremiumTurnBrainSeed;
}

/** One brain per game and player. */
export interface IPremiumTurnBrainSeed {
    readonly gridType: GridType;
    /** The game's search seed (the server's PlaySession.searchSeed: the game id's SHA-256, first 32 bits). */
    readonly searchSeed: number;
}

export interface IPremiumTurnBrainOptions {
    /** The search a host builds (the server's createHostBotSeatSearchDriver, as the bot brain uses it). */
    readonly driverFactory: BotSearchDriverFactory;
    readonly nativeHarness?: Readonly<INativeHarness>;
    readonly runtime?: () => IGameRuntime;
    readonly warn?: (message: string, cause?: unknown) => void;
}

/** The battle a game holds at the active stack's turn, for a Premium brain. */
export const capturePremiumTurnState = (battle: IBattleHost, sequence: number): string => {
    const bags = captureBattleBags(battle, (unitId) => battle.unitMetadata.get(unitId)?.creatureId);
    const state: IPremiumTurnState = {
        v: PREMIUM_TURN_STATE_VERSION,
        sequence,
        currentActiveUnitId: battle.getActiveUnitId(),
        unitMeta: Array.from(battle.unitMetadata.entries()),
        grid: bags.grid,
        fight: bags.fight,
        holder: bags.holder,
        units: bags.units,
        damageStats: bags.damageStats,
    };
    return serializeState(state);
};

/** What a Premium turn search needs from the game it searches: the server's live session, or a brain's copy. */
export interface IPremiumTurnSearchHost {
    readonly grid: IBattleHost["grid"];
    readonly pathHelper: IBattleHost["pathHelper"];
    readonly searchSeed: number;
    readonly driverFactory: BotSearchDriverFactory;
    /** The host's search dependencies (createBattleSearchDeps over its battle), rolling out with `strategyForTeam`. */
    createDeps(strategyForTeam: (team: TeamType) => IAIStrategy): ILookaheadDeps;
    /** Snapshot what a search disturbs (stack metadata, scene log, damage statistics, active stack); call to put it back. */
    saveBookkeeping(): () => void;
}

/**
 * The searched turn for `unit` over the default AI's own turn: one driver per team, readied at its first search and
 * kept for the game, with the default AI rolling out both armies (the server's PlaySession.searchPremiumDecision).
 */
export class PremiumTurnSearch {
    private readonly drivers = new Map<TeamType, IBotSearchDriver>();
    public constructor(
        private readonly host: IPremiumTurnSearchHost,
        private readonly warn: (message: string, cause?: unknown) => void,
    ) {}
    public search(unit: Unit, incumbent: GameAction[], context: IDecisionContext): GameAction[] {
        const putBack = this.host.saveBookkeeping();
        try {
            let driver = this.drivers.get(unit.getTeam());
            if (!driver) {
                const strategies = new Map<TeamType, IAIStrategy>();
                const deps = this.host.createDeps((team) => {
                    let strategy = strategies.get(team);
                    if (!strategy) {
                        strategy = createAIStrategy(DEFAULT_AI_VERSION);
                        strategies.set(team, strategy);
                    }
                    return strategy;
                });
                driver = this.host.driverFactory(
                    deps,
                    { seed: this.host.searchSeed, greenVersion: DEFAULT_AI_VERSION, redVersion: DEFAULT_AI_VERSION },
                    DEFAULT_AI_VERSION,
                    BOT_SEARCH_PRODUCTION_PROFILE,
                    {},
                );
                driver.onFightReady();
                this.drivers.set(unit.getTeam(), driver);
            }
            return driver.chooseDecision(unit, DEFAULT_AI_VERSION, incumbent, {
                ...context,
                decisionPathCatalog: createDecisionPathCatalog(
                    this.host.grid,
                    this.host.pathHelper,
                    unit,
                    context.matrix,
                ),
                decisionOrigin: "root",
            });
        } catch (error) {
            this.close(unit.getTeam());
            throw error;
        } finally {
            putBack();
        }
    }
    /** Searches the clock stopped before the turn budget did, over every driver (the Zig ladder's clockCuts). */
    public get clockCuts(): number {
        let cuts = 0;
        for (const driver of this.drivers.values()) cuts += (driver as { readonly clockCuts?: number }).clockCuts ?? 0;
        return cuts;
    }
    /** Close a team's driver (after a failed search) or every driver (the game is over). */
    public close(team?: TeamType): void {
        for (const [driverTeam, driver] of [...this.drivers]) {
            if (team !== undefined && driverTeam !== team) continue;
            this.drivers.delete(driverTeam);
            try {
                driver.onMatchEnd();
            } catch (cleanupError) {
                this.warn("[premium] Search cleanup failed", cleanupError);
            }
        }
    }
}

/**
 * Suggested turns for one player's game, from the battle the server sends at each of their turns. Holds the battle
 * copy and the search drivers; build one per game and player, and end it when the fight is over.
 */
export class PremiumTurnBrain {
    private readonly battle: IBattleHost;
    private readonly searchHost: PremiumTurnSearch;
    private readonly unitMetadata = new Map<string, IUnitMetadata>();
    private readonly sceneLog = new MemorySceneLog();
    private readonly warn: (message: string, cause?: unknown) => void;
    private activeUnitId = "";
    public constructor(
        private readonly seed: IPremiumTurnBrainSeed,
        options: IPremiumTurnBrainOptions,
    ) {
        const runtime = options.runtime ?? createDefaultGameRuntime;
        this.warn = options.warn ?? ((message, cause) => console.warn(message, cause));
        const gridSettings = new GridSettings(GRID_SIZE, MAX_Y, MIN_Y, MAX_X, MIN_X, MOVEMENT_DELTA, UNIT_SIZE_DELTA);
        const fightProperties = new FightProperties();
        fightProperties.setSideOrientedPlacement(true);
        const effectFactory = new EffectFactory();
        const damageStatisticHolder = new DamageStatisticHolder();
        const grid = new Grid(gridSettings, seed.gridType);
        const unitsHolder = new UnitsHolder(grid);
        this.battle = {
            gridSettings,
            grid,
            unitsHolder,
            fightProperties,
            damageStatisticHolder,
            abilityFactory: new AbilityFactory(effectFactory),
            effectFactory,
            pathHelper: new PathHelper(gridSettings),
            attackHandler: new AttackHandler(gridSettings, grid, this.sceneLog, damageStatisticHolder),
            moveHandler: new MoveHandler(gridSettings, grid, unitsHolder),
            sceneLog: this.sceneLog,
            unitMetadata: this.unitMetadata,
            getActiveUnitId: () => this.activeUnitId,
        };
        this.searchHost = new PremiumTurnSearch(
            {
                grid,
                pathHelper: this.battle.pathHelper,
                searchSeed: seed.searchSeed,
                driverFactory: options.driverFactory,
                createDeps: (strategyForTeam) =>
                    createBattleSearchDeps(this.battle, {
                        engine: createBattleActionEngine(this.battle, { runtime: runtime() }),
                        turnEngine: createBattleTurnEngine(this.battle, runtime()),
                        strategyForTeam,
                        setActiveUnitId: (id) => {
                            this.activeUnitId = id;
                        },
                        nativeHarness: options.nativeHarness,
                    }),
                saveBookkeeping: () => {
                    const metadata = new Map([...this.unitMetadata].map(([id, value]) => [id, { ...value }]));
                    const log = this.sceneLog.snapshot();
                    const statistics = damageStatisticHolder.snapshot();
                    const activeId = this.activeUnitId;
                    return () => {
                        this.activeUnitId = activeId;
                        this.unitMetadata.clear();
                        for (const [id, value] of metadata) this.unitMetadata.set(id, value);
                        this.sceneLog.restore(log);
                        damageStatisticHolder.restore(statistics);
                    };
                },
            },
            this.warn,
        );
    }
    /** The suggestions for the active stack of `state` (capturePremiumTurnState), which must belong to `team`. */
    public suggest(state: string, team: TeamType): IPremiumTurnAdvice {
        const manager = FightStateManager.getInstance();
        const previous = manager.getFightProperties();
        manager.setFightProperties(this.battle.fightProperties);
        try {
            const sequence = this.restore(state);
            const fight = this.battle.fightProperties;
            const active = this.battle.unitsHolder.getAllUnits().get(this.activeUnitId);
            const advice: IPremiumTurnAdvice = {
                sequence,
                lap: fight.getCurrentLap(),
                unitId: this.activeUnitId,
                status: "waiting",
                options: [],
            };
            if (!active || active.isDead() || active.getTeam() !== team) return advice;
            if (isMindlessAiUnit(active)) return { ...advice, status: "automatic" };
            try {
                advice.options = buildPremiumTurnOptions(
                    active,
                    {
                        grid: this.battle.grid,
                        matrix: this.battle.grid.getMatrix(),
                        unitsHolder: this.battle.unitsHolder,
                        pathHelper: this.battle.pathHelper,
                        attackHandler: this.battle.attackHandler,
                        fightProperties: fight,
                        decisionOrigin: "root",
                        decisionStartedAtMs: performance.now(),
                        getCurrentEnemiesCellsWithinMovementRange: () => castlingTargetsForActive(this.battle) ?? [],
                    },
                    (unit, incumbent, context) => this.searchHost.search(unit, incumbent, context),
                    this.seed.searchSeed ^ sequence,
                );
                advice.status = advice.options.length ? "ready" : "unavailable";
            } catch (error) {
                // The copy is restored from the next state, so a failed search costs this turn's suggestions only.
                this.warn("[premium] Turn suggestions unavailable", error);
                advice.status = "unavailable";
            }
            return advice;
        } finally {
            manager.setFightProperties(previous);
        }
    }
    /**
     * Searches the clock stopped before the turn budget (a host slower than the budget assumes suggests from a
     * shallower search than the server would). 0 for a search without the Zig ladder.
     */
    public get searchClockCuts(): number {
        return this.searchHost.clockCuts;
    }
    /** The fight is over: close the search drivers. */
    public end(): void {
        this.searchHost.close();
    }
    private restore(state: string): number {
        const env = deserializeState(state) as IPremiumTurnState;
        if (!env || env.v !== PREMIUM_TURN_STATE_VERSION || !Array.isArray(env.units)) {
            throw new Error("unrecognized Premium turn state");
        }
        this.unitMetadata.clear();
        const aurasRestored = restoreBattleBags(this.battle, env);
        this.activeUnitId = env.currentActiveUnitId;
        if (!this.battle.unitsHolder.getAllUnits().has(this.activeUnitId)) {
            throw new Error("Premium turn state refers to a missing active unit");
        }
        for (const [unitId, meta] of env.unitMeta) this.unitMetadata.set(unitId, meta);
        if (!aurasRestored) this.battle.unitsHolder.refreshAuraEffectsIfNeeded();
        return env.sequence;
    }
}
