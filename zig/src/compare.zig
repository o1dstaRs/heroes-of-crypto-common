//! Compares the Zig state after a step with the digest the TypeScript engine recorded after the same step.

const std = @import("std");
const rec = @import("recording.zig");
const st = @import("state.zig");
const engine = @import("engine.zig");
const artifacts = @import("artifacts.zig");
const ai = @import("ai.zig");
const terrain = @import("terrain.zig");
const uuid = @import("uuid.zig");

pub const Mismatch = struct {
    buf: [512]u8 = undefined,
    len: usize = 0,

    pub fn text(self: *const Mismatch) []const u8 {
        return self.buf[0..self.len];
    }
    fn set(self: *Mismatch, comptime fmt: []const u8, args: anytype) void {
        const s = std.fmt.bufPrint(&self.buf, fmt, args) catch self.buf[0..];
        self.len = s.len;
    }
};

const unit_fields = [_][]const u8{
    "id",                "amount_alive",      "amount_died",       "hp",                   "max_hp",
    "x",                 "y",                 "dead",              "responded",            "hourglass",
    "moved",             "stack_power",       "morale",            "luck",                 "luck_mod",
    "attack_mod",        "armor_mod",         "base_armor",        "base_attack",          "steps",
    "steps_mod",         "initiative",        "range_shots",       "range_shots_mod",      "range_armor",
    "attack_multiplier", "attack_damage_min", "attack_damage_max", "attack_type_selected",
};

fn flag(v: bool) f64 {
    return if (v) 1 else 0;
}

fn unitNumbers(u: *const st.Unit) [unit_fields.len]f64 {
    return .{
        0,                                   u.amount_alive,                      u.amount_died,       u.hp,                                  u.max_hp,
        @floatFromInt(engine.baseCell(u).x), @floatFromInt(engine.baseCell(u).y), flag(u.isDead()),    flag(u.responded),                     flag(u.on_hourglass),
        flag(u.moved_this_turn),             u.stack_power,                       u.morale,            u.luck,                                u.luck_mod,
        u.attack_mod,                        u.armor_mod,                         u.base_armor,        u.base_attack,                         u.steps,
        u.steps_mod,                         u.initiative,                        u.range_shots,       u.range_shots_mod,                     u.range_armor,
        u.attack_multiplier,                 u.attack_damage_min,                 u.attack_damage_max, @floatFromInt(u.attack_type_selected),
    };
}

fn eqNum(a: f64, e: f64) bool {
    return a == e or (std.math.isNan(a) and std.math.isNan(e));
}

/// Compares "Morale,Luck Blessing" + "1,15" + "0,4" style lists: names, laps and powers in order. `powers` is null
/// for recordings made before the powers column existed.
fn spellsMatch(list: []const st.AppliedSpell, names: []const u8, laps: []const u8, powers: ?[]const u8) bool {
    var it = std.mem.tokenizeScalar(u8, names, ',');
    var lit = std.mem.tokenizeScalar(u8, laps, ',');
    var pit = std.mem.tokenizeScalar(u8, powers orelse "", ',');
    var i: usize = 0;
    while (it.next()) |n| : (i += 1) {
        if (i >= list.len) return false;
        if (!std.mem.eql(u8, n, list[i].id.name())) return false;
        const l = lit.next() orelse return false;
        const lv = std.fmt.parseFloat(f64, l) catch return false;
        if (lv != list[i].shownLaps()) return false;
        if (powers != null) {
            const p = pit.next() orelse return false;
            const pv = std.fmt.parseFloat(f64, p) catch return false;
            if (pv != list[i].power) return false;
        }
    }
    return i == list.len;
}

/// Compares the "x;y,;,..." column (each buff's first and second spell property) with the aura rows' source cells
/// and the augments' stored properties (Sniper "27;70", the others ";"). Other rows are skipped: a team blessing
/// stores its power there (`applyBuff(buff, power)`), compared as its power. TypeScript reads the column off the buff
/// objects, so a revive's orphan augment rows (`skip`: the list's leading rows without an object) are not in it.
fn sourcesMatch(list: *const st.SpellList, skip: u8, srcs: []const u8, gift: [2]f64) bool {
    var it = std.mem.splitScalar(u8, srcs, ',');
    var i: usize = skip;
    if (srcs.len == 0) return list.len == skip;
    while (it.next()) |entry| : (i += 1) {
        if (i >= list.len) return false;
        const b = list.items[i];
        if (b.id == .helping_hand) {
            if (!pairMatches(entry, gift)) return false;
            continue;
        }
        if (b.laps != st.LAPS_AURA and !b.id.isAugment() and !artifacts.storesProperties(b.id)) continue;
        var parts = std.mem.splitScalar(u8, entry, ';');
        const xs = parts.next() orelse return false;
        const ys = parts.next() orelse return false;
        const x: i32 = if (xs.len == 0) -1 else (std.fmt.parseInt(i32, xs, 10) catch return false);
        const y: i32 = if (ys.len == 0) -1 else (std.fmt.parseInt(i32, ys, 10) catch return false);
        if (x != b.src_x or y != b.src_y) return false;
    }
    return i == list.len;
}

/// A Helping Hand row's "max hp;base armor" entry against the unit's stored pair, as numbers.
fn pairMatches(entry: []const u8, p: [2]f64) bool {
    var parts = std.mem.splitScalar(u8, entry, ';');
    const a = parts.next() orelse return false;
    const b = parts.next() orelse return false;
    const x = std.fmt.parseFloat(f64, a) catch return false;
    const y = std.fmt.parseFloat(f64, b) catch return false;
    return x == p[0] and y == p[1];
}

/// Helping Hand's link column ("caster id;penalty id", "" each when absent) against the unit's two uids.
fn linkMatches(s: *const st.State, ids: []const []const u8, u: *const st.Unit, text: []const u8) bool {
    var parts = std.mem.splitScalar(u8, text, ';');
    const c = parts.next() orelse return false;
    const p = parts.next() orelse "";
    const want_c: u8 = if (c.len == 0) st.NO_UID else (uidOf(s, ids, c) orelse return false);
    const want_p: u8 = if (p.len == 0) st.NO_UID else (uidOf(s, ids, p) orelse return false);
    return want_c == u.hh_caster and want_p == u.hh_penalty;
}

/// The "x;y,..." debuff column: the aura rows' source cells (the Web Aura's emitter); other rows store their power
/// (Miner) or nothing and are compared as their power.
fn debuffSourcesMatch(list: []const st.AppliedSpell, srcs: []const u8, cost: [2]f64) bool {
    if (srcs.len == 0) return list.len == 0;
    var it = std.mem.splitScalar(u8, srcs, ',');
    var i: usize = 0;
    while (it.next()) |entry| : (i += 1) {
        if (i >= list.len) return false;
        const b = list[i];
        if (b.id == .helping_hand) {
            if (!pairMatches(entry, cost)) return false;
            continue;
        }
        if (b.laps != st.LAPS_AURA) continue;
        var parts = std.mem.splitScalar(u8, entry, ';');
        const xs = parts.next() orelse return false;
        const ys = parts.next() orelse return false;
        const x: i32 = if (xs.len == 0) -1 else (std.fmt.parseInt(i32, xs, 10) catch return false);
        const y: i32 = if (ys.len == 0) -1 else (std.fmt.parseInt(i32, ys, 10) catch return false);
        if (x != b.src_x or y != b.src_y) return false;
    }
    return i == list.len;
}

/// A comma-joined name list against ability ids, in order.
fn abilityNamesMatch(ids_: []const st.AbilityId, names: []const u8) bool {
    var it = std.mem.tokenizeScalar(u8, names, ',');
    var i: usize = 0;
    while (it.next()) |n| : (i += 1) {
        if (i >= ids_.len or !std.mem.eql(u8, n, ids_[i].name())) return false;
    }
    return i == ids_.len;
}

/// The "Life:Heal,Life:Heal,:Vine Throw" column (unitProperties.spells) against the raw entries, in order.
fn bookEntriesMatch(u: *const st.Unit, text: []const u8) bool {
    var it = std.mem.tokenizeScalar(u8, text, ',');
    var i: usize = 0;
    while (it.next()) |e| : (i += 1) {
        if (i >= u.n_book) return false;
        const want = engine.parseBookEntry(e) catch return false;
        if (want.spell != u.book[i].spell or want.prefix != u.book[i].prefix) return false;
    }
    return i == u.n_book;
}

/// The "Heal:3,Blessing:0" column (getSpells(): name and remaining charges) against the parsed book, in order.
fn bookSpellsMatch(u: *const st.Unit, text: []const u8) bool {
    var it = std.mem.tokenizeScalar(u8, text, ',');
    var i: usize = 0;
    while (it.next()) |e| : (i += 1) {
        if (i >= u.n_spells) return false;
        const colon = std.mem.lastIndexOfScalar(u8, e, ':') orelse return false;
        const b = u.spells[i];
        if (b.spell >= st.N_CAST_SPELLS) return false;
        if (!std.mem.eql(u8, e[0..colon], @as(st.CastSpell, @fromBackingInt(@intCast(b.spell))).name())) return false;
        const amount = std.fmt.parseInt(u32, e[colon + 1 ..], 10) catch return false;
        if (amount != b.amount) return false;
    }
    return i == u.n_spells;
}

fn column(row: []const std.json.Value, i: usize) ?[]const u8 {
    return if (i < row.len and row[i] == .string) row[i].string else null;
}

/// The uid of unit id `id`: its index in `ids`, else (a unit summoned after the table was built, e.g. on a bridge
/// handle) the uid of the slot holding that UUID.
fn uidOf(s: *const st.State, ids: []const []const u8, id: []const u8) ?u8 {
    if (rec.unitIndex(ids, id)) |i| return i else |_| {}
    const want = uuid.parse(id) orelse return null;
    for (s.units[0..s.n_units]) |*u| {
        if (u.uid >= ids.len and u.uuid_ok and std.mem.eql(u8, &u.uuid, &want)) return u.uid;
    }
    return null;
}

pub const SetKind = enum { made, hourglass, replied };

/// The removed units of that turn set (by uid).
pub inline fn removedSet(f: *const st.Fight, kind: SetKind) *const st.UidSet {
    return switch (kind) {
        .made => &f.removed_made,
        .hourglass => &f.removed_hourglass,
        .replied => &f.removed_replied,
    };
}

/// A turn set (slot bits, plus the removed units it still names by uid) against TypeScript's sorted id list.
fn idSet(s: *const st.State, ids: []const []const u8, set: st.UnitSet, kind: SetKind, expected: std.json.Value, m: *Mismatch, what: []const u8) bool {
    const removed = removedSet(&s.fight, kind);
    var count: usize = 0;
    for (expected.array.items) |e| {
        const uid = uidOf(s, ids, e.string) orelse {
            m.set("{s}: unknown id", .{what});
            return false;
        };
        var found = removed.has(uid);
        if (!found) {
            if (s.slotOf(uid)) |slot| found = set & (@as(st.UnitSet, 1) << @intCast(slot)) != 0;
        }
        if (!found) {
            m.set("{s}: expected unit {d} in set", .{ what, uid });
            return false;
        }
        count += 1;
    }
    const zig_count = @popCount(set) + removed.count();
    if (zig_count != count) {
        m.set("{s}: zig has {d} units, ts {d}", .{ what, zig_count, count });
        return false;
    }
    return true;
}

fn queue(s: *const st.State, ids: []const []const u8, q: *const st.Queue, expected: std.json.Value, m: *Mismatch, what: []const u8) bool {
    const items = expected.array.items;
    if (items.len != q.len) {
        m.set("{s}: zig len {d}, ts len {d}", .{ what, q.len, items.len });
        return false;
    }
    for (items, 0..) |e, i| {
        const uid = uidOf(s, ids, e.string) orelse return false;
        if (s.units[q.items[i]].uid != uid) {
            m.set("{s}[{d}]: zig unit {d}, ts unit {d}", .{ what, i, s.units[q.items[i]].uid, uid });
            return false;
        }
    }
    return true;
}

pub fn state(s: *const st.State, ids: []const []const u8, digest: std.json.Value, m: *Mismatch) bool {
    if (s.overflow) {
        m.set("a capacity of the port was exceeded (unit slots, ids, abilities or spell lists)", .{});
        return false;
    }
    // Units: TypeScript lists the units still in the holder, in insertion order.
    const units = rec.get(digest, "units").array.items;
    var k: usize = 0;
    for (s.holderOrder()) |slot| {
        const u = &s.units[slot];
        const idx = u.uid;
        if (k >= units.len) {
            m.set("unit {d} still in zig holder, ts removed it", .{idx});
            return false;
        }
        const row = units[k].array.items;
        const ts_idx = uidOf(s, ids, row[0].string) orelse {
            m.set("holder slot {d}: unknown ts id {s}", .{ k, row[0].string });
            return false;
        };
        if (ts_idx != idx) {
            m.set("holder slot {d}: zig unit {d}, ts unit {d}", .{ k, idx, ts_idx });
            return false;
        }
        if (u.uuid_ok) {
            var buf: [36]u8 = undefined;
            if (!std.mem.eql(u8, uuid.format(&u.uuid, &buf), row[0].string)) {
                m.set("unit {d} id: zig {s}, ts {s}", .{ idx, uuid.format(&u.uuid, &buf), row[0].string });
                return false;
            }
        }
        const nums = unitNumbers(u);
        for (1..unit_fields.len) |f| {
            const e = rec.num(row[f]);
            if (!eqNum(nums[f], e)) {
                m.set("unit {d} {s}: zig {d}, ts {d}", .{ idx, unit_fields[f], nums[f], e });
                return false;
            }
        }
        const lists = [_]struct { []const u8, []const st.AppliedSpell, usize, usize }{
            .{ "buffs", u.buffs.items[0..u.buffs.len], 29, 39 },
            .{ "debuffs", u.debuffs.items[0..u.debuffs.len], 31, 40 },
            .{ "effects", u.effects.items[0..u.effects.len], 33, 41 },
        };
        for (lists) |l| {
            if (!spellsMatch(l[1], row[l[2]].string, row[l[2] + 1].string, column(row, l[3]))) {
                const first = if (l[1].len > 0) l[1][0] else st.AppliedSpell{ .id = .morale, .laps = 0 };
                m.set("unit {d} {s}: ts '{s}' laps '{s}' powers '{s}' (zig has {d}; first {s} laps {d} power {d})", .{
                    idx,                                        l[0],       row[l[2]].string, row[l[2] + 1].string, column(row, l[3]) orelse "", l[1].len,
                    if (l[1].len > 0) first.id.name() else "-", first.laps, first.power,
                });
                return false;
            }
        }
        const hidden = [_]struct { []const u8, f64, usize }{
            .{ "px", u.pos_x, 35 },
            .{ "py", u.pos_y, 36 },
            .{ "base_morale", u.init.morale, 37 },
            .{ "luck_per_turn", u.luck_per_turn, 38 },
            .{ "base_attack_init", u.init.base_attack, 42 },
            .{ "moved_route_cells", u.moved_route_cells, 43 },
        };
        for (hidden) |h| {
            if (h[2] >= row.len) continue; // older recordings stop at an earlier column
            const e = rec.num(row[h[2]]);
            if (!eqNum(h[1], e)) {
                m.set("unit {d} {s}: zig {d}, ts {d}", .{ idx, h[0], h[1], e });
                return false;
            }
        }
        // Batch-2 columns: the Aggr forced target, magic resist (Wardguard) and each buff's source cell.
        if (column(row, 44)) |t| {
            const want: i32 = if (t.len == 0) -1 else (uidOf(s, ids, t) orelse return false);
            const got: i32 = if (u.target >= 0) s.units[@intCast(u.target)].uid else -1;
            if (want != got) {
                m.set("unit {d} target: zig {d}, ts {d}", .{ idx, got, want });
                return false;
            }
        }
        if (row.len > 45 and !eqNum(u.magic_resist, rec.num(row[45]))) {
            m.set("unit {d} magic_resist: zig {d}, ts {d}", .{ idx, u.magic_resist, rec.num(row[45]) });
            return false;
        }
        if (column(row, 46)) |srcs| {
            if (!sourcesMatch(&u.buffs, u.aug_orphans, srcs, u.hh_gift)) {
                m.set("unit {d} buffs_sources: ts '{s}'", .{ idx, srcs });
                return false;
            }
        }
        // Setup columns (recordings with augments or synergies): the Sniper shot distance and the two bases Bitter
        // Experience moves (column 47 is a number: shot_distance; the batch-3 columns start with a string). Then the
        // batch-3 columns (digest.ts: 5), the spellbook columns (2), the batch-4 forbidden target (1), Helping Hand's
        // link (1, with the spellbook and forbidden columns) and batch 6b's two (with all of those): after the setup
        // columns a row has 0, 5 (batch 3), 6 (batch 3 and 4), 7 (spells), 8 (spells and batch 4), 9 (spells, batch 4
        // and the link) or 11 (and batch 6b) more.
        const has_setup = row.len >= 50 and row[47] != .string;
        const extra: usize = row.len -| @as(usize, if (has_setup) 50 else 47);
        const has_b3 = extra >= 5;
        const has_spells = extra >= 7;
        const has_b4 = extra == 6 or extra >= 8;
        const has_link = extra >= 9;
        const has_b6b = extra >= 11;
        const setup_cols = [_]struct { []const u8, f64, usize }{
            .{ "shot_distance", u.shot_distance, 47 },
            .{ "base_armor_init", u.init.base_armor, 48 },
            .{ "steps_init", u.init.steps, 49 },
        };
        if (has_setup) for (setup_cols) |h| {
            const e = rec.num(row[h[2]]);
            if (!eqNum(h[1], e)) {
                m.set("unit {d} {s}: zig {d}, ts {d}", .{ idx, h[0], h[1], e });
                return false;
            }
        };
        if (has_b3) {
            const b: usize = if (has_setup) 50 else 47;
            if (!abilityNamesMatch(blk: {
                var list: [st.MAX_ABILITIES]st.AbilityId = undefined;
                for (u.abilities[0..u.n_abilities], 0..) |a, i| list[i] = a.id;
                break :blk list[0..u.n_abilities];
            }, column(row, b) orelse "")) {
                m.set("unit {d} abilities: ts '{s}' (zig has {d})", .{ idx, column(row, b) orelse "", u.n_abilities });
                return false;
            }
            if (!abilityNamesMatch(u.stolen[0..u.n_stolen], column(row, b + 1) orelse "")) {
                m.set("unit {d} stolen_abilities: ts '{s}' (zig has {d})", .{ idx, column(row, b + 1) orelse "", u.n_stolen });
                return false;
            }
            if (!eqNum(flag(u.web_locked), rec.num(row[b + 2]))) {
                m.set("unit {d} web_locked: zig {}, ts {d}", .{ idx, u.web_locked, rec.num(row[b + 2]) });
                return false;
            }
            if (!debuffSourcesMatch(u.debuffs.items[0..u.debuffs.len], column(row, b + 3) orelse "", u.hh_cost)) {
                m.set("unit {d} debuffs_sources: ts '{s}'", .{ idx, column(row, b + 3) orelse "" });
                return false;
            }
            if (!eqNum(u.rallying_volley_granted, rec.num(row[b + 4]))) {
                m.set("unit {d} rallying_volley_granted: zig {d}, ts {d}", .{ idx, u.rallying_volley_granted, rec.num(row[b + 4]) });
                return false;
            }
            if (has_b4) {
                const t = column(row, b + @as(usize, if (has_spells) 7 else 5)) orelse "";
                const want: u8 = if (t.len == 0) st.NO_UID else (uidOf(s, ids, t) orelse {
                    m.set("unit {d} forbidden_target: unknown ts id {s}", .{ idx, t });
                    return false;
                });
                if (want != u.forbidden) {
                    m.set("unit {d} forbidden_target: zig {d}, ts {d}", .{ idx, u.forbidden, want });
                    return false;
                }
            }
            if (has_b6b) {
                if (!eqNum(flag(u.water_shield_spent), rec.num(row[b + 9]))) {
                    m.set("unit {d} water_shield_spent: zig {}, ts {d}", .{ idx, u.water_shield_spent, rec.num(row[b + 9]) });
                    return false;
                }
                if (!eqNum(u.magic_resist_mod, rec.num(row[b + 10]))) {
                    m.set("unit {d} magic_resist_mod: zig {d}, ts {d}", .{ idx, u.magic_resist_mod, rec.num(row[b + 10]) });
                    return false;
                }
            }
            if (has_spells) {
                if (!bookEntriesMatch(u, column(row, b + 5) orelse "")) {
                    m.set("unit {d} spell_entries: ts '{s}' (zig has {d})", .{ idx, column(row, b + 5) orelse "", u.n_book });
                    return false;
                }
                if (!bookSpellsMatch(u, column(row, b + 6) orelse "")) {
                    m.set("unit {d} spellbook: ts '{s}' (zig has {d})", .{ idx, column(row, b + 6) orelse "", u.n_spells });
                    return false;
                }
            }
            if (has_link) {
                const t = column(row, b + 8) orelse "";
                if (!linkMatches(s, ids, u, t)) {
                    m.set("unit {d} helping_hand_link: ts '{s}' (zig uids {d};{d})", .{ idx, t, u.hh_caster, u.hh_penalty });
                    return false;
                }
            }
        }
        k += 1;
    }
    if (k != units.len) {
        m.set("ts holder has {d} units, zig {d}", .{ units.len, k });
        return false;
    }

    const f = rec.get(digest, "fight");
    const fs = &s.fight;
    const scalars = [_]struct { []const u8, f64 }{
        .{ "lap", @floatFromInt(fs.lap) },
        .{ "started", flag(fs.started) },
        .{ "finished", flag(fs.finished) },
        .{ "firstTurnMade", flag(fs.first_turn_made) },
        .{ "previousTurnTeam", @floatFromInt(fs.previous_turn_team) },
        .{ "highestInitiative", fs.highest_initiative },
        .{ "stepsMoraleMultiplier", fs.steps_morale_multiplier },
        .{ "additionalNarrowingLaps", @floatFromInt(fs.additional_narrowing_laps) },
    };
    for (scalars) |sc| {
        const e = rec.num(rec.get(f, sc[0]));
        if (!eqNum(sc[1], e)) {
            m.set("fight {s}: zig {d}, ts {d}", .{ sc[0], sc[1], e });
            return false;
        }
    }
    if (!queue(s, ids, &fs.up_next, rec.get(f, "upNext"), m, "upNext")) return false;
    if (!queue(s, ids, &fs.hourglass_q, rec.get(f, "hourglassQ"), m, "hourglassQ")) return false;
    if (!queue(s, ids, &fs.morale_plus_q, rec.get(f, "moralePlusQ"), m, "moralePlusQ")) return false;
    if (!queue(s, ids, &fs.morale_minus_q, rec.get(f, "moraleMinusQ"), m, "moraleMinusQ")) return false;
    if (!idSet(s, ids, fs.made, .made, rec.get(f, "made"), m, "made")) return false;
    if (!idSet(s, ids, fs.hourglass_set, .hourglass, rec.get(f, "hourglassSet"), m, "hourglassSet")) return false;
    if (!idSet(s, ids, fs.replied, .replied, rec.get(f, "replied"), m, "replied")) return false;
    const ember = rec.get(f, "emberTeams");
    if (ember == .array) {
        var teams: u8 = 0;
        for (ember.array.items) |t| teams |= @as(u8, 1) << @intCast(rec.int(t));
        if (teams != s.ember_teams) {
            m.set("fight emberTeams: zig mask {d}, ts mask {d}", .{ s.ember_teams, teams });
            return false;
        }
    }
    var laps: u128 = 0;
    for (rec.get(f, "damageLaps").array.items) |l| laps |= @as(u128, 1) << @intCast(rec.int(l));
    if (laps != fs.damage_laps) {
        m.set("fight damageLaps differ", .{});
        return false;
    }
    // Vines (recordings with spells): [x, y, laps, team] in Map order.
    const vines = rec.get(f, "vines");
    if (vines == .array) {
        if (vines.array.items.len != fs.n_vines) {
            m.set("fight vines: zig {d}, ts {d}", .{ fs.n_vines, vines.array.items.len });
            return false;
        }
        for (vines.array.items, fs.vines[0..fs.n_vines], 0..) |e, v, i| {
            const a = e.array.items;
            if (rec.int(a[0]) != v.x or rec.int(a[1]) != v.y or rec.int(a[2]) != v.laps or rec.int(a[3]) != v.team) {
                m.set("fight vine {d}: zig ({d},{d}) laps {d} team {d}, ts ({d},{d}) laps {d} team {d}", .{ i, v.x, v.y, v.laps, v.team, rec.int(a[0]), rec.int(a[1]), rec.int(a[2]), rec.int(a[3]) });
                return false;
            }
        }
    }
    // Smoke (recordings with spells, from wave 2): [x, y, laps] in Map order.
    const smoke = rec.get(f, "smoke");
    if (smoke == .array) {
        if (smoke.array.items.len != fs.n_smoke) {
            m.set("fight smoke: zig {d}, ts {d}", .{ fs.n_smoke, smoke.array.items.len });
            return false;
        }
        for (smoke.array.items, fs.smoke[0..fs.n_smoke], 0..) |e, c, i| {
            const a = e.array.items;
            if (rec.int(a[0]) != c.x or rec.int(a[1]) != c.y or rec.int(a[2]) != c.laps) {
                m.set("fight smoke {d}: zig ({d},{d}) laps {d}, ts ({d},{d}) laps {d}", .{ i, c.x, c.y, c.laps, rec.int(a[0]), rec.int(a[1]), rec.int(a[2]) });
                return false;
            }
        }
    }
    // Fire walls (recordings with spells, from wave 2): [x, y, laps, share] in Map order.
    const fire = rec.get(f, "fireWalls");
    if (fire == .array) {
        if (fire.array.items.len != fs.n_fire) {
            m.set("fight fire walls: zig {d}, ts {d}", .{ fs.n_fire, fire.array.items.len });
            return false;
        }
        for (fire.array.items, fs.fire[0..fs.n_fire], 0..) |e, c, i| {
            const a = e.array.items;
            const pct = @as(f64, @floatFromInt(c.pct10)) / 10;
            if (rec.int(a[0]) != c.x or rec.int(a[1]) != c.y or rec.int(a[2]) != c.laps or rec.num(a[3]) != pct) {
                m.set("fight fire wall {d}: zig ({d},{d}) laps {d} share {d}, ts ({d},{d}) laps {d} share {d}", .{ i, c.x, c.y, c.laps, pct, rec.int(a[0]), rec.int(a[1]), rec.int(a[2]), rec.num(a[3]) });
                return false;
            }
        }
    }
    // Lava (batch-6b recordings): the board's "L" cells, x-major (a Made of Fire unit stands on them; a death erases one).
    const lava = rec.get(f, "lava");
    if (lava == .array) {
        var nl: usize = 0;
        for (0..st.GRID) |x| {
            for (0..st.GRID) |y| {
                if (s.grid.board[x][y] != st.LAVA) continue;
                if (nl >= lava.array.items.len) {
                    m.set("fight lava: zig has ({d},{d}) past ts's {d} cells", .{ x, y, lava.array.items.len });
                    return false;
                }
                const a = lava.array.items[nl].array.items;
                if (rec.int(a[0]) != x or rec.int(a[1]) != y) {
                    m.set("fight lava {d}: zig ({d},{d}), ts ({d},{d})", .{ nl, x, y, rec.int(a[0]), rec.int(a[1]) });
                    return false;
                }
                nl += 1;
            }
        }
        if (nl != lava.array.items.len) {
            m.set("fight lava: zig {d} cells, ts {d}", .{ nl, lava.array.items.len });
            return false;
        }
    }
    // Terrain (recordings of LAVA_CENTER / BLOCK_CENTER or side boards): hit counters, cleared sides, the dried
    // centre and the standing stones in layout order.
    const tv = rec.get(f, "terrain");
    if (tv == .object) {
        var why: []const u8 = "";
        if (!terrain.matches(s, tv, &why)) {
            m.set("fight terrain {s} differs", .{why});
            return false;
        }
    }
    return true;
}

// =====================================================================================================================
// Native play check (hoc-sim native, reused by the v0.8 port)
// =====================================================================================================================

pub fn eventsMatch(got: []const rec.Event, want: []const rec.Event) bool {
    if (got.len != want.len) return false;
    for (got, want) |g, w| if (g.kind != w.kind or g.arg != w.arg) return false;
    return true;
}

pub fn cellsEqual(a: []const rec.Cell, b: []const rec.Cell) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| if (x.x != y.x or x.y != y.y) return false;
    return true;
}

pub fn actionsEqual(a: rec.Action, b: rec.Action) bool {
    if (std.meta.activeTag(a) != std.meta.activeTag(b)) return false;
    return switch (a) {
        .start_fight => true,
        .advance => |x| x.damage_dealt_this_lap == b.advance.damage_dealt_this_lap,
        .end_turn => |x| x.unit == b.end_turn.unit and x.reason == b.end_turn.reason,
        .wait_turn => |x| x.unit == b.wait_turn.unit,
        .defend_turn => |x| x.unit == b.defend_turn.unit,
        .select_attack_type => |x| x.unit == b.select_attack_type.unit and x.attack_type == b.select_attack_type.attack_type,
        .move_unit => |x| x.unit == b.move_unit.unit and cellsEqual(x.path, b.move_unit.path) and
            cellsEqual(x.target_cells, b.move_unit.target_cells) and x.has_lava == b.move_unit.has_lava,
        .melee_attack => |x| x.attacker == b.melee_attack.attacker and x.target == b.melee_attack.target and
            x.attack_from.x == b.melee_attack.attack_from.x and x.attack_from.y == b.melee_attack.attack_from.y and
            cellsEqual(x.path, b.melee_attack.path) and x.has_lava == b.melee_attack.has_lava,
        .obstacle_attack => |x| blk: {
            const y = b.obstacle_attack;
            if (x.has_from != y.has_from) break :blk false;
            if (x.has_from and (x.attack_from.x != y.attack_from.x or x.attack_from.y != y.attack_from.y)) break :blk false;
            break :blk x.attacker == y.attacker and x.target_x == y.target_x and x.target_y == y.target_y and
                cellsEqual(x.path, y.path) and x.has_lava == y.has_lava;
        },
        .range_attack => |x| blk: {
            const y = b.range_attack;
            if (x.free != y.free) break :blk false;
            if (x.free) break :blk x.attacker == y.attacker and x.tx == y.tx and x.ty == y.ty;
            if (x.attacker != y.attacker or x.target != y.target) break :blk false;
            if ((x.aim_cell == null) != (y.aim_cell == null)) break :blk false;
            if (x.aim_cell) |ac| break :blk ac.x == y.aim_cell.?.x and ac.y == y.aim_cell.?.y and x.aim_side == y.aim_side;
            break :blk true;
        },
        .cast_spell => |x| blk: {
            const y = b.cast_spell;
            if (x.caster != y.caster or x.spell != y.spell or x.has_target != y.has_target or x.has_cell != y.has_cell) break :blk false;
            if (x.has_target and x.target != y.target) break :blk false;
            if (x.has_cell and (x.cell.x != y.cell.x or x.cell.y != y.cell.y)) break :blk false;
            break :blk true;
        },
        .area_throw_attack => |x| x.attacker == b.area_throw_attack.attacker and x.target_cell.x == b.area_throw_attack.target_cell.x and
            x.target_cell.y == b.area_throw_attack.target_cell.y,
        .decide => |x| blk: {
            const y = b.decide;
            if (x.unit != y.unit or x.out.len != y.out.len) break :blk false;
            for (x.out, y.out) |p, q| if (!actionsEqual(p, q)) break :blk false;
            break :blk true;
        },
    };
}

/// The native-play observer: checks each Zig step (decision or engine call) against the next recorded step.
pub const NativeCheck = struct {
    game: *const rec.Game,
    ids: []const []const u8,
    next: usize = 0,
    failed: ?[]const u8 = null,
    mismatch: Mismatch = .{},
    zig_action: rec.Action = .start_fight,
    /// The uids Zig's forceStalledLap just marked (holder order), checked against the next recorded step's `stall`.
    stalled: [st.MAX_UNITS]u8 = undefined,
    n_stalled: u8 = 0,

    pub fn stall(ctx: *anyopaque, s: *const st.State) void {
        const self: *NativeCheck = @ptrCast(@alignCast(ctx));
        self.n_stalled = 0;
        for (s.holderOrder()) |i| {
            if (s.units[i].isDead()) continue;
            self.stalled[self.n_stalled] = s.units[i].uid;
            self.n_stalled += 1;
        }
    }

    pub fn step(ctx: *anyopaque, kind: ai.StepKind, action: rec.Action, r0: u32, s: *const st.State, ok: bool, events: []const rec.Event) bool {
        const self: *NativeCheck = @ptrCast(@alignCast(ctx));
        self.zig_action = action;
        if (self.next >= self.game.steps.len) {
            self.failed = "zig made more steps than the recording";
            return false;
        }
        const want = self.game.steps[self.next];
        // forceStalledLap: Zig's marks (since the previous step) must be the recording's.
        const stalled = self.stalled[0..self.n_stalled];
        self.n_stalled = 0;
        if (!std.mem.eql(u8, stalled, want.stall)) {
            self.failed = "forceStalledLap differs";
            return false;
        }
        const want_kind: ai.StepKind = switch (want.action) {
            .advance => .advance,
            .decide => .decide,
            else => .apply,
        };
        if (kind != want_kind) {
            self.failed = "step kind differs";
        } else if (!actionsEqual(action, want.action)) {
            self.failed = "action differs";
        } else if (r0 != want.r0) {
            self.failed = "random state before the step differs";
        } else if (s.rng.state != want.r1) {
            self.failed = "random stream differs";
        } else if (kind != .decide and ok != want.ok) {
            self.failed = "accepted/rejected differs";
        } else if (kind != .decide and !eventsMatch(events, want.events)) {
            self.failed = "events differ";
        } else if (want.digest) |d| {
            if (!state(s, self.ids, d, &self.mismatch)) self.failed = self.mismatch.text();
        }
        if (self.failed != null) return false;
        self.next += 1;
        return true;
    }
};
