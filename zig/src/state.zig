//! Battle state as plain fixed-size data: copying a `State` is the whole snapshot/restore, so a rollout
//! costs one memcpy instead of the TypeScript engine's object-graph snapshot.
//!
//! Numbers the TypeScript engine keeps as JS numbers are f64 here, so every rounding step matches.

const std = @import("std");
const Rng = @import("rng.zig").Rng;

/// Unit slots: the units in the holder plus the removed ones the turn sets still name this lap. A summon takes a free
/// slot (`engine.allocSlot`), so a battle can create more units than this over its course.
pub const MAX_UNITS = 32;
/// Distinct unit ids one battle can name (start units and summons): `Unit.uid` and recorded unit indices are u8.
pub const MAX_UIDS = 255;
/// No unit (uids are 0..MAX_UIDS-1).
pub const NO_UID: u8 = 0xff;
pub const GRID = 16;
/// Buffs a unit can carry in scope: Morale, Luck Blessing, Sylvan Focus, Arcane Ward, Warding Mane, Sharpened Weapons
/// (melee or magic units) or Rallying Volley (shooters), Ember Covenant, four aura rows (Disguise among them), the five
/// augments, a cast Blessing, Battle Roar and the Hidden marker (19), plus a Tier-1 and a Tier-2 artifact row (21);
/// batch 6a adds a fifth aura row (Guiding Winds), Wind Flow and three census blessings (Tie up the Horses and Angelic
/// Host exclude each other): 26 at worst (11 seen), so 24 rows; a push past a capacity sets State.overflow (the checks
/// report it).
pub const MAX_SPELLS = 24;
/// Debuffs: Dismorale, Dulling Defense, Miner, the Web Aura and Range Null Field Aura rows, the Vine Throw snare, the
/// Visible marker and Spit Ball's seven, which a Magic Reflection mirror can duplicate on the shooter (19 in scope; 9 seen
/// on one unit), two dual-artifact markers and Gravechain's Gravebound (22; Rime Charm's Quagmire is Spit Ball's), and
/// batch 6a's War Anger aura row and Hamstrung (a mirror can duplicate it too): 25.
/// Effects: Stun, Break, Poison, Aggr, Shatter Armor, Pegasus Light, Deep Wounds, Boar Saliva, Terrifying Gaze,
/// Blindness, Paralysis, one to spare.
pub const MAX_DEBUFFS = 25;
pub const MAX_EFFECTS = 12;

pub const Team = struct {
    pub const NO_TEAM: u8 = 0;
    pub const RIGHT: u8 = 1;
    pub const LEFT: u8 = 2;
};

pub const AttackType = struct {
    pub const NO_ATTACK: u8 = 0;
    pub const MELEE: u8 = 1;
    pub const RANGE: u8 = 2;
    pub const MAGIC: u8 = 3;
    pub const MELEE_MAGIC: u8 = 4;
};

pub const Movement = struct {
    pub const WALK: u8 = 1;
    pub const FLY: u8 = 2;
};

pub const Cell = @import("recording.zig").Cell;

/// Buffs, debuffs and effects the scoped battles can carry, by their TypeScript names (the string table is for
/// loading the start state and for digests). Buffs: Morale, the team blessings, Ember Covenant, the aura rows
/// ("<effect> Aura") and the augments ("<kind> Augment", System spells of NUMBER_OF_LAPS_TOTAL laps); debuffs:
/// Dismorale and Dulling Defense; effects: Shatter Armor, Poison, Aggr, Pegasus Light and Break.
pub const SpellId = enum(u8) {
    morale,
    dismorale,
    luck_blessing,
    sharpened_weapons_blessing,
    dulling_defense,
    shatter_armor,
    ember_covenant_blessing,
    venom_cloud_aura,
    pegasus_might_aura,
    absorb_penalties_aura,
    poison,
    aggr,
    pegasus_light,
    /// The Chaos break-on-attack effect (effects.json "Break"): every ability is off while it lasts.
    break_,
    // batch 3
    /// Squire's Stun effect: the unit skips its next activation and cannot respond.
    stun,
    arcane_ward_blessing,
    rallying_volley_blessing,
    /// Troglodyte's display debuff on a mined unit (laps 15, power = the armor taken from it).
    miner,
    /// The Arachna Queen's aura row on enemy flyers (a debuff, MAX_SAFE_INTEGER laps).
    web_aura,
    armor_augment,
    might_augment,
    sniper_augment,
    movement_augment,
    /// Read by spell damage (getMagicDamageBonusPercentage).
    empower_augment,
    // spells (wave 1)
    /// The Healer's cast buff: every damage roll of its holder is the maximum (adjustBaseStats).
    blessing,
    /// The Vine Throw snare (a debuff: -power steps at every refresh), from the cast or an arrival on an enemy vine.
    vine_throw,
    /// The Satyr's stack blessing: a magic-damage bonus percentage on every ally.
    sylvan_focus_blessing,
    /// The Wandering Mage's cast buff (wave 2): a FIRE burn of power% after every damaging hit its holder lands.
    fireforged_sword,
    /// The Wandering Mage's MIND debuff (wave 2): the holder's luck pinned at -10 (0 when luck-buffed), no lap roll.
    misfortune,
    /// The Healer's cast buff (wave 2): armor_mod becomes a share of base armor, (power / 100) x (1 + the flyer share).
    spiritual_armor,
    /// The Magic Dragon's debuff (wave 2): the holder skips its next activation and cannot move (it still replies).
    whirlpool,
    /// The Ogre Mage's buffs (wave 2): Riot (30) / Mass Riot (25) set attack_mod to that share of base attack; Magic
    /// Mirror (40) / Mass Magic Mirror (32) raise the holder's mirror share (rebounds and mirror rolls).
    riot,
    mass_riot,
    magic_mirror,
    mass_magic_mirror,
    /// The Satyr's MIND buff (wave 2): morale pinned at +20 (0 with Sadness) and frozen.
    courage,
    /// The Blacksmith's runes (wave 2): never-ticking buff rows (laps 15) whose first stored property is the stacked
    /// bonus N, added flat to armor_mod / attack_mod.
    armor_rune,
    weapon_rune,
    /// The crafted frozen weapons' effect (wave 2): Stun's skip and no-response, laps 2.
    freeze,
    // batch 4
    /// The stacking Deep Wounds effect (Wolf, Tiger, Griffin, Manticore, Behemoth): a holder's strikes deal power% more.
    deep_wounds,
    /// Frenzied Boar's effect on its victim: the first term of the victim's own miss chance.
    boar_saliva,
    /// Manticore's effect: the frightened unit may not attack or answer its gazer (Unit.forbidden).
    terrifying_gaze,
    /// The Griffin's debuff aura row on enemy shooters: no ranged attack while it stands.
    range_null_field_aura,
    /// The White Tiger's own buff aura row (it lands only on Disguise holders).
    disguise_aura,
    /// The Disguise markers (System spells, 1 lap): Hidden (a buff: untargetable) or Visible (a debuff).
    hidden,
    visible,
    /// Manticore's census blessing: a magic-resist term on every ally.
    warding_mane_blessing,
    /// Behemoth's mass cast: +power steps_mod and maximum damage rolls.
    battle_roar,
    // batch 5: Spit Ball's debuffs (spells.json Death and Order configs, recorded in `init.spellConfigs`)
    /// Every damage roll of its holder is the minimum (unless Blessing or Battle Roar).
    curse,
    /// MIND: morale -20 and no morale change.
    sadness,
    /// steps and steps_mod x (100 - power) / 100.
    quagmire,
    /// The base-armor multiplier x (100 - power) / 100, before Heavy Armor.
    weakening_beam,
    /// attack_mod -= power% of the running base attack.
    weakness,
    /// MIND: no ranged attack or counter-shot (only an attack_type RANGE target receives it).
    rangebane,
    /// MIND: no strike, response or switch onto an enemy with more cumulative hp.
    cowardice,
    // artifacts (artifacts.zig): the buff rows UnitsHolder.applyArtifacts puts on every beneficiary, and the dual
    // artifacts' power-0 marker debuffs of the same name. Keep them contiguous: isArtifact is a range check.
    veteran_helm,
    keen_blade,
    iron_plate,
    swift_boots,
    winged_boots,
    cursed_ward,
    hunters_longbow,
    warlords_edge,
    titan_plate,
    clover_of_fortune,
    crown_of_command,
    pendant_of_vitality,
    berserkers_bond,
    amulet_of_resolve,
    dual_strike_charm,
    mages_ring,
    tome_of_amplification,
    giants_maul,
    farsight_quiver,
    archmages_ring,
    lava_striders,
    wounding_charm,
    last_fuse,
    rime_charm,
    gravechain,
    quiver_of_echoes,
    aegis_of_the_arcane,
    // not artifact rows (outside the isArtifact range): the System "Made of Fire" buff a lava route gives a unit
    // that can traverse lava (Lava Striders; Borrowed Grace may copy it), and Gravechain's Death debuff Gravebound
    // (steps x 0.75, and a flying creature is grounded). Rime Charm applies Spit Ball's Quagmire.
    made_of_fire,
    gravebound,

    // batch 6a
    /// The Dryad's Hamstring debuff (spells.json Death "Hamstrung", recorded in `init.spellConfigs`): a flyer is grounded,
    /// steps and steps_mod x (100 - power) / 100.
    hamstrung,
    /// The Valkyrie's debuff aura row on enemy melee and magic units (read by nothing).
    war_anger_aura,
    /// The Dryad's buff aura row on allied RANGE creatures: + power% of the initial shot distance while RANGE is selected.
    guiding_winds_aura,
    /// The Valkyrie's ALL_FLYING mass cast: + power base armor, - min(power, the config's) steps (floored at 1).
    wind_flow,
    /// The Angel's census blessings: range armor x (1 + power / 100) on every ally; + power armor_mod, attack_mod and
    /// steps_mod on allies that can fly.
    arrows_wingshield_blessing,
    angelic_host_blessing,
    /// The Champion's census blessing on allies that cannot fly: + power steps_mod (4 decimals, slowed).
    tie_up_the_horses_blessing,
    /// The Wolf Rider's census blessing: + power steps_mod on every ally.
    wolf_trail_blessing,
    /// The Unicorn's effect: the holder skips its activations, gives no response or counter-shot and no second punch.
    blindness,
    /// The Mantis's effect: the holder cannot move and deals (100 - power)% of its damage.
    paralysis,
    /// The Satyr's Helping Hand (wave 2): a buff on the gifted ally and a debuff on the caster or its Absorb Penalties
    /// source, each carrying the caster's max hp and base armor at the cast (Unit.hh_gift, Unit.hh_cost).
    helping_hand,
    /// The Nightmare's Empower (wave 2): + power to the holder's magic damage bonus.
    empower,

    // batch 6b
    /// The Mermaid's one-per-battle shield (System "Water Shield", laps 15, power 0): the first damage instance that is not
    /// fire and not from a Fire Element striker deals 0 and deletes the row (Unit.water_shield_spent).
    water_shield,
    /// The Abomination's buff aura row on its own team (read by nothing in the engine: the redirect recomputes coverage).
    flesh_shield_aura,
    triumphant_roar,

    /// An artifact buff row or marker debuff (UnitsHolder.applyArtifacts).
    pub inline fn isArtifact(self: SpellId) bool {
        return @backingInt(self) >= @backingInt(SpellId.veteran_helm) and @backingInt(self) <= @backingInt(SpellId.aegis_of_the_arcane);
    }

    pub fn name(self: SpellId) []const u8 {
        return switch (self) {
            .morale => "Morale",
            .dismorale => "Dismorale",
            .luck_blessing => "Luck Blessing",
            .sharpened_weapons_blessing => "Sharpened Weapons Blessing",
            .dulling_defense => "Dulling Defense",
            .shatter_armor => "Shatter Armor",
            .ember_covenant_blessing => "Ember Covenant Blessing",
            .venom_cloud_aura => "Venom Cloud Aura",
            .pegasus_might_aura => "Pegasus Might Aura",
            .absorb_penalties_aura => "Absorb Penalties Aura",
            .poison => "Poison",
            .aggr => "Aggr",
            .pegasus_light => "Pegasus Light",
            .break_ => "Break",
            .stun => "Stun",
            .arcane_ward_blessing => "Arcane Ward Blessing",
            .rallying_volley_blessing => "Rallying Volley Blessing",
            .miner => "Miner",
            .web_aura => "Web Aura",
            .armor_augment => "Armor Augment",
            .might_augment => "Might Augment",
            .sniper_augment => "Sniper Augment",
            .movement_augment => "Movement Augment",
            .empower_augment => "Empower Augment",
            .blessing => "Blessing",
            .vine_throw => "Vine Throw",
            .sylvan_focus_blessing => "Sylvan Focus Blessing",
            .fireforged_sword => "Fireforged Sword",
            .misfortune => "Misfortune",
            .spiritual_armor => "Spiritual Armor",
            .whirlpool => "Whirlpool",
            .riot => "Riot",
            .mass_riot => "Mass Riot",
            .magic_mirror => "Magic Mirror",
            .mass_magic_mirror => "Mass Magic Mirror",
            .courage => "Courage",
            .armor_rune => "Armor Rune",
            .weapon_rune => "Weapon Rune",
            .freeze => "Freeze",
            .deep_wounds => "Deep Wounds",
            .boar_saliva => "Boar Saliva",
            .terrifying_gaze => "Terrifying Gaze",
            .range_null_field_aura => "Range Null Field Aura",
            .disguise_aura => "Disguise Aura",
            .hidden => "Hidden",
            .visible => "Visible",
            .warding_mane_blessing => "Warding Mane Blessing",
            .battle_roar => "Battle Roar",
            .curse => "Curse",
            .sadness => "Sadness",
            .quagmire => "Quagmire",
            .weakening_beam => "Weakening Beam",
            .weakness => "Weakness",
            .rangebane => "Rangebane",
            .cowardice => "Cowardice",
            .veteran_helm => "Veteran Helm",
            .keen_blade => "Keen Blade",
            .iron_plate => "Iron Plate",
            .swift_boots => "Swift Boots",
            .winged_boots => "Winged Boots",
            .cursed_ward => "Cursed Ward",
            .hunters_longbow => "Hunters Longbow",
            .warlords_edge => "Warlords Edge",
            .titan_plate => "Titan Plate",
            .clover_of_fortune => "Clover of Fortune",
            .crown_of_command => "Crown of Command",
            .pendant_of_vitality => "Pendant of Vitality",
            .berserkers_bond => "Berserkers Bond",
            .amulet_of_resolve => "Amulet of Resolve",
            .dual_strike_charm => "Dual Strike Charm",
            .mages_ring => "Mages Ring",
            .tome_of_amplification => "Tome of Amplification",
            .giants_maul => "Giants Maul",
            .farsight_quiver => "Farsight Quiver",
            .archmages_ring => "Archmages Ring",
            .lava_striders => "Lava Striders",
            .wounding_charm => "Wounding Charm",
            .last_fuse => "Last Fuse",
            .rime_charm => "Rime Charm",
            .gravechain => "Gravechain",
            .quiver_of_echoes => "Quiver of Echoes",
            .gravebound => "Gravebound",
            .made_of_fire => "Made of Fire",
            .aegis_of_the_arcane => "Aegis of the Arcane",
            .hamstrung => "Hamstrung",
            .war_anger_aura => "War Anger Aura",
            .guiding_winds_aura => "Guiding Winds Aura",
            .wind_flow => "Wind Flow",
            .arrows_wingshield_blessing => "Arrows Wingshield Blessing",
            .angelic_host_blessing => "Angelic Host Blessing",
            .tie_up_the_horses_blessing => "Tie up the Horses Blessing",
            .wolf_trail_blessing => "Wolf Trail Blessing",
            .blindness => "Blindness",
            .paralysis => "Paralysis",
            .helping_hand => "Helping Hand",
            .empower => "Empower",
            .water_shield => "Water Shield",
            .flesh_shield_aura => "Flesh Shield Aura",
            .triumphant_roar => "Triumphant Roar",
        };
    }

    /// Spit Ball's candidates (POSSIBLE_DEBUFFS_TO_FACTIONS, spit_ball_ability.ts), in roll order.
    pub const SPIT_BALL = [_]SpellId{ .curse, .sadness, .quagmire, .weakening_beam, .weakness, .rangebane, .cowardice };

    /// One of Spit Ball's seven debuffs.
    pub inline fn isSpitBall(self: SpellId) bool {
        return @backingInt(self) >= @backingInt(SpellId.curse) and @backingInt(self) <= @backingInt(SpellId.cowardice);
    }

    /// A batch-6a buff row adjustBaseStats reads (the four blessings, Wind Flow, the Guiding Winds row).
    pub inline fn isBatch6Stat(self: SpellId) bool {
        return switch (self) {
            .arrows_wingshield_blessing, .angelic_host_blessing, .tie_up_the_horses_blessing, .wolf_trail_blessing, .wind_flow, .guiding_winds_aura => true,
            else => false,
        };
    }

    /// An augment buff (UnitsHolder.applyAugments).
    pub inline fn isAugment(self: SpellId) bool {
        return @backingInt(self) >= @backingInt(SpellId.armor_augment) and @backingInt(self) <= @backingInt(SpellId.empower_augment);
    }

    pub fn fromName(n: []const u8) ?SpellId {
        inline for (@typeInfo(SpellId).@"enum".field_values) |f_value| {
            const id: SpellId = @fromBackingInt(@intCast(f_value));
            if (std.mem.eql(u8, n, id.name())) return id;
        }
        return null;
    }
};

/// Lap counts that `minusLap` never decrements: aura buffs (Number.MAX_SAFE_INTEGER) and whole-fight ones
/// (NUMBER_OF_LAPS_TOTAL = 12 + 4 - 1, src/constants.ts).
pub const LAPS_AURA: f64 = 9007199254740991;
pub const NUMBER_OF_LAPS_TOTAL: f64 = 15;

/// One applied buff/debuff/effect. TypeScript keeps the object (AppliedSpell / Effect) and the parallel
/// `applied_*` display arrays. They agree while a name sits once in a list; only a Magic Reflection mirror of a Spit
/// Ball debuff appends a second debuff row of a name (applyDebuff never checks), and then every live object row of the
/// name ticks every display entry of it in Unit.minusLap, so a row's display laps (`laps - lag`) fall faster than its
/// object laps (`laps`, which govern expiry).
pub const AppliedSpell = struct {
    id: SpellId,
    /// firstSpellProperty / secondSpellProperty: an aura row's source cell (the emitter's base cell, buff or debuff
    /// rows), the Sniper Augment's base-attack and shot-distance percentages (27 and 70 at level 3), else -1
    /// (undefined). Rows that store their power there (the census blessings, Miner) keep it as the row's power.
    src_x: i8 = -1,
    src_y: i8 = -1,
    laps: f64,
    power: f64 = 0,
    /// Object laps minus display laps (applied_*_laps): 0 except on duplicate debuff rows (see above).
    lag: i16 = 0,

    /// The display laps (the digest's `*_laps` columns).
    pub inline fn shownLaps(self: AppliedSpell) f64 {
        return if (self.lag == 0) self.laps else self.laps - @as(f64, @floatFromInt(self.lag));
    }
};

/// A unit's buff list (the widest of the three).
pub const SpellList = SpellListN(MAX_SPELLS);

/// An ordered list of applied buffs, debuffs or effects with room for `cap` entries. A push past the capacity is
/// dropped (it would show as a digest mismatch, never as a write past the list).
pub fn SpellListN(comptime cap: u8) type {
    return struct {
        items: [cap]AppliedSpell = undefined,
        /// The ids held (bit `@intFromEnum(id)`): a lookup of an absent name, the common case, is one test, not a scan.
        /// Every write to `items` or `len` goes through these methods (`truncate` for a rewrite in place).
        ids: u128 = 0,
        len: u8 = 0,

        pub const capacity = cap;
        const Self = @This();

        comptime {
            std.debug.assert(@typeInfo(SpellId).@"enum".field_names.len <= 128);
        }

        inline fn bit(id: SpellId) u128 {
            return @as(u128, 1) << @as(u7, @intCast(@backingInt(id)));
        }
        pub inline fn holds(self: *const Self, id: SpellId) bool {
            // Safe builds (the tests) check the mask against the entries at every lookup.
            if (std.debug.runtime_safety) std.debug.assert(self.ids == self.held());
            return self.ids & bit(id) != 0;
        }
        fn held(self: *const Self) u128 {
            var m: u128 = 0;
            for (self.items[0..self.len]) |s| m |= bit(s.id);
            return m;
        }
        // The lookups inline their mask test (a constant bit at a call naming the id) and scan out of line.
        pub inline fn find(self: *const Self, id: SpellId) ?usize {
            if (!self.holds(id)) return null;
            return self.scan(id);
        }
        /// The first entry's power (`getBuff(name)?.getPower()`, `getEffect(name)?.getPower()`).
        pub inline fn power(self: *const Self, id: SpellId) ?f64 {
            if (!self.holds(id)) return null;
            return self.items[self.scan(id) orelse return null].power;
        }
        /// The first entry of that name (`getBuff(name)`, `getEffect(name)`).
        pub inline fn get(self: *const Self, id: SpellId) ?*const AppliedSpell {
            if (!self.holds(id)) return null;
            return &self.items[self.scan(id) orelse return null];
        }
        fn scan(self: *const Self, id: SpellId) ?usize {
            for (self.items[0..self.len], 0..) |s, i| if (s.id == id) return i;
            return null;
        }
        pub fn removeAt(self: *Self, i: usize) void {
            const gone = self.items[i].id;
            var j = i;
            while (j + 1 < self.len) : (j += 1) self.items[j] = self.items[j + 1];
            self.len -= 1;
            for (self.items[0..self.len]) |s| if (s.id == gone) return;
            self.ids &= ~bit(gone);
        }
        pub fn push(self: *Self, s: AppliedSpell) void {
            if (self.len >= cap) return;
            self.items[self.len] = s;
            self.len += 1;
            self.ids |= bit(s.id);
        }
        /// Keeps the first `n` entries after a rewrite of `items[0..n]` in place.
        pub fn truncate(self: *Self, n: u8) void {
            self.len = n;
            self.ids = self.held();
        }
        /// Unit.applyEffect / applyAuraEffect: a re-application deletes the old entry and appends at the end.
        pub fn replace(self: *Self, s: AppliedSpell) void {
            self.delete(s.id);
            self.push(s);
        }
        /// deleteBuff / deleteDebuff / deleteEffect: every entry of that name, keeping the order of the rest.
        pub fn delete(self: *Self, id: SpellId) void {
            if (!self.holds(id)) return;
            var i: usize = self.len;
            while (i > 0) {
                i -= 1;
                if (self.items[i].id == id) self.removeAt(i);
            }
        }
    };
}

// =====================================================================================================================
// Abilities (src/abilities/ability_properties.ts, the creature configs in src/configuration)
// =====================================================================================================================

/// Active abilities per unit: three native ones plus what Predatory Assimilation steals (8 seen on one Queen).
/// 12: Predatory Assimilation thieves keep collecting cards; 11 reached 5 times in 200 production-like battles (10: 104,
/// 9: 658; server-35's census, 2026-11-26), never 12. An overflow still refuses the rollout.
pub const MAX_ABILITIES = 12;
/// Abilities a unit can lose to Predatory Assimilation (props.stolen_abilities).
pub const MAX_STOLEN = 6;
pub const AbilityMask = u128;

/// The abilities the port implements. A recorded unit carrying any other ability is refused at load.
pub const AbilityId = enum(u8) {
    luck_blessing,
    lucky_strike,
    shatter_armor,
    rapid_charge,
    double_punch,
    sharpened_weapons_blessing,
    shadow_touch,
    small_specie,
    heavy_armor,
    dulling_defense,
    penetrating_bite,
    backstab,
    dodge,
    // batch 2
    venom_cloud_aura,
    wardguard,
    aggr,
    skewer_strike,
    bitter_experience,
    absorb_penalties_aura,
    pegasus_might_aura,
    pegasus_light,
    lightning_spin,
    devour_essence,
    ember_covenant_blessing,
    earth_element,
    vine_throw,
    in_its_own_world,
    // batch 3
    handyman,
    chakram,
    rallying_volley_blessing,
    web_aura,
    infest,
    predatory_assimilation,
    stun,
    arcane_ward_blessing,
    madness,
    blind_fury,
    miner,
    magic_shield,
    borrowed_grace,
    absolving_arrow,
    // spells (wave 1): the casters' spellbook cards (INFO, power type SPELLBOOK: read only by Predatory Assimilation,
    // which moves the card's remaining charges), the Magic Dragon's rebound and the Satyr's stack blessing
    book_of_healing,
    basic_tome_of_battle_magic,
    forest_spellbook,
    tome_of_elements,
    magic_reflection,
    sylvan_focus_blessing,
    // spells (wave 2): the casters' spellbook cards
    book_of_chaos,
    blacksmith_tools,
    enchants,
    tome_of_might,
    /// Craft's grants (permanent ordinary cards): the second attacks (Double Punch's and Double Shot's configs) and the
    /// frozen weapons (Stun's mechanism at power 30 with the Freeze effect).
    crafted_double_punch,
    crafted_double_shot,
    crafted_frozen_sword,
    crafted_frozen_bow,
    // batch 4
    /// The mindless pin: the unit plays v0.1 whatever its seat (no engine reader).
    ai_driven,
    deep_wounds_level_0,
    deep_wounds_level_1,
    deep_wounds_level_2,
    deep_wounds_level_3,
    boar_saliva,
    range_null_field_aura,
    sky_runner,
    disguise_aura,
    warding_mane_blessing,
    terrifying_gaze,
    unyielding_power,
    /// Castable: one ":Battle Roar" charge, a mass cast on every ally.
    battle_roar,
    /// Castable and giftable: the regeneration at activation, and the ":Wild Regeneration" charge that gives it away.
    wild_regeneration,
    // batch 5: the shooters and throwers
    /// Arbalester: no distance bands (divisor 1); setPosition rewrites shot_distance from the position it leaves.
    sniper,
    /// Arbalester: range_shots capped at floor(maxRangeShots * stack power / 5) + the Rallying Volley arrows.
    limited_supply,
    /// Elf: a second single-target shot after the counter-shot and the switch.
    double_shot,
    /// Medusa: range_shots_mod 99 and shots that cost nothing; a melee thief shoots from 6.5.
    endless_quiver,
    /// Medusa (MIND): a share of the hit's damage in whole creatures, and a petrify roll.
    petrifying_gaze,
    /// Beholder: up to seven random debuffs per landed shot.
    spit_ball,
    /// Cyclops: a stack-powered splash on the 3x3 around the cell the ray entered; rays pass stones.
    large_caliber,
    /// Tsar Cannon: Madness's morale lock, MIND, poison and heal immunity, x1.5 from physical AOE and STATUS cards.
    mechanism,
    /// Tsar Cannon: no MELEE attack type, no melee strike or response.
    no_melee,
    /// Tsar Cannon: every enemy on the line to the field edge, no counter-shot either way.
    through_shot,
    /// Gargantuan: a second splash (Area Throw's multiplier) after the counter-shot and the switch.
    double_throw,
    /// Gargantuan: the flat splash, and the cell-aimed area_throw_attack.
    area_throw,
    /// Centaur: the target's armor x (1 - multiplier) in every damage band the holder rolls.
    piercing_spear,
    /// Centaur: max hp x (1 + multiplier) at every refresh.
    boost_health,
    // batch 6a
    /// Dryad: a buff aura on allied RANGE creatures (their shot distance).
    guiding_winds_aura,
    /// Dryad: the Hamstrung rider of its shot and its melee blow (flyers only).
    hamstring,
    /// Valkyrie: a debuff aura on enemy melee units, and the holder's attack mod from the enemies around it.
    war_anger_aura,
    /// Valkyrie: castable, one ":Wind Flow" charge (the ALL_FLYING mass cast).
    wind_flow,
    /// Angel: castable, one ":Resurrection" charge shared by the on-death self-revive and the cast.
    resurrection,
    /// Angel: census blessings (range armor; flyers' attack, armor and steps).
    arrows_wingshield_blessing,
    angelic_host_blessing,
    /// Champion: a census blessing on walkers (steps), luck-dependent and an early-luck-pass trigger.
    tie_up_the_horses_blessing,
    /// Champion: + count per travelled cell on the initial base attack and armor.
    crusade,
    /// Wolf Rider: a census blessing (steps).
    wolf_trail_blessing,
    /// Unicorn: the reply is never spent.
    one_in_the_field,
    /// Unicorn (MIND): the Blindness rider of its blow and response.
    blindness,
    /// Mantis (STATUS): the Paralysis rider of its blow and response.
    paralysis,
    /// Nightmare: the spellbook card (Fire Wall, Empower).
    book_of_nightmares,
    /// Nightmare (DISABLE_HOURGLASS): while a living holder has it active, no unit may wait.
    time_denial,
    // batch 6b
    /// Mermaid: the physical pair (Fire strikers x1.5 on it, its hits x1.5 on Fire), WATER spells 0, FIRE x1.5; its own
    /// hits pass an Ember Covenant ring.
    water_element,
    /// Mermaid: seeds the one-per-battle Water Shield buff (the row absorbs; the card only seeds it).
    water_shield,
    /// Efreet, Black Dragon: the physical pair with Water, FIRE spells 0; Fire Breath's stop, Fire Shield's skip, Water
    /// Shield's pass.
    fire_element,
    /// Efreet: canTraverseLava (lands on lava) and the Made of Fire buff after a lava route.
    made_of_fire,
    /// Efreet (stack-powered REFLECT): a FIRE share of every melee hit landed on its holder back onto the striker.
    fire_shield,
    /// Black Dragon: magic_resist_mod 100 (every spell gate, the magic damage of the breath, shield and chain).
    enchanted_skin,
    /// Black Dragon (stack-powered): one extra physical roll per unit in the band behind the target, as FIRE damage.
    fire_breath,
    /// Abomination: a volley read off its holder costs two arrows (projectShotCost).
    dense_flesh,
    /// Abomination: the Flesh Shield aura (ABSORB_DAMAGE): a covered ally's physical hits are partly redirected to it.
    flesh_shield_aura,
    /// Thunderbird: the physical pair with Earth, AIR spells 0, EARTH x1.5; it earths a Chain Lightning.
    wind_element,
    /// Thunderbird (stack-powered MAGIC_DAMAGE): the AIR chain off its landed blow and response.
    chain_lightning,
    /// Harpy: castable, one ":Castling" charge (swap with an enemy of the same footprint within movement range).
    castling,
    triumphant_roar,

    pub fn name(self: AbilityId) []const u8 {
        return switch (self) {
            .luck_blessing => "Luck Blessing",
            .lucky_strike => "Lucky Strike",
            .shatter_armor => "Shatter Armor",
            .rapid_charge => "Rapid Charge",
            .double_punch => "Double Punch",
            .sharpened_weapons_blessing => "Sharpened Weapons Blessing",
            .shadow_touch => "Shadow Touch",
            .small_specie => "Small Specie",
            .heavy_armor => "Heavy Armor",
            .dulling_defense => "Dulling Defense",
            .penetrating_bite => "Penetrating Bite",
            .backstab => "Backstab",
            .dodge => "Dodge",
            .venom_cloud_aura => "Venom Cloud Aura",
            .wardguard => "Wardguard",
            .aggr => "Aggr",
            .skewer_strike => "Skewer Strike",
            .bitter_experience => "Bitter Experience",
            .absorb_penalties_aura => "Absorb Penalties Aura",
            .pegasus_might_aura => "Pegasus Might Aura",
            .pegasus_light => "Pegasus Light",
            .lightning_spin => "Lightning Spin",
            .devour_essence => "Devour Essence",
            .ember_covenant_blessing => "Ember Covenant Blessing",
            .earth_element => "Earth Element",
            .vine_throw => "Vine Throw",
            .in_its_own_world => "In Its Own World",
            .handyman => "Handyman",
            .chakram => "Chakram",
            .rallying_volley_blessing => "Rallying Volley Blessing",
            .web_aura => "Web Aura",
            .infest => "Infest",
            .predatory_assimilation => "Predatory Assimilation",
            .stun => "Stun",
            .arcane_ward_blessing => "Arcane Ward Blessing",
            .madness => "Madness",
            .blind_fury => "Blind Fury",
            .miner => "Miner",
            .magic_shield => "Magic Shield",
            .borrowed_grace => "Borrowed Grace",
            .absolving_arrow => "Absolving Arrow",
            .book_of_healing => "Book of Healing",
            .basic_tome_of_battle_magic => "Basic Tome of Battle Magic",
            .forest_spellbook => "Forest Spellbook",
            .tome_of_elements => "Tome of Elements",
            .book_of_chaos => "Book of Chaos",
            .blacksmith_tools => "Blacksmith Tools",
            .enchants => "Enchants",
            .tome_of_might => "Tome of Might",
            .crafted_double_punch => "Crafted Double Punch",
            .crafted_double_shot => "Crafted Double Shot",
            .crafted_frozen_sword => "Crafted Frozen Sword",
            .crafted_frozen_bow => "Crafted Frozen Bow",
            .magic_reflection => "Magic Reflection",
            .sylvan_focus_blessing => "Sylvan Focus Blessing",
            .ai_driven => "AI Driven",
            .deep_wounds_level_0 => "Deep Wounds Level 0",
            .deep_wounds_level_1 => "Deep Wounds Level 1",
            .deep_wounds_level_2 => "Deep Wounds Level 2",
            .deep_wounds_level_3 => "Deep Wounds Level 3",
            .boar_saliva => "Boar Saliva",
            .range_null_field_aura => "Range Null Field Aura",
            .sky_runner => "Sky Runner",
            .disguise_aura => "Disguise Aura",
            .warding_mane_blessing => "Warding Mane Blessing",
            .terrifying_gaze => "Terrifying Gaze",
            .unyielding_power => "Unyielding Power",
            .battle_roar => "Battle Roar",
            .wild_regeneration => "Wild Regeneration",
            .sniper => "Sniper",
            .limited_supply => "Limited Supply",
            .double_shot => "Double Shot",
            .endless_quiver => "Endless Quiver",
            .petrifying_gaze => "Petrifying Gaze",
            .spit_ball => "Spit Ball",
            .large_caliber => "Large Caliber",
            .mechanism => "Mechanism",
            .no_melee => "No Melee",
            .through_shot => "Through Shot",
            .double_throw => "Double Throw",
            .area_throw => "Area Throw",
            .piercing_spear => "Piercing Spear",
            .boost_health => "Boost Health",
            .guiding_winds_aura => "Guiding Winds Aura",
            .hamstring => "Hamstring",
            .war_anger_aura => "War Anger Aura",
            .wind_flow => "Wind Flow",
            .resurrection => "Resurrection",
            .arrows_wingshield_blessing => "Arrows Wingshield Blessing",
            .angelic_host_blessing => "Angelic Host Blessing",
            .tie_up_the_horses_blessing => "Tie up the Horses Blessing",
            .crusade => "Crusade",
            .wolf_trail_blessing => "Wolf Trail Blessing",
            .one_in_the_field => "One in the Field",
            .blindness => "Blindness",
            .paralysis => "Paralysis",
            .book_of_nightmares => "Book of Nightmares",
            .time_denial => "Time Denial",
            .water_element => "Water Element",
            .water_shield => "Water Shield",
            .fire_element => "Fire Element",
            .made_of_fire => "Made of Fire",
            .fire_shield => "Fire Shield",
            .enchanted_skin => "Enchanted Skin",
            .fire_breath => "Fire Breath",
            .dense_flesh => "Dense Flesh",
            .flesh_shield_aura => "Flesh Shield Aura",
            .wind_element => "Wind Element",
            .chain_lightning => "Chain Lightning",
            .castling => "Castling",
            .triumphant_roar => "Triumphant Roar",
        };
    }

    /// A SPELLBOOK card (unit.ts SPELLBOOK_SPELL_NAMES): whether it owns the charges of `spell`.
    pub fn ownsSpell(self: AbilityId, spell: CastSpell) bool {
        return switch (self) {
            .book_of_healing => spell == .heal or spell == .blessing or spell == .spiritual_armor or spell == .mass_heal,
            .forest_spellbook => spell == .summon_wolves or spell == .courage or spell == .helping_hand,
            .basic_tome_of_battle_magic => spell == .fire_strike or spell == .meteorite,
            .tome_of_elements => spell == .lightning_strike or spell == .ring_of_fire or spell == .meteor_shower or spell == .whirlpool,
            .book_of_chaos => spell == .fireball or spell == .fireforged_sword or spell == .misfortune or spell == .smoke,
            .blacksmith_tools => spell == .craft,
            .enchants => spell == .armor_rune or spell == .weapon_rune,
            .tome_of_might => spell == .riot or spell == .magic_mirror or spell == .mass_riot or spell == .mass_magic_mirror,
            .book_of_nightmares => spell == .fire_wall or spell == .empower,
            else => false,
        };
    }

    pub inline fn isSpellbook(self: AbilityId) bool {
        return switch (self) {
            .book_of_healing, .basic_tome_of_battle_magic, .forest_spellbook, .tome_of_elements, .book_of_chaos, .blacksmith_tools, .enchants, .tome_of_might, .book_of_nightmares => true,
            else => false,
        };
    }

    /// The spell a castable ability carries (`can_be_cast`, makeAbility's System spell): Vine Throw, Battle Roar, Wild
    /// Regeneration, Wind Flow and Resurrection in scope.
    pub inline fn castable(self: AbilityId) ?CastSpell {
        return switch (self) {
            .vine_throw => .vine_throw,
            .battle_roar => .battle_roar,
            .wild_regeneration => .wild_regeneration,
            .wind_flow => .wind_flow,
            .resurrection => .resurrection,
            .castling => .castling,
            else => null,
        };
    }

    /// DEEP_WOUNDS_ABILITY_NAMES (deep_wounds_ability.ts), the order processDeepWoundsAbility sums the cards in.
    pub const DEEP_WOUNDS = [_]AbilityId{ .deep_wounds_level_0, .deep_wounds_level_1, .deep_wounds_level_2, .deep_wounds_level_3 };
    pub const DEEP_WOUNDS_MASK: AbilityMask = blk: {
        var m: AbilityMask = 0;
        for (DEEP_WOUNDS) |id| m |= id.bit();
        break :blk m;
    };

    pub fn fromName(n: []const u8) ?AbilityId {
        inline for (@typeInfo(AbilityId).@"enum".field_values) |f_value| {
            const id: AbilityId = @fromBackingInt(@intCast(f_value));
            if (std.mem.eql(u8, n, id.name())) return id;
        }
        return null;
    }

    pub inline fn bit(self: AbilityId) AbilityMask {
        return @as(AbilityMask, 1) << @as(u7, @intCast(@backingInt(self)));
    }

    /// The batch-5 cards (the shooters' and throwers').
    pub const BATCH5_MASK: AbilityMask = blk: {
        var m: AbilityMask = 0;
        for ([_]AbilityId{ .sniper, .limited_supply, .double_shot, .endless_quiver, .petrifying_gaze, .spit_ball, .large_caliber, .mechanism, .no_melee, .through_shot, .double_throw, .area_throw, .piercing_spear, .boost_health }) |id| m |= id.bit();
        break :blk m;
    };

    /// The batch-6a cards (Dryad, Valkyrie, Angel, Champion, Wolf Rider, Unicorn, Mantis; Rapid Charge is batch 1's).
    pub const BATCH6A_MASK: AbilityMask = blk: {
        var m: AbilityMask = 0;
        for ([_]AbilityId{ .guiding_winds_aura, .hamstring, .war_anger_aura, .wind_flow, .resurrection, .arrows_wingshield_blessing, .angelic_host_blessing, .tie_up_the_horses_blessing, .crusade, .wolf_trail_blessing, .one_in_the_field, .blindness, .paralysis }) |id| m |= id.bit();
        break :blk m;
    };

    /// The batch-6b cards (Harpy's Castling, Mermaid, Efreet, Black Dragon, Abomination, Thunderbird; Shadow Touch is
    /// batch 1's).
    pub const BATCH6B_MASK: AbilityMask = blk: {
        var m: AbilityMask = 0;
        for ([_]AbilityId{ .water_element, .water_shield, .fire_element, .made_of_fire, .fire_shield, .enchanted_skin, .fire_breath, .dense_flesh, .flesh_shield_aura, .wind_element, .chain_lightning, .castling }) |id| m |= id.bit();
        break :blk m;
    };
};

// =====================================================================================================================
// Spells (src/spells: spells.json via getSpellConfig, Spell, the unit's spellbook)
// =====================================================================================================================

/// The spells the port casts (wave 1). A book entry of any other spell is refused at load, so a cast naming another
/// spell is necessarily `spell_not_found` (NO_SPELL in an action).
pub const CastSpell = enum(u8) {
    heal,
    blessing,
    lightning_strike,
    fire_strike,
    meteor_shower,
    meteorite,
    summon_wolves,
    vine_throw,
    ring_of_fire,
    // batch 4: castable abilities
    battle_roar,
    wild_regeneration,
    // wave 2b: the Wandering Mage's Book of Chaos
    fireball,
    fireforged_sword,
    misfortune,
    smoke,
    // batch 6a: castable abilities
    wind_flow,
    resurrection,
    // wave 2b: the Blacksmith's Blacksmith Tools and Enchants
    craft,
    armor_rune,
    weapon_rune,
    // wave 2a: the Healer's Book of Healing
    spiritual_armor,
    mass_heal,
    // wave 2a: the Magic Dragon's Tome of Elements
    whirlpool,
    // wave 2a: the Ogre Mage's Tome of Might
    riot,
    magic_mirror,
    mass_riot,
    mass_magic_mirror,
    // wave 2a: the Satyr's Forest Spellbook
    courage,
    helping_hand,
    // wave 2a: the Nightmare's Book of Nightmares
    fire_wall,
    empower,
    // batch 6b: the Harpy's castable swap
    castling,

    pub fn name(self: CastSpell) []const u8 {
        return switch (self) {
            .heal => "Heal",
            .blessing => "Blessing",
            .lightning_strike => "Lightning Strike",
            .fire_strike => "Fire Strike",
            .meteor_shower => "Meteor Shower",
            .meteorite => "Meteorite",
            .summon_wolves => "Summon Wolves",
            .vine_throw => "Vine Throw",
            .ring_of_fire => "Ring of Fire",
            .battle_roar => "Battle Roar",
            .wild_regeneration => "Wild Regeneration",
            .fireball => "Fireball",
            .fireforged_sword => "Fireforged Sword",
            .misfortune => "Misfortune",
            .smoke => "Smoke",
            .wind_flow => "Wind Flow",
            .resurrection => "Resurrection",
            .craft => "Craft",
            .armor_rune => "Armor Rune",
            .weapon_rune => "Weapon Rune",
            .spiritual_armor => "Spiritual Armor",
            .mass_heal => "Mass Heal",
            .whirlpool => "Whirlpool",
            .riot => "Riot",
            .magic_mirror => "Magic Mirror",
            .mass_riot => "Mass Riot",
            .mass_magic_mirror => "Mass Magic Mirror",
            .courage => "Courage",
            .helping_hand => "Helping Hand",
            .fire_wall => "Fire Wall",
            .empower => "Empower",
            .castling => "Castling",
        };
    }

    pub fn fromName(n: []const u8) ?CastSpell {
        inline for (@typeInfo(CastSpell).@"enum".field_values) |f_value| {
            const id: CastSpell = @fromBackingInt(@intCast(f_value));
            if (std.mem.eql(u8, n, id.name())) return id;
        }
        return null;
    }

    /// The buff or debuff of the same name a target can carry (canCastSpell's notAlreadyApplied), if any in scope.
    pub fn applied(self: CastSpell) ?SpellId {
        return switch (self) {
            .blessing => .blessing,
            .vine_throw => .vine_throw,
            .battle_roar => .battle_roar,
            .fireforged_sword => .fireforged_sword,
            .misfortune => .misfortune,
            .wind_flow => .wind_flow,
            .armor_rune => .armor_rune,
            .weapon_rune => .weapon_rune,
            .spiritual_armor => .spiritual_armor,
            .whirlpool => .whirlpool,
            .riot => .riot,
            .magic_mirror => .magic_mirror,
            .mass_riot => .mass_riot,
            .mass_magic_mirror => .mass_magic_mirror,
            .courage => .courage,
            .helping_hand => .helping_hand,
            .empower => .empower,
            else => null,
        };
    }

    /// The ability a giftable spell hands over (handleMagicAttack's giftable HEAL branch: the spell's own name).
    pub fn gifted(self: CastSpell) ?AbilityId {
        return if (self == .wild_regeneration) .wild_regeneration else null;
    }
};

pub const N_CAST_SPELLS = @typeInfo(CastSpell).@"enum".field_names.len;
/// A cast or book entry naming a spell outside CastSpell.
pub const NO_SPELL: u8 = 0xff;

/// SpellTargetType, SpellPowerType, SpellMultiplierType and SpellElement (src/spells/spell_properties.ts).
pub const SpellTarget = struct {
    pub const FREE_CELL: u8 = 1;
    pub const ANY_ALLY: u8 = 2;
    pub const RANDOM_CLOSE_TO_CASTER: u8 = 3;
    pub const ALL_ALLIES: u8 = 4;
    pub const ALL_ENEMIES: u8 = 5;
    pub const ANY_ENEMY: u8 = 6;
    pub const ALL_FLYING: u8 = 8;
    pub const ENEMY_WITHIN_MOVEMENT_RANGE: u8 = 9;
    pub const ALLIES_AREA: u8 = 11;
};
pub const SpellPower = struct {
    pub const COMMON: u8 = 1;
    pub const MIND: u8 = 2;
    pub const HEAL: u8 = 3;
    pub const POSITION_CHANGE: u8 = 4;
    pub const RESURRECT: u8 = 5;
};
pub const SpellMultiplier = struct {
    pub const NO_MULTIPLIER: u8 = 1;
    /// The mass buff's power is the caster's creatures alive (Battle Roar).
    pub const UNIT_AMOUNT: u8 = 2;
    pub const UNIT_AMOUNT_POWER: u8 = 3;
    pub const UNIT_AMOUNT_DAMAGE: u8 = 6;
};
pub const Element = struct {
    pub const NONE: u8 = 0;
    pub const FIRE: u8 = 1;
    pub const WATER: u8 = 2;
    pub const AIR: u8 = 3;
    pub const EARTH: u8 = 4;
    /// No element argument at all (a creature's hit): Unit.applyDamage's `damageElement` undefined.
    pub const UNSET: u8 = 0xff;
};

/// One spell's configuration (getSpellConfig(faction, name): recorded in `init.spellConfigs`, or the export's Spell
/// objects' spellProperties). Every number the cast reads comes from here.
pub const SpellConfig = struct {
    power: f64 = 0,
    laps: f64 = 0,
    min_stack_power: f64 = 0,
    target: u8 = 0,
    power_type: u8 = 0,
    multiplier: u8 = 0,
    element: u8 = 0,
    is_buff: bool = false,
    self_cast: bool = false,
    /// conflicts_with names in scope (a SpellId a target can carry); names outside the port can never be carried.
    conflict: ?SpellId = null,
    /// is_giftable / maximum_gift_level: a HEAL spell that hands its ability to an ally of at most that level.
    is_giftable: bool = false,
    max_gift_level: f64 = 0,
    loaded: bool = false,
};

/// One Spit Ball debuff's config: laps, power and whether its power type is MIND.
pub const SpitConfig = struct {
    laps: f64 = 0,
    power: f64 = 0,
    mind: bool = false,
    loaded: bool = false,
};

/// One raw spell entry (unitProperties.spells "<Faction>:<Name>"): the spell and its faction prefix.
pub const BookEntry = struct {
    spell: u8,
    prefix: u8,

    /// The prefix codes: an empty faction (":Vine Throw", a castable ability), "System:", then the factions.
    pub const NO_FACTION: u8 = 0;
    pub const SYSTEM: u8 = 1;
    pub const PREFIXES = [_][]const u8{ "", "System", "Life", "Nature", "Chaos", "Might" };

    /// normalizeSpellEntry: "System:X" is ":X" (parseSpellData keys and the castable-entry checks).
    pub inline fn normalized(self: BookEntry) u8 {
        return if (self.prefix == SYSTEM) NO_FACTION else self.prefix;
    }
};

/// One parsed Spell (Unit.getSpells(), parseSpells): one per distinct normalized entry in first-occurrence order, with
/// its remaining charges. A spent Spell stays (amount 0) until the next re-parse.
pub const BookSpell = struct {
    spell: u8,
    prefix: u8,
    amount: u8,
};

/// Raw entries a unit can hold (Healer's Heal x4 + Blessing x2 is the largest wave-1 book; a Queen may steal two).
/// 24: a Queen that steals castable cards takes their book entries (Predatory Assimilation); up to 19 seen on 200
/// production-like battles (server-35's capacity census, 2026-11-26), so 24 leaves margin. An overflow still refuses.
pub const MAX_BOOK = 24;
/// 10: up to 8 distinct spells seen on a thief's parsed book (same census).
pub const MAX_BOOK_SPELLS = 10;

/// One vined cell (src/spells/vines.ts Vine): laps remaining and the thrower's team.
pub const Vine = struct {
    x: u8,
    y: u8,
    laps: i16,
    team: u8,
};

/// FightProperties.vines: one entry per cell in Map insertion order (a re-throw replaces the entry in place).
pub const MAX_VINES = 96;

/// One smoked cell (src/spells/smoke_clouds.ts SmokeCloud): laps remaining. The cloud is neutral (no team).
pub const Smoke = struct {
    x: u8,
    y: u8,
    laps: i16,
};

/// FightProperties.smokeClouds: one entry per cell in Map insertion order (a re-smoke resets the laps in place).
pub const MAX_SMOKE = 96;

/// One burning cell (src/spells/fire_walls.ts FireWall): laps remaining and the burn share it was lit with, in tenths
/// of a percent (fireWallBurnPercentage rounds to one decimal: share = pct10 / 10, exactly).
pub const FireWall = struct {
    x: u8,
    y: u8,
    laps: i16,
    pct10: u16,
};

/// FightProperties.fireWalls: one entry per cell in Map insertion order (a re-cast resets laps and share in place).
pub const MAX_FIRE = 64;

pub const MAX_AURA_DEFS = 8;
/// Aura effects one unit emits: its own, plus the ones it stole (a Queen: Web and two stolen ones seen).
pub const MAX_UNIT_AURAS = 4;

/// One aura effect (aura_effects.json, recorded in `init.auraEffectConfigs`): the buff row it grants on its
/// recipients ("<effect> Aura") and its configured range, default power, recipient side and power type.
pub const AuraDef = struct {
    buff: SpellId,
    range: f64,
    power: f64,
    is_buff: bool,
    power_type: u8,
};

/// AbilityPowerType values the ported formulas branch on (src/abilities/ability_properties.ts).
pub const PowerType = struct {
    pub const TOTAL_DAMAGE_PERCENTAGE: u8 = 1;
    /// Endless Quiver: projectShotCost reads it (a holder's volleys cost no arrow).
    pub const UNLIMITED_SUPPLIES: u8 = 4;
    pub const ADDITIONAL_DAMAGE_PERCENTAGE: u8 = 2;
    pub const MAGIC_RESIST_100: u8 = 6;
    pub const APPLY_EFFECT: u8 = 7;
    pub const IGNORE_ARMOR: u8 = 8;
    pub const BOOST_HEALTH: u8 = 13;
    pub const ADDITIONAL_MELEE_DAMAGE_PERCENTAGE: u8 = 16;
    pub const ADDITIONAL_RANGE_ARMOR_PERCENTAGE: u8 = 19;
    pub const MAGIC_RESIST_50: u8 = 21;
    pub const ABSORB_DEBUFF: u8 = 25;
    pub const KILL_RANDOM_AMOUNT: u8 = 27;
    pub const MAGIC_RESIST_25: u8 = 28;
    pub const ADDITIONAL_STEPS: u8 = 29;
    pub const STEAL_ARMOR_ON_HIT: u8 = 35;
    pub const MAGIC_DAMAGE: u8 = 41;
    pub const ADDITIONAL_BASE_ATTACK_AND_ARMOR: u8 = 32;
    pub const POISON_ON_HIT: u8 = 56;
    /// The Web aura (Arachna Queen): it lands only on flyers and carries no power.
    pub const DISABLE_FLY_MOVEMENT: u8 = 51;
    pub const GAIN_ATTACK_AND_ARMOR_EACH_STEP: u8 = 44;
    pub const REDUCE_BASE_ATTACK_UPON_MELEE_ATTACK: u8 = 47;
    /// The Range Null Field aura (Griffin): it lands only on RANGE creatures and carries no power.
    pub const DISABLE_RANGE_ATTACK: u8 = 17;
    /// The Disguise aura (White Tiger): it lands only on its holders and carries no power.
    pub const UNTARGETABLE: u8 = 46;
    /// The Guiding Winds aura (Dryad): allied RANGE creatures shoot power% of their initial distance further.
    pub const ADDITIONAL_SHOT_DISTANCE_PERCENTAGE: u8 = 65;
    /// Dense Flesh (Abomination): a volley read off its holder costs `power` arrows.
    pub const SHOTS_COST: u8 = 49;
    /// The Flesh Shield aura (Abomination): min(100, max(0, power / 5 * stack power + luck + ability power)) % of a
    /// covered ally's physical hit is redirected to the emitter.
    pub const ABSORB_DAMAGE: u8 = 50;
};

/// AbilityType values the ported processors branch on.
pub const AbilityKind = struct {
    /// A STATUS card (Stun, Shatter Armor): x1.5 on a Mechanism target.
    pub const STATUS: u8 = 7;
    /// A MIND ability (Aggr, Boar Saliva, Terrifying Gaze, Petrifying Gaze): Madness and Mechanism resist its effect.
    pub const MIND: u8 = 13;
};

/// One configured ability (getAbilityConfig(name)), plus the default of the effect it applies, if any (effects.json
/// laps and powers are small integers, so f32 holds them exactly).
pub const Ability = struct {
    power: f64,
    effect_laps: f32 = 0,
    effect_power: f32 = 0,
    id: AbilityId,
    power_type: u8,
    ty: u8,
    stack_powered: bool,
    skip_response: bool,
    /// The aura effect it emits (an index into State.aura_defs), or NO_AURA.
    aura: u8 = NO_AURA,
};

pub const NO_AURA: u8 = 0xff;

/// `initialUnitProperties`: the base values every stat refresh recomputes from (recorded `initialProps`; older
/// recordings, made without setup, take them from `props`). In scope `morale` changes (morale moves), `base_attack`
/// (Dulling Defense), `base_armor` and `steps` (Bitter Experience), and `amount_alive` (the Life supply synergy).
pub const BaseStats = struct {
    max_hp: f64,
    luck: f64,
    morale: f64,
    base_armor: f64,
    armor_mod: f64,
    base_attack: f64,
    attack_mod: f64,
    attack_damage_min: f64,
    attack_damage_max: f64,
    steps: f64,
    initiative: f64,
    magic_resist: f64,
    shot_distance: f64,
    amount_alive: f64,
};

/// One team's synergy values (FightProperties.getAdditional*PerTeam and getBreakChancePerTeam): fixed for the whole
/// battle once runMatch's setup block has run (recorded as `init.setup.perTeam`; all 0 without setup).
pub const TeamSetup = struct {
    /// getAdditionalAbilityPowerPerTeam (Might, PLUS_STACK_ABILITIES_POWER): every ability formula of the team.
    ability_power: f64 = 0,
    /// getAdditionalMovementStepsPerTeam (Chaos, MOVEMENT): added to steps_mod.
    movement_steps: f64 = 0,
    /// getAdditionalFlyArmorPerTeam (Nature, PLUS_FLY_ARMOR): % of base armor as armor_mod for flyers.
    fly_armor: f64 = 0,
    /// getAdditionalMoralePerTeam / getAdditionalLuckPerTeam (Life, PLUS_MORALE_AND_LUCK).
    morale: f64 = 0,
    luck: f64 = 0,
    /// getAdditionalSupplyPerTeam (Life, PLUS_SUPPLY_PERCENTAGE): % more creatures at start_fight.
    supply: f64 = 0,
    /// getAdditionalAuraRangePerTeam (Might, PLUS_AURAS_RANGE): added to every aura the team emits.
    aura_range: f64 = 0,
    /// getBreakChancePerTeam (Chaos, BREAK_ON_ATTACK): the striker's chance to Break the unit it hits.
    break_chance: f64 = 0,
    /// FightProperties.getArtifactTier1 / getArtifactTier2 (Tier1Artifact / Tier2Artifact ids, 0 = none).
    artifact_t1: u8 = 0,
    artifact_t2: u8 = 0,
    /// getAugmentPlacementLevel (PlacementAugment LEVEL_1..3 = 0..2): the barrels' zone size (3, 4 or 6).
    placement: u8 = 0,
};

/// ILastFuseSource with the fatal damage (Unit.lastFuseFatalHit): `team` 0 = no source (nothing explodes).
pub const FuseHit = struct {
    damage: f64 = 0,
    team: u8 = 0,
    stack_power: f64 = 0,
    percent: f64 = 0,
};

pub const Unit = struct {
    in_holder: bool,
    /// The unit's per-battle identity (never reused): start units take their start-state index, each summon the next
    /// one (State.next_uid). Recordings and handles name units by uid; slots (indices into State.units) are reused.
    uid: u8 = 0,
    /// The unit id as 16 bytes when it is a canonical lowercase UUID (`uuid_ok`): summon ids hash their summoner's id,
    /// and Chakram breaks bearing ties by id order.
    uuid: [16]u8 = @splat(0),
    uuid_ok: bool = false,
    /// PBTypes.CreatureVals of the unit's creature (recorded `creatureId`; 0 in recordings that predate it).
    creature_id: u16,
    team: u8,
    faction: u8,
    level: u8,
    size: u8,
    fw: u8,
    fh: u8,
    attack_type: u8,
    attack_type_selected: u8,
    movement_type: u8,

    base: Cell,
    pos_x: f64,
    pos_y: f64,
    cells: [4]Cell,
    n_cells: u8,

    max_hp: f64,
    hp: f64,
    steps: f64,
    steps_mod: f64,
    morale: f64,
    luck: f64,
    initiative: f64,
    armor_mod: f64,
    base_armor: f64,
    range_armor: f64,
    base_attack: f64,
    attack_mod: f64,
    attack_damage_min: f64,
    attack_damage_max: f64,
    attack_range: f64,
    range_shots: f64,
    range_shots_mod: f64,
    shot_distance: f64,
    magic_resist: f64,
    magic_resist_mod: f64,
    exp: f64,
    amount_alive: f64,
    amount_died: f64,
    luck_mod: f64,
    attack_multiplier: f64,
    stack_power: f64,

    responded: bool,
    on_hourglass: bool,
    moved_this_turn: bool,

    buffs: SpellList,
    debuffs: SpellListN(MAX_DEBUFFS),
    effects: SpellListN(MAX_EFFECTS),

    init: BaseStats,
    luck_per_turn: f64,
    /// Bit L set = lap L already re-rolled luck (`adjustedBaseStatsLaps`).
    adjusted_laps: u128,
    /// UnitsHolder.distancesToClosestEnemies entry for this unit.
    dist_known: bool,
    dist_closest_enemy: f64,
    name_id: u16,
    /// possibleAttackTypes, in order.
    possible: [4]u8,
    n_possible: u8,
    /// Grid registration (`cellsByUnitId`), in the order the caller supplied it.
    reg: [4]Cell,
    n_reg: u8,

    /// `abilities`, in the order of the unit's configuration, and a bit per AbilityId for quick probes.
    abilities: [MAX_ABILITIES]Ability,
    n_abilities: u8,
    ability_mask: AbilityMask,
    /// The unit's ability names include a LUCK_DEPENDENT_BLESSINGS name (UnitsHolder's early luck pass).
    luck_dependent: bool,
    /// movedRouteCellsThisTurn: the last move's route length, read by Rapid Charge; 0 when not moved.
    moved_route_cells: f64,
    /// unitProperties.target: the unit an Aggr forces this one to attack (-1 = none, the initial "").
    target: i8,
    /// `auraEffects`, in `aura_effects` order: indices into State.aura_defs.
    auras: [MAX_UNIT_AURAS]u8,
    n_auras: u8,
    /// getAdditionalAbilityPowerPerTeam(team): the synergy power every ability formula of this unit adds (the
    /// owner's team at every call site in scope; State.setup[team].ability_power).
    syn_power: f64,
    /// props.rallying_volley_granted: the Rallying Volley arrows already added to range_shots (0 or 2, once per unit).
    rallying_volley_granted: f64 = 0,
    /// props.web_movement_locked: refreshPreTurnState's snapshot at activation (a flyer under a Web Aura row).
    web_locked: bool = false,
    /// props.stolen_abilities: the abilities Predatory Assimilation took from this unit, in order.
    stolen: [MAX_STOLEN]AbilityId = undefined,
    n_stolen: u8 = 0,
    /// unitProperties.spells: one raw entry per remaining charge, in order (useSpell removes the LAST of a name).
    book: [MAX_BOOK]BookEntry = undefined,
    n_book: u8 = 0,
    /// Unit.getSpells(): the parsed book (parseSpells), spent spells included until the next re-parse.
    spells: [MAX_BOOK_SPELLS]BookSpell = undefined,
    n_spells: u8 = 0,
    /// Unit.summoned: created by a summon (Infest, Summon Wolves); the merge target of a Summon Wolves cast.
    summoned: bool = false,
    /// unitProperties.forbidden_target (Terrifying Gaze): the uid of the gazer this unit may not attack or answer
    /// (NO_UID = ""). An id, not a slot: TypeScript keeps it after the gazer dies, until the effect is gone.
    forbidden: u8 = NO_UID,
    /// unitProperties.helping_hand_caster_id / helping_hand_penalty_id (spells/helping_hand.ts): on a Helping Hand target
    /// or a Borrowed Grace thief, the uids of the caster and of the unit holding the penalty row (NO_UID = absent).
    hh_caster: u8 = NO_UID,
    hh_penalty: u8 = NO_UID,
    /// The stored properties (the caster's max hp and base armor at the cast) of this unit's Helping Hand buff row
    /// (hh_gift) and debuff row (hh_cost); a list holds at most one row of the name.
    hh_gift: [2]f64 = .{ 0, 0 },
    hh_cost: [2]f64 = .{ 0, 0 },
    /// Unit.maxRangeShots: the constructor's range_shots (the creature config), hidden; Limited Supply's cap reads it.
    max_range_shots: f64 = 0,
    /// Artifacts: Warlord's Edge's warlordsEdgeAttackBase and warlordsEdgeAppliedAttackBonus (rewritten by every
    /// refresh, 0 without the buff; read by the damage band, artifacts.warlordsEdgeRate).
    we_base: f64 = 0,
    we_bonus: f64 = 0,
    /// Artifacts: Unit.lastFuseFatalHit, written by the killing hit when the striker's army holds Last Fuse, read by
    /// the same step's death cleanup (never set at a step boundary).
    fuse: FuseHit = .{},
    killed_by_triumphant_roar: bool = false,
    /// The power its War Anger AuraEffect holds (the last aura refresh that iterated it), hidden: getUnitAuraAttackMod
    /// reads it at every refresh and at the strike.
    war_anger_power: f64 = 0,
    /// Unit.currentAttackModIncrease: the War Anger attack mod the last increaseAttackMod added (0 for a non-holder),
    /// hidden; the strike's cleanupAttackModIncrease takes it back off before recounting.
    attack_mod_increase: f64 = 0,
    /// The leading buff rows that have no AppliedSpell object: a Resurrection revive (deleteAllBuffs) keeps the augment
    /// display rows and drops every object, so the stat refresh no longer reads them while the digest still lists them.
    aug_orphans: u8 = 0,
    /// Unit.waterShieldSpent (batch 6b): its Water Shield absorbed a hit, so the seeding refresh never re-grants it.
    water_shield_spent: bool = false,
    /// The power its Flesh Shield AuraEffect holds (the last aura refresh that iterated it, i.e. the last refresh it was
    /// not Broken), hidden: the redirect reads it (coveringFleshShield).
    flesh_power: f64 = 0,

    pub fn isDead(self: *const Unit) bool {
        return self.amount_alive <= 0;
    }

    /// unitProperties.can_cast_spells (every mutator keeps it at spells.length > 0).
    pub inline fn canCastSpells(self: *const Unit) bool {
        return self.n_book > 0;
    }

    /// getSpellsCount(): no spells while Broken.
    pub inline fn spellsCount(self: *const Unit) u8 {
        if (self.n_book == 0 or self.isBroken()) return 0;
        return self.n_book;
    }

    /// The first parsed Spell of that spell (getSpells().find(name)).
    pub fn bookSpell(self: *const Unit, spell: u8) ?*const BookSpell {
        for (self.spells[0..self.n_spells]) |*b| if (b.spell == spell) return b;
        return null;
    }

    /// hasEffectActive("Break")
    pub inline fn isBroken(self: *const Unit) bool {
        return self.effects.len != 0 and self.effects.find(.break_) != null;
    }

    /// hasAbilityActive: the unit has the ability and is not Broken (absence is settled before Break is read, as in
    /// TypeScript, so a unit without the ability never scans its effects).
    pub inline fn has(self: *const Unit, id: AbilityId) bool {
        return self.ability_mask & id.bit() != 0 and !self.isBroken();
    }

    /// getAbility: null when the unit lacks it or is Broken.
    pub inline fn ability(self: *const Unit, id: AbilityId) ?*const Ability {
        if (!self.has(id)) return null;
        return self.abilityScan(id);
    }
    fn abilityScan(self: *const Unit, id: AbilityId) ?*const Ability {
        for (self.abilities[0..self.n_abilities]) |*a| if (a.id == id) return a;
        return null;
    }

    /// getAuraEffects().length: no auras while Broken.
    pub inline fn auraCount(self: *const Unit) u8 {
        if (self.n_auras == 0 or self.isBroken()) return 0;
        return self.n_auras;
    }

    /// hasEffectActive("Stun"): Stun's own "already stunned" test.
    pub inline fn isStunned(self: *const Unit) bool {
        return self.effects.len != 0 and self.effects.find(.stun) != null;
    }

    /// canRespond's effect veto: Stun, Blindness or Freeze. TypeScript's isSkippingThisTurn adds a Whirlpool debuff: the
    /// activation reads both (engine.zig, `isSkipping() or whirlpooled()`), and its other sites (the second punch, Double
    /// Shot, Through Shot and its second volley, the Quiver echo) test the unit acting this turn, which a Whirlpool would
    /// have skipped. A Whirlpooled unit still replies, so the reply gates read this predicate alone, as does src/v08's
    /// Last Fuse estimate (last_fuse_estimate.ts: target.canRespond(RANGE)).
    pub inline fn isSkipping(self: *const Unit) bool {
        return self.effects.len != 0 and (self.effects.find(.stun) != null or self.effects.find(.blindness) != null or self.effects.find(.freeze) != null);
    }

    /// canMove(): no Paralysis (read live) and no Web lock (taken at activation); no Whirlpool in scope.
    pub inline fn canMove(self: *const Unit) bool {
        return !self.web_locked and !(self.effects.len != 0 and self.effects.find(.paralysis) != null) and !self.whirlpooled();
    }

    /// hasStatusApplied("Whirlpool"): isSkippingThisTurn's debuff term and canMove's (canRespond does not read it).
    pub inline fn whirlpooled(self: *const Unit) bool {
        return self.debuffs.len != 0 and self.debuffs.find(.whirlpool) != null;
    }

    /// The first buff of an augment name among the rows that still have an object (getBuff / statBuffs: a revive's
    /// orphan display rows are skipped).
    pub fn augment(self: *const Unit, id: SpellId) ?*const AppliedSpell {
        if (!self.buffs.holds(id)) return null;
        for (self.buffs.items[self.aug_orphans..self.buffs.len]) |*b| if (b.id == id) return b;
        return null;
    }

    /// cannotAttackUnitId(id): the raw forbidden id (no liveness check, not Break-aware).
    pub inline fn cannotAttack(self: *const Unit, target_uid: u8) bool {
        return self.forbidden != NO_UID and self.forbidden == target_uid;
    }

    /// hasBuffActive("Hidden")
    pub inline fn isHidden(self: *const Unit) bool {
        return self.buffs.len != 0 and self.buffs.find(.hidden) != null;
    }

    /// The active ability of that id, Break ignored (the `abilities` array as TypeScript holds it).
    pub fn activeAbility(self: *const Unit, id: AbilityId) ?*const Ability {
        if (self.ability_mask & id.bit() == 0) return null;
        for (self.abilities[0..self.n_abilities]) |*a| if (a.id == id) return a;
        return null;
    }
};

/// A small FIFO of unit indices with Denque's order (front = next out).
pub const Queue = struct {
    items: [MAX_UNITS]u8 = undefined,
    len: u8 = 0,

    pub fn push(self: *Queue, u: u8) void {
        self.items[self.len] = u;
        self.len += 1;
    }
    pub fn shift(self: *Queue) ?u8 {
        if (self.len == 0) return null;
        const u = self.items[0];
        var i: usize = 1;
        while (i < self.len) : (i += 1) self.items[i - 1] = self.items[i];
        self.len -= 1;
        return u;
    }
    pub fn includes(self: *const Queue, u: u8) bool {
        for (self.items[0..self.len]) |x| if (x == u) return true;
        return false;
    }
    pub fn removeOnce(self: *Queue, u: u8) bool {
        for (self.items[0..self.len], 0..) |x, i| {
            if (x == u) {
                var j = i;
                while (j + 1 < self.len) : (j += 1) self.items[j] = self.items[j + 1];
                self.len -= 1;
                return true;
            }
        }
        return false;
    }
    pub fn slice(self: *const Queue) []const u8 {
        return self.items[0..self.len];
    }
};

pub const UnitSet = u32;

/// A set of uids (0..255): the removed units a lap's turn set still names. TypeScript keeps a removed unit's id in
/// alreadyMadeTurn / alreadyHourglass / alreadyRepliedAttack until the lap flips; nothing but the digest and the set
/// sizes reads them, so a removed unit's slot can go to a summon once its memberships move here.
pub const UidSet = struct {
    words: [4]u64 = .{ 0, 0, 0, 0 },

    pub inline fn add(self: *UidSet, uid: u8) void {
        self.words[uid >> 6] |= @as(u64, 1) << @intCast(uid & 63);
    }
    pub inline fn has(self: *const UidSet, uid: u8) bool {
        return self.words[uid >> 6] & (@as(u64, 1) << @intCast(uid & 63)) != 0;
    }
    pub fn count(self: *const UidSet) u32 {
        var n: u32 = 0;
        for (self.words) |w| n += @popCount(w);
        return n;
    }
    pub inline fn isEmpty(self: *const UidSet) bool {
        return (self.words[0] | self.words[1] | self.words[2] | self.words[3]) == 0;
    }
};

pub const Fight = struct {
    lap: i32 = 1,
    started: bool = false,
    finished: bool = false,
    first_turn_made: bool = false,
    previous_turn_team: u8 = 0,
    highest_initiative: f64 = 0,
    steps_morale_multiplier: f64 = 0,
    additional_narrowing_laps: i32 = 0,
    laps_till_narrowing: i32 = 3,
    grid_type: u8 = 1,
    /// sideOrientedPlacement: the side deployment zones and the x axis of advance (Backstab, the AI's
    /// isSideAxisPolicyTeam; no legacy-axis seats in scope).
    side_oriented: bool = false,
    /// obstacleHitsLeftLeft / obstacleHitsLeftRight: the classic BLOCK_CENTER mountains' hit points (3/3 on every
    /// BLOCK_CENTER board, scattered ones included, where they never move; 0/0 elsewhere).
    hits_left: i32 = 0,
    hits_right: i32 = 0,

    up_next: Queue = .{},
    hourglass_q: Queue = .{},
    morale_plus_q: Queue = .{},
    morale_minus_q: Queue = .{},

    made: UnitSet = 0,
    hourglass_set: UnitSet = 0,
    replied: UnitSet = 0,
    /// Bit L set = damage was dealt in lap L.
    damage_laps: u128 = 0,
    /// Server mode: laps that reached their transition with only a 0-damage statistic, which the server's holder leaves
    /// unmarked and runMatch's marks (engine.markDamageLap; read by the narrowing to see when that decides anything).
    zero_laps: u128 = 0,
    /// Server mode: the extra narrowing laps those laps added (runMatch's holder marks them and adds none); the
    /// narrowing and the lava drying compare their outcome with runMatch's count (server.UNVERIFIED_ZERO_LAP).
    zero_lap_extra: i32 = 0,
    team_units_alive: [3]i32 = .{ 0, 0, 0 },
    /// The removed units the turn sets still name whose slots went to summons (by uid; see UidSet), cleared with the
    /// sets at the lap flip. `made` / `hourglass_set` / `replied` hold the units in slots.
    removed_made: UidSet = .{},
    removed_hourglass: UidSet = .{},
    removed_replied: UidSet = .{},

    /// FightProperties.vines (Vine Throw): the vined cells in Map order, and a bit per cell (bit y of vine_cells[x]).
    vines: [MAX_VINES]Vine = undefined,
    n_vines: u8 = 0,
    vine_cells: [GRID]u16 = @splat(0),
    /// FightProperties.smokeClouds (Smoke): the smoked cells in Map order, and a bit per cell (bit y of smoke_cells[x]).
    smoke: [MAX_SMOKE]Smoke = undefined,
    n_smoke: u8 = 0,
    smoke_cells: [GRID]u16 = @splat(0),
    /// FightProperties.fireWalls (Fire Wall): the burning cells in Map order, and a bit per cell (bit y of fire_cells[x]).
    fire: [MAX_FIRE]FireWall = undefined,
    n_fire: u8 = 0,
    fire_cells: [GRID]u16 = @splat(0),

    /// getAlreadyMadeTurnSize: the units in `made` plus the removed ones it still names.
    pub fn madeCount(self: *const Fight) u32 {
        return @as(u32, @popCount(self.made)) + self.removed_made.count();
    }

    /// Vines.has(cell)
    pub inline fn hasVine(self: *const Fight, x: i32, y: i32) bool {
        if (self.n_vines == 0 or x < 0 or y < 0 or x >= GRID or y >= GRID) return false;
        return self.vine_cells[@intCast(x)] & (@as(u16, 1) << @intCast(y)) != 0;
    }

    /// SmokeClouds.has(cell)
    pub inline fn hasSmoke(self: *const Fight, x: i32, y: i32) bool {
        if (self.n_smoke == 0 or x < 0 or y < 0 or x >= GRID or y >= GRID) return false;
        return self.smoke_cells[@intCast(x)] & (@as(u16, 1) << @intCast(y)) != 0;
    }

    /// FireWalls.has(cell)
    pub inline fn hasFire(self: *const Fight, x: i32, y: i32) bool {
        if (self.n_fire == 0 or x < 0 or y < 0 or x >= GRID or y >= GRID) return false;
        return self.fire_cells[@intCast(x)] & (@as(u16, 1) << @intCast(y)) != 0;
    }

    /// FireWalls.burnPercentageAt(cell): the share the cell was lit with, 0 when it is not alight.
    pub fn firePct(self: *const Fight, x: i32, y: i32) f64 {
        if (!self.hasFire(x, y)) return 0;
        for (self.fire[0..self.n_fire]) |w| {
            if (w.x == x and w.y == y) return @as(f64, @floatFromInt(w.pct10)) / 10;
        }
        return 0;
    }

    /// Vines.teamAt(cell)
    pub fn vineTeam(self: *const Fight, x: i32, y: i32) ?u8 {
        if (!self.hasVine(x, y)) return null;
        for (self.vines[0..self.n_vines]) |v| {
            if (v.x == x and v.y == y) return v.team;
        }
        return null;
    }
};

pub const EMPTY: u8 = 0;
/// "H": a narrowing hole.
pub const HOLE: u8 = 0xff;
/// "B": a classic BLOCK_CENTER mountain cell or a standing scattered stone.
pub const BLOCK: u8 = 0xfe;
/// "L": the undried LAVA_CENTER square.
pub const LAVA: u8 = 0xfd;

/// Whether a board code names a unit (index + 1) rather than EMPTY, a hole or terrain.
pub inline fn isUnitCode(o: u8) bool {
    return o != EMPTY and o < LAVA;
}

/// GridVals (src/generated/protobuf/v1/types.ts). WATER_CENTER is never played.
pub const GridType = struct {
    pub const NORMAL: u8 = 1;
    pub const WATER_CENTER: u8 = 2;
    pub const LAVA_CENTER: u8 = 3;
    pub const BLOCK_CENTER: u8 = 4;
};

/// Up to 12 seeded stones (scatteredMountainCountForSeed is 9..12).
pub const MAX_STONES = 16;

/// The terrain fields of Grid (all private in TypeScript).
pub const Terrain = struct {
    /// scatteredMountainLayout, in roll order (getCenterCells and the AI's strike search read this order). Never
    /// shortened in scope, so hasScatteredMountains stays true all game once a layout is installed.
    layout: [MAX_STONES]Cell = undefined,
    n_layout: u8 = 0,
    /// scatteredMountainsStanding: bit i = layout[i] still stands.
    standing: u16 = 0,
    left_cleared: bool = false,
    right_cleared: bool = false,
    /// cleanedUpCenter: the lava has dried.
    cleaned_up_center: bool = false,
    /// Artifacts (Barrel Barricade): Grid.artifactBarrels (team, index, the layout slot it was appended to), in Map
    /// insertion order, deleted with the stone; and artifactBarrelLayoutActive (set by the first placement).
    barrels: [4]Barrel = undefined,
    n_barrels: u8 = 0,
    layout_active: bool = false,
};

/// One artifact barrel (Grid.ArtifactBarrel): a standing scattered stone of the layout, owned by a team.
pub const Barrel = struct { team: u8, index: u8, slot: u8 };

pub const Grid = struct {
    /// boardCoord[x][y]: EMPTY, HOLE, BLOCK, LAVA, or unit index + 1.
    board: [GRID][GRID]u8,
    /// boardAggrPerTeam[team][x][y], baseline 1, +1 per ring stamp of that team's units (terrain ignored).
    aggr: [3][GRID][GRID]i16,
    terrain: Terrain = .{},
};

/// The creatures summons raise, as createUnitFromSpec builds them (recorded `init.summonTemplates`, or the export's
/// `configs.summonTemplates`): the props and base stats of a fresh stack of one, its abilities and auras. Shared and
/// immutable (engine.internSummons), so a State only points at it.
pub const Summons = struct {
    /// Index SPIDER: "Arachna Spider" (a level 1-3 corpse), QUEEN: "Arachna Queen" (a level-4 corpse), WOLF: "Wolf"
    /// (Summon Wolves).
    units: [N_SUMMONS]Unit,
    present: [N_SUMMONS]bool = @splat(false),

    pub const SPIDER = 0;
    pub const QUEEN = 1;
    pub const WOLF = 2;
};

pub const N_SUMMONS = 3;
pub const SUMMON_NAMES = [N_SUMMONS][]const u8{ "Arachna Spider", "Arachna Queen", "Wolf" };

/// The id a summon gets: runMatch's deterministicSimulationId("summon", seed, ..., summon_seq) (`match`), or the
/// server's createSecureUuid() under a seeded source, the "sim" UUID of deterministicUuidSequence (`uuid_sequence`).
pub const IdScheme = enum(u8) { match, uuid_sequence };

/// The engine path a rollout reproduces: runMatch's (`match`) or the server's bot-seat deps (`server`: the known-paths
/// provider before every move and approach, its routes, and damage laps marked by damage > 0 only).
pub const EngineMode = enum(u8) { match, server };

pub const State = struct {
    units: [MAX_UNITS]Unit,
    /// The slots in use: every slot below it holds a unit, in the holder or removed (`in_holder` false).
    n_units: u8,
    /// The UnitsHolder's insertion order: the slots of the units in the holder (dead ones not cleaned up included).
    holder: [MAX_UNITS]u8 = undefined,
    n_holder: u8 = 0,
    /// The uid the next summon takes.
    next_uid: u8 = 0,
    /// runMatch's createSummonedUnit counter (a part of every summon id) and the battle seed (another part; `has_seed`
    /// false prints it as "undefined").
    summon_seq: u32 = 0,
    seed: f64 = 0,
    has_seed: bool = false,
    /// lib.ts deterministicUuidSequence: every unit a summon constructs takes one value (UnitProperties' id), and
    /// under `IdScheme.uuid_sequence` its id is createSecureUuid's "sim" UUID of that value.
    uuid_seq: u64 = 0,
    /// How a summon is named (runMatch's createSummonedUnit, or the server's, which keeps createSecureUuid's id).
    id_scheme: IdScheme = .match,
    /// The engine path of this call's rollouts (rollout.Request.engine); `match` everywhere else.
    engine_mode: EngineMode = .match,
    /// Server mode: the server-only paths this rollout reached that the server oracle has not verified yet (server.zig
    /// UNVERIFIED_*); a rollout that reaches one is refused (rollout.Error.UnsupportedServer*).
    server_unverified: u8 = 0,
    /// Server mode: the lap a 0-damage statistic found unmarked (the lap runMatch's holder would mark), -1 for none.
    zero_lap: i32 = -1,
    /// The summon templates, when a unit can summon (null otherwise).
    summons: ?*const Summons = null,
    /// A capacity of the port was exceeded (unit slots, uids, ability or spell lists): the state no longer follows
    /// TypeScript, and the checks report it.
    overflow: bool = false,
    grid: Grid,
    fight: Fight,
    rng: Rng,
    /// The harness's currentActiveUnitId (-1 = none), fed by the step's events.
    active: i8,
    /// AI target memory (ai.ts previousTargetsByBattle): attacker -> remembered target, -1 = none.
    ai_prev_target: [MAX_UNITS]i8,
    /// Lap of the latest damage-statistic entry (a landed hit or response); feeds damageDealtThisLap.
    damage_lap: i32,
    /// Some unit carries a team-blessing ability, so the stat refresh runs the blessing census.
    blessings: bool,
    /// Some unit emits an aura (or carries an aura row at load), so the stat refresh runs the aura refresh.
    auras: bool,
    /// Some unit can be Aggr'd, buffed by an aura or carries Wardguard: adjustBaseStats runs those hooks.
    stat_hooks: bool,
    aura_defs: [MAX_AURA_DEFS]AuraDef,
    n_aura_defs: u8,
    /// UnitsHolder.emberCovenantSeeded and emberCovenantTeams (bit = team).
    ember_seeded: bool,
    ember_teams: u8,
    /// The System spell "Ember Covenant Blessing" (laps, power) and the "Poison" effect's laps.
    ember_laps: f64,
    ember_power: f64,
    poison_laps: f64,
    /// Per team (index Team.RIGHT / Team.LEFT): the synergy values runMatch's setup fixed for the battle.
    setup: [3]TeamSetup,
    /// Some unit carries an augment buff, so adjustBaseStats looks the augments up.
    augments: bool,
    /// Some unit holds a spell entry (or a cast row: Blessing, the Vine Throw snare), so adjustBaseStats reads them.
    spell_hooks: bool = false,
    /// The "Break" effect's configured laps and power (effects.json, recorded in `init.effectConfigs.Break`).
    break_laps: f64,
    break_power: f64,
    /// The name ids of "Arachna Spider", "Arachna Queen" and "Wolf" (Unit.name_id of a summon).
    summon_name_id: [N_SUMMONS]u16 = @splat(0xffff),
    /// The configs of the spells the battle can cast (by CastSpell), and whether any unit holds a spell entry.
    spell_cfg: [N_CAST_SPELLS]SpellConfig = @splat(SpellConfig{}),
    /// Batch-4 gates (loadScopeFlags): some unit can hold the Range Null Field aura (or carries its row), and some unit
    /// can hold Disguise (or carries a Hidden / Visible marker). They keep the ability-free path free of the scans.
    null_field: bool = false,
    disguise: bool = false,
    /// Some unit can hold Unyielding Power or Sky Runner: adjustBaseStats runs their hooks.
    unit_hooks: bool = false,
    /// Some unit can hold Terrifying Gaze (or is frightened at load): the forbidden-target gates and reset run.
    gaze: bool = false,
    /// The Disguise aura's configured range (the swap reads AuraEffect.getRange() of the config) and the System
    /// "Hidden" / "Visible" markers' laps and powers (recorded `spellConfigs`).
    disguise_range: f64 = 0,
    hidden_laps: f64 = 1,
    hidden_power: f64 = 0,
    visible_laps: f64 = 1,
    visible_power: f64 = 0,
    /// Batch-5 gates (loadScopeFlags): some unit can hold Spit Ball or carries one of its debuffs (the debuff stat hooks,
    /// the Sadness morale lock, the Rangebane and Cowardice gates), and some unit can hold Limited Supply, Endless
    /// Quiver or Boost Health (their refresh hooks).
    spit: bool = false,
    shot_hooks: bool = false,
    /// Spit Ball's debuff configs (getSpellConfig of Death / Order, recorded `spellConfigs`), by SpellId.SPIT_BALL index.
    spit_cfg: [7]SpitConfig = @splat(SpitConfig{}),
    /// Artifacts: some unit carries an artifact row, so adjustBaseStats scans for them (artifacts.zig).
    artifacts: bool = false,
    /// The System "Made of Fire" spell (recorded `spellConfigs`): power and laps of the lava-route buff.
    mof_power: f64 = 10,
    mof_laps: f64 = 2,
    /// Fireforged Sword: some unit carries the buff or holds the spell, so the hits collect their burn victims.
    swords: bool = false,
    /// Time Denial: some unit holds the card, so the hourglass gate scans for a living active holder.
    time_denial: bool = false,
    /// Helping Hand: some unit holds the spell, a row or a link, so the refresh adds the rows' terms and the link hooks
    /// run (engine.helpingHandChanged).
    helping_hand: bool = false,
    /// Craft: the four cards it grants (Crafted Double Punch, Double Shot, Frozen Sword, Frozen Bow, from the recorded
    /// `abilityConfigs`) and the effects.json Stun it applies by name; loaded when a book holds a Craft charge.
    crafted: [4]Ability = undefined,
    crafted_loaded: bool = false,
    craft_stun_laps: f64 = 1,
    craft_stun_power: f64 = 0,
    /// The runes: some unit carries a rune row or holds a rune charge, so the stat refresh adds their bonus.
    runes: bool = false,
    triumphant_roar_buffs: bool = false,
    /// The Death "Quagmire" and "Gravebound" spells' powers (recorded `spellConfigs`; the riders set the laps).
    quagmire_power: f64 = 25,
    gravebound_power: f64 = 25,
    /// The hasLavaCell of the action being applied (move_unit, a path-bearing melee or obstacle strike), set by
    /// engine.applyAction for the route modifiers (applyLavaWaterModifier).
    action_lava: bool = false,
    /// Batch-6a gates (loadScopeFlags): some unit can hold or carries a batch-6a stat row (the blessings, the Guiding Winds
    /// row, Wind Flow, Hamstrung: adjustBaseStats' hooks); some unit can hold War Anger (the attack-mod counts); some unit
    /// can hold Hamstring or carries Hamstrung (the grounding and the steps factor); some unit can hold Crusade; some unit
    /// can hold Resurrection (the revive at cleanup, Devour Essence's skip).
    b6_hooks: bool = false,
    war_anger: bool = false,
    hamstring: bool = false,
    crusade: bool = false,
    resurrection: bool = false,
    /// The War Anger aura def's index in aura_defs (NO_AURA when none).
    war_anger_def: u8 = NO_AURA,
    /// spells.json Death "Hamstrung" (laps, power), recorded in `spellConfigs` when a unit holds Hamstring.
    hamstrung_laps: f64 = 3,
    hamstrung_power: f64 = 30,
    /// Batch-6b gates (loadScopeFlags): some unit can hold an element card (the physical pair, the covenant's water hit);
    /// some unit can hold Water Shield or carries its row (the absorb and the seeding pass); some unit can hold Flesh
    /// Shield (the redirect, the owners-first order); Fire Shield, Fire Breath, Chain Lightning, Dense Flesh, Enchanted
    /// Skin; some unit can hold Made of Fire (lava traversal and the buff for the ability holder).
    elements: bool = false,
    water_shield: bool = false,
    flesh: bool = false,
    fire_shield: bool = false,
    fire_breath: bool = false,
    chain: bool = false,
    dense: bool = false,
    skin: bool = false,
    fire_walkers: bool = false,
    /// The Flesh Shield aura def's index in aura_defs (NO_AURA when none).
    flesh_def: u8 = NO_AURA,
    /// The System "Water Shield" spell (recorded `spellConfigs`): the seeded row's laps and power.
    water_shield_laps: f64 = 15,
    water_shield_power: f64 = 0,

    /// cannotAttackUnitId on battles where a gaze can land (Unit.forbidden is never set otherwise).
    pub inline fn forbids(self: *const State, u: *const Unit, target_uid: u8) bool {
        return self.gaze and u.cannotAttack(target_uid);
    }

    /// The holder's units in TypeScript's insertion order (`unitsHolder.getAllUnits()`): slot indices into `units`.
    /// Dead units stay until cleanupDeadUnits removes them. Without summons slots are never reused, so this is every
    /// slot with `in_holder` set, in slot order.
    pub inline fn holderOrder(self: *const State) []const u8 {
        return self.holder[0..self.n_holder];
    }

    /// The slot holding unit `uid` (in the holder, or removed but still in a slot), or null.
    pub fn slotOf(self: *const State, uid: u8) ?u8 {
        if (uid < self.n_units and self.units[uid].uid == uid) return uid; // the common case: no slot reused yet
        for (self.units[0..self.n_units], 0..) |*u, i| {
            if (u.uid == uid) return @intCast(i);
        }
        return null;
    }
};
