//! The fight value net (the server's docs/ai_fight_value_research.md): from one position in a fight, the chance that the
//! side to move wins. A bot seat's rollouts ask it after a few script turns instead of playing the script to the end
//! (rollout.zig `NetLeaf`).
//!
//! A position reaches the net as a record: `write` lays out the battle state's raw numbers, `value` reads them. The
//! training data are the same records, so training and play see the same bytes. The TypeScript reference of `value` is
//! src/simulation/fight_net.ts; the server's src/simulation/fight_value/fight_value.test.ts compares the two.
//!
//! Every living stack becomes a vector (creature, numbers, statuses, spell book, what the whole position adds), the
//! stacks attend to each other with a bias from their distance in steps, and both sides are pooled for the head. The
//! position is seen from the side to move, so left and right play alike. All arithmetic is net_math.zig's.

const std = @import("std");
const state = @import("state.zig");
const engine = @import("engine.zig");
const math = @import("net_math.zig");
const SpinLock = @import("spin_lock.zig").SpinLock;
const State = state.State;
const V = math.V;
const W = math.W;
const sp = math.sp;
const ld = math.ld;
const st = math.st;
const mad = math.mad;
const ln = math.ln;
const Linear = math.Linear;
const Norm = math.Norm;

// ---- the record -----------------------------------------------------------------------------------------------------

/// A record's bytes: the position, then one block a living stack (little-endian).
pub const HEADER_BYTES = 208;
pub const STACK_BYTES = 256;
pub const RECORD_BYTES = HEADER_BYTES + state.MAX_UNITS * STACK_BYTES;
/// Statuses (buffs, debuffs, effects) and spells a stack's block holds; the engine's own limits are lower.
const ROWS = 24;
const BOOK = 10;
/// Where a stack's numbers, statuses and spells begin.
const AT_NUMBERS = 16;
const NUMBER_COUNT = 28;
const AT_ROWS = AT_NUMBERS + 4 * NUMBER_COUNT;
const AT_BOOK = AT_ROWS + 4 * ROWS;
/// No place in a queue, no acting stack.
const NONE = 255;

comptime {
    std.debug.assert(AT_BOOK + 2 * BOOK + 12 == STACK_BYTES);
    std.debug.assert(16 + 6 * 2 * state.GRID == HEADER_BYTES);
}

inline fn put32(out: []u8, at: usize, v: f64) void {
    std.mem.writeInt(u32, out[at..][0..4], @bitCast(@as(f32, @floatCast(v))), .little);
}
inline fn put16(out: []u8, at: usize, v: f64) void {
    const small: f16 = @floatCast(@max(-60000.0, @min(60000.0, v)));
    std.mem.writeInt(u16, out[at..][0..2], @bitCast(small), .little);
}
inline fn byte(v: anytype) u8 {
    return @intCast(@max(0, @min(255, v)));
}

/// Writes the position with `actor` (a unit slot, or below 0) to move. Returns its bytes, 0 when `out` is too small.
pub fn write(s: *const State, actor: i32, out: []u8) usize {
    var stacks: usize = 0;
    for (s.holder[0..s.n_holder]) |ui| stacks += @intFromBool(!s.units[ui].isDead());
    const size = HEADER_BYTES + stacks * STACK_BYTES;
    if (out.len < size) return 0;
    @memset(out[0..size], 0);
    const fight = &s.fight;
    out[0] = @intCast(stacks);
    out[1] = byte(fight.lap);
    out[2] = byte(fight.laps_till_narrowing);
    out[3] = byte(fight.additional_narrowing_laps);
    out[4] = fight.grid_type;
    out[5] = fight.previous_turn_team;
    out[6] = @intFromBool(fight.first_turn_made);
    out[7] = byte(fight.hits_left);
    out[8] = byte(fight.hits_right);
    for ([_]usize{ 1, 2 }, 0..) |team, k| {
        out[9 + 2 * k] = s.setup[team].artifact_t1;
        out[10 + 2 * k] = s.setup[team].artifact_t2;
    }
    out[13] = NONE;
    // Blocked cells, a u16 a column: stones, lava, holes, then vines, smoke and fire walls.
    const GRID = state.GRID;
    for (0..GRID) |x| {
        var kinds: [6]u16 = .{ 0, 0, 0, fight.vine_cells[x], fight.smoke_cells[x], fight.fire_cells[x] };
        for (0..GRID) |y| {
            const bit = @as(u16, 1) << @intCast(y);
            switch (s.grid.board[x][y]) {
                state.BLOCK => kinds[0] |= bit,
                state.LAVA => kinds[1] |= bit,
                state.HOLE => kinds[2] |= bit,
                else => {},
            }
        }
        for (kinds, 0..) |cells, k| std.mem.writeInt(u16, out[16 + 2 * (k * GRID + x) ..][0..2], cells, .little);
    }
    var index: usize = 0;
    for (s.holder[0..s.n_holder]) |ui| {
        const u = &s.units[ui];
        if (u.isDead()) continue;
        const r = out[HEADER_BYTES + index * STACK_BYTES ..][0..STACK_BYTES];
        const base = engine.baseCell(u);
        r[0] = byte(u.creature_id);
        r[1] = u.team;
        r[2] = u.fw;
        r[3] = u.fh;
        r[4] = byte(base.x);
        r[5] = byte(base.y);
        r[6] = u.attack_type;
        r[7] = u.attack_type_selected;
        r[8] = u.movement_type;
        r[9] = u.level;
        const set = @as(state.UnitSet, 1) << @intCast(ui);
        const flags = [_]bool{ u.responded, u.on_hourglass, fight.made & set != 0, fight.hourglass_set & set != 0, fight.replied & set != 0, u.moved_this_turn, u.summoned, ui == actor };
        for (flags, 0..) |on, i| r[10] |= @as(u8, @intFromBool(on)) << @intCast(i);
        r[11] = placeOf(fight.up_next.slice(), ui);
        r[12] = placeOf(fight.hourglass_q.slice(), ui);
        r[13] = u.n_book;
        r[14] = @intFromBool(u.water_shield_spent);
        r[15] = u.n_stolen;
        if (ui == actor) out[13] = @intCast(index);
        const numbers = [NUMBER_COUNT]f64{
            u.amount_alive,      u.amount_died, u.hp,              u.max_hp,            u.steps,             u.steps_mod,
            u.morale,            u.luck,        u.luck_mod,        u.luck_per_turn,     u.initiative,        u.base_armor,
            u.armor_mod,         u.range_armor, u.base_attack,     u.attack_mod,        u.attack_multiplier, u.attack_damage_min,
            u.attack_damage_max, u.range_shots, u.range_shots_mod, u.shot_distance,     u.attack_range,      u.magic_resist,
            u.magic_resist_mod,  u.stack_power, u.syn_power,       u.moved_route_cells,
        };
        for (numbers, 0..) |v, i| put32(r, AT_NUMBERS + 4 * i, v);
        var k: usize = 0;
        inline for (.{ &u.buffs, &u.debuffs, &u.effects }) |list| for (list.items[0..list.len]) |row| {
            if (k == ROWS) break;
            r[AT_ROWS + k] = @as(u8, @backingInt(row.id)) + 1;
            r[AT_ROWS + ROWS + k] = @intFromFloat(@max(0.0, @min(255.0, @round(row.laps))));
            put16(r, AT_ROWS + 2 * ROWS + 2 * k, row.power);
            k += 1;
        };
        for (u.spells[0..@min(u.n_spells, BOOK)], 0..) |spell, i| {
            r[AT_BOOK + i] = spell.spell + 1;
            r[AT_BOOK + BOOK + i] = spell.amount;
        }
        index += 1;
    }
    return size;
}
fn placeOf(queue: []const u8, ui: u8) u8 {
    for (queue, 0..) |q, i| if (q == ui) return @intCast(i);
    return NONE;
}

// ---- the net --------------------------------------------------------------------------------------------------------

/// Log odds that the side to move wins, then of what a search says: here, on average later in this lap and the next, and
/// in the two laps after. Last the casualty lead: its own share of the enemy killed less the share it lost.
pub const OUTPUTS = 5;
const MAX_WIDTH = 128;
const HEADS = 4;
/// Inputs of a stack besides its creature, statuses and spells.
const NUMBERS = 46;
/// Inputs of the whole position besides its artifacts and blocked cells.
const GLOBALS = 9;
/// Rows of the creature (a side), status, spell and artifact tables.
const CREATURES = 60;
const STATUSES = 100;
const SPELLS = 60;
const ARTIFACTS = 24;
/// Rows of the bias tables, for each pair of sides: free cells between two stacks, and those less a stack's steps.
const GAPS = 16;
const REACHES = 15;
comptime {
    // A row's id is its enumeration's value and one, 0 for none.
    std.debug.assert(@typeInfo(state.SpellId).@"enum".field_names.len < STATUSES);
    std.debug.assert(@typeInfo(state.CastSpell).@"enum".field_names.len < SPELLS);
}

const Block = struct {
    n1: Norm,
    n2: Norm,
    qkv: Linear,
    o: Linear,
    gap: []f32,
    mine: []f32,
    theirs: []f32,
    f1: Linear,
    f2: Linear,
    fn init(a: std.mem.Allocator, src: *math.Source, d: usize, hidden: usize) !Block {
        return .{
            .n1 = try Norm.init(a, src, d),
            .n2 = try Norm.init(a, src, d),
            .qkv = try Linear.init(a, src, 3 * d, d),
            .o = try Linear.init(a, src, d, d),
            .gap = try src.copy(a, 4 * GAPS * HEADS),
            .mine = try src.copy(a, 4 * REACHES * HEADS),
            .theirs = try src.copy(a, 4 * REACHES * HEADS),
            .f1 = try Linear.init(a, src, hidden, d),
            .f2 = try Linear.init(a, src, d, hidden),
        };
    }
};

pub const Net = struct {
    arena: std.heap.ArenaAllocator,
    /// Tells its answers from another net's (`Memory`).
    serial: u64,
    width: usize,
    hidden: usize,
    creatures: []f32,
    num1: Linear,
    num2: Linear,
    items: []f32,
    cells: []f32,
    artifacts: []f32,
    globals: Linear,
    blocks: []Block,
    norm: Norm,
    pool: []f32,
    pool_bias: f32,
    head1: Linear,
    head2: Linear,
    /// Which move is best, when the net was given that part.
    moves: ?Moves = null,
};

/// A net from its weights (fight_net.ts `fightNetOrder`), or null when the sizes are not supported or do not match them.
pub fn create(width: usize, layers: usize, expand: usize, weights: []const f32) ?*Net {
    if (width == 0 or width % 32 != 0 or width > MAX_WIDTH or layers == 0 or layers > 6 or expand == 0 or expand > 4) return null;
    const net = math.allocator.create(Net) catch return null;
    net.arena = std.heap.ArenaAllocator.init(math.allocator);
    const whole = fill(net, width, layers, expand * width, weights) catch false;
    if (!whole) {
        destroy(net);
        return null;
    }
    return net;
}
fn fill(net: *Net, d: usize, layers: usize, hidden: usize, weights: []const f32) !bool {
    const a = net.arena.allocator();
    var src = math.Source{ .left = weights };
    net.serial = nextSerial();
    net.width = d;
    net.hidden = hidden;
    net.moves = null;
    net.creatures = try src.copy(a, 2 * CREATURES * d);
    net.num1 = try Linear.init(a, &src, d, NUMBERS);
    net.num2 = try Linear.init(a, &src, d, d);
    net.items = try src.copy(a, (3 * STATUSES + SPELLS) * d);
    net.cells = try src.copy(a, 6 * state.GRID * state.GRID * d);
    net.artifacts = try src.copy(a, 4 * ARTIFACTS * d);
    net.globals = try Linear.init(a, &src, d, GLOBALS);
    net.blocks = try a.alloc(Block, layers);
    for (net.blocks) |*block| block.* = try Block.init(a, &src, d, hidden);
    net.norm = try Norm.init(a, &src, d);
    net.pool = try src.copy(a, d);
    net.pool_bias = (try src.copy(a, 1))[0];
    net.head1 = try Linear.init(a, &src, 2 * d, 4 * d);
    net.head2 = try Linear.init(a, &src, OUTPUTS, 2 * d);
    return !src.short and src.left.len == 0;
}
var serials: u32 = 0;
fn nextSerial() u64 {
    return 1 + @as(u64, @atomicRmw(u32, &serials, .Add, 1, .monotonic));
}
pub fn destroy(net: *Net) void {
    net.arena.deinit();
    math.allocator.destroy(net);
}

inline fn get32(b: []const u8, at: usize) f32 {
    return @bitCast(std.mem.readInt(u32, b[at..][0..4], .little));
}
inline fn get16(b: []const u8, at: usize) f32 {
    return @floatCast(@as(f16, @bitCast(std.mem.readInt(u16, b[at..][0..2], .little))));
}
inline fn number(v: anytype) f32 {
    return @floatFromInt(v);
}
inline fn flag(v: bool) f32 {
    return if (v) 1 else 0;
}
inline fn log2(v: f32) f32 {
    return ln(@max(v, 1e-3)) * 1.44269504088896341;
}
inline fn addRow(d: usize, to: [*]f32, row: [*]const f32, by: f32) void {
    var e: usize = 0;
    while (e < d) : (e += W) st(to + e, mad(ld(row + e), sp(by), ld(to + e)));
}

const Table = [state.MAX_UNITS][state.MAX_UNITS]u8;
const Vectors = [state.MAX_UNITS * MAX_WIDTH]f32;
const Bytes = @Vector(W, u8);

/// What the net reads in a position (`read`); its outputs (`judge`) and its word on the options (`prefer`) start from here.
pub const Reading = struct {
    n: usize,
    actor: usize,
    flip: bool,
    x: Vectors align(64),
    own: [state.MAX_UNITS]bool,
    cx: [state.MAX_UNITS]f32 align(64),
    cy: [state.MAX_UNITS]f32 align(64),
    hw: [state.MAX_UNITS]f32 align(64),
    hh: [state.MAX_UNITS]f32 align(64),
    steps: [state.MAX_UNITS]f32 align(64),
    /// Hit points a stack has left.
    pool: [state.MAX_UNITS]f32,
    /// Its own learned mean with the position, the enemy's, then both plain sums.
    pools: [4 * MAX_WIDTH]f32 align(64),
};

/// The outputs for the side of the acting stack; false when the record is cut short or names no acting stack.
pub fn value(net: *const Net, b: []const u8, out: *[OUTPUTS]f32) bool {
    var r: Reading = undefined;
    if (!read(net, b, &r)) return false;
    judge(net, &r, out);
    return true;
}
/// The outputs, from a reading.
pub fn judge(net: *const Net, r: *const Reading, out: *[OUTPUTS]f32) void {
    const d = net.width;
    var hidden: [2 * MAX_WIDTH]f32 align(64) = undefined;
    net.head1.run(&r.pools, &hidden);
    var e: usize = 0;
    while (e < 2 * d) : (e += W) st(hidden[e..].ptr, math.gelu(ld(hidden[e..].ptr)));
    var last: [W]f32 align(64) = undefined;
    net.head2.run(&hidden, &last);
    out.* = last[0..OUTPUTS].*;
}
/// What a stack is to the first round of attention: its vector, then its query, key and value there. It depends on the
/// stack's block and on what the whole position adds, and most stacks of a search's positions were in earlier ones.
const Stacks = struct {
    const PLACES = 2048;
    const WIDTH = 64;
    keys: [PLACES]u64 = @splat(0),
    known: [PLACES][4 * WIDTH]f32 align(64) = @splat(@splat(0)),
};

/// Reads a record; false when it is cut short or names no acting stack.
pub fn read(net: *const Net, b: []const u8, r: *Reading) bool {
    return readKnowing(net, b, r, null);
}
/// `read`, with the stacks of earlier positions at hand.
fn readKnowing(net: *const Net, b: []const u8, r: *Reading, known: ?*Stacks) bool {
    const d = net.width;
    if (b.len < HEADER_BYTES) return false;
    const n: usize = b[0];
    if (n == 0 or n > state.MAX_UNITS or b[13] >= n or b.len < HEADER_BYTES + n * STACK_BYTES) return false;
    const GRID = state.GRID;
    const side = b[HEADER_BYTES + @as(usize, b[13]) * STACK_BYTES + 1];
    const flip = side == 1;

    // What the whole position adds to every stack.
    var g: [MAX_WIDTH]f32 align(64) = undefined;
    const lap = number(b[1]);
    const globals = [GLOBALS]f32{ @min(lap, 12) / 6, number(b[2]) / 4, @min(number(b[3]), 6) / 3, flag(b[4] == 3), flag(b[4] == 4), flag(b[5] == side), number(b[6]), (number(b[7]) + number(b[8])) / 10, flag(b[1] == 1) };
    net.globals.run(&globals, &g);
    for (0..6) |k| for (0..GRID) |x| {
        // Columns count from the acting side's edge, rows from the nearer edge.
        var bits = std.mem.readInt(u16, b[16 + 2 * (k * GRID + x) ..][0..2], .little);
        const column = if (flip) GRID - 1 - x else x;
        while (bits != 0) : (bits &= bits - 1) {
            const y: usize = @ctz(bits);
            addRow(d, &g, net.cells.ptr + ((k * GRID + column) * GRID + @min(y, GRID - 1 - y)) * d, 1);
        }
    };
    // Its own Tier 1 and Tier 2 artifact, then the enemy's; the record holds RIGHT's (team 1) first.
    for (0..4) |k| {
        const artifact = b[9 + (if (flip) k else (k + 2) % 4)];
        addRow(d, &g, net.artifacts.ptr + (k * ARTIFACTS + @min(artifact, ARTIFACTS - 1)) * d, 1);
    }

    r.n = n;
    r.actor = b[13];
    r.flip = flip;
    const x = &r.x;
    // The stacks no earlier position had, which come first in `numbers` and `hidden`, and where they are kept.
    var fresh: [state.MAX_UNITS]u8 = undefined;
    var n_fresh: usize = 0;
    var keys: [state.MAX_UNITS]u64 = undefined;
    const stacks: ?*Stacks = if (d == Stacks.WIDTH) known else null;
    const about = if (stacks != null) std.hash.Wyhash.hash(net.serial ^ @as(u64, side) << 32, b[16..HEADER_BYTES]) ^ std.hash.Wyhash.hash(1, b[1..13]) else 0;
    var first: [state.MAX_UNITS * 3 * MAX_WIDTH]f32 align(64) = undefined;
    var numbers: [state.MAX_UNITS * NUMBERS]f32 align(64) = undefined;
    const own = &r.own;
    own.* = @splat(false);
    // Centres, half sizes and steps.
    const cx = &r.cx;
    const cy = &r.cy;
    const hw = &r.hw;
    const hh = &r.hh;
    const steps = &r.steps;
    inline for (.{ cx, cy, hw, hh, steps }) |list| list.* = @splat(0);
    for (0..n) |i| {
        const u = b[HEADER_BYTES + i * STACK_BYTES ..][0..STACK_BYTES];
        var v: [NUMBER_COUNT]f32 = undefined;
        for (&v, 0..) |*to, k| to.* = get32(u, AT_NUMBERS + 4 * k);
        own[i] = u[1] == side;
        const fw = number(u[2]);
        const fh = number(u[3]);
        cx[i] = number(u[4]) - (fw - 1) / 2;
        cy[i] = number(u[5]) - (fh - 1) / 2;
        if (flip) cx[i] = GRID - 1 - cx[i];
        hw[i] = fw / 2;
        hh[i] = fh / 2;
        steps[i] = v[4] + v[5];
        const alive = @max(v[0], 1);
        const max_hp = v[3];
        r.pool[i] = @max(v[0] - 1, 0) * max_hp + v[2];
        if (stacks) |s| {
            keys[i] = std.hash.Wyhash.hash(about, u);
            const place: usize = @intCast(keys[i] % Stacks.PLACES);
            if (s.keys[place] == keys[i]) {
                @memcpy(x[i * d ..][0..d], s.known[place][0..d]);
                @memcpy(first[i * 3 * d ..][0 .. 3 * d], s.known[place][d .. 4 * d]);
                continue;
            }
        }
        const queued = u[11] != NONE;
        const on = u[10];
        fresh[n_fresh] = @intCast(i);
        n_fresh += 1;
        numbers[(n_fresh - 1) * NUMBERS ..][0..NUMBERS].* = [NUMBERS]f32{
            log2(alive) / 4,
            (log2(alive) + log2(max_hp)) / 6,
            log2(max_hp) / 4,
            v[2] / @max(max_hp, 1),
            v[1] / @max(v[1] + alive, 1),
            steps[i] / 5,
            v[6] / 10, // morale
            (v[7] + v[8]) / 10, // luck
            v[10] / 5, // initiative
            log2(1 + @max(v[11] + v[12], 0)) / 4, // armor
            log2(1 + @max(v[13], 0)) / 4,
            log2(1 + @max((v[14] + v[15]) * v[16], 0)) / 4, // attack
            log2(1 + alive * (v[17] + v[18]) / 2) / 6, // damage
            (v[18] - v[17]) / @max(v[18] + v[17], 1),
            @min(v[19] + v[20], 20) / 10, // shots
            flag(v[19] > 0),
            v[21] / 10, // shot distance and range
            v[22] / 3,
            (v[23] + v[24]) / 50, // magic resist
            v[25] / 5, // stack and synergy power
            v[26] / 10,
            flag(on & 1 != 0), // answered, waited, moved, waits, replied, walked, summoned
            flag(on & 2 != 0),
            flag(on & 4 != 0),
            flag(on & 8 != 0),
            flag(on & 16 != 0),
            flag(on & 32 != 0),
            flag(on & 64 != 0),
            flag(queued),
            if (queued) number(u[11]) / 10 else 0,
            flag(u[12] > 0),
            @min(number(u[12]), 10) / 10,
            flag(u[14] > 0),
            @min(number(u[15]), 5) / 3,
            fw - 1,
            fh - 1,
            flag(u[7] == 1),
            flag(u[7] == 2),
            flag(u[7] == 3),
            flag(u[7] == 4),
            flag(u[8] == 2),
            number(u[9]) / 4,
            cx[i] / 8 - 1,
            @abs(cy[i] - 7.5) / 8,
            flag(own[i]),
            flag(on & 128 != 0),
        };
    }
    var hidden: Vectors align(64) = undefined;
    net.num1.runAll(n_fresh, &numbers, NUMBERS, &hidden, d);
    for (fresh[0..n_fresh], 0..) |i, at| {
        const u = b[HEADER_BYTES + @as(usize, i) * STACK_BYTES ..][0..STACK_BYTES];
        const h = hidden[at * d ..].ptr;
        // Statuses and spells are weighted rows of one table: a status's presence, strength and shortness, a spell's
        // charges.
        for (0..ROWS) |k| {
            const id: usize = u[AT_ROWS + k];
            if (id == 0) continue;
            const row: usize = @min(id, STATUSES - 1);
            const laps = u[AT_ROWS + ROWS + k];
            const power = get16(u, AT_ROWS + 2 * ROWS + 2 * k);
            addRow(d, h, net.items.ptr + row * d, 1);
            addRow(d, h, net.items.ptr + (row + STATUSES) * d, std.math.copysign(ln(1 + @abs(power)), power) / 4);
            if (laps < 12) addRow(d, h, net.items.ptr + (row + 2 * STATUSES) * d, 1 / @max(number(laps), 1));
        }
        for (0..BOOK) |k| {
            const id: usize = u[AT_BOOK + k];
            const row: usize = @min(id, SPELLS - 1);
            const charges = u[AT_BOOK + BOOK + k];
            if (id != 0 and charges > 0) addRow(d, h, net.items.ptr + (row + 3 * STATUSES) * d, ln(1 + number(charges)));
        }
        var e: usize = 0;
        while (e < d) : (e += W) st(h + e, math.gelu(ld(h + e)));
    }
    var made: Vectors align(64) = undefined;
    net.num2.runAll(n_fresh, &hidden, d, &made, d);
    for (fresh[0..n_fresh], 0..) |f, at| {
        const i: usize = f;
        const creature = net.creatures.ptr + (@min(@as(usize, b[HEADER_BYTES + i * STACK_BYTES]), CREATURES - 1) + CREATURES * @as(usize, @intFromBool(own[i]))) * d;
        var e: usize = 0;
        while (e < d) : (e += W) st(x[i * d + e ..].ptr, ld(made[at * d + e ..].ptr) + ld(creature + e) + ld(g[e..].ptr));
        net.blocks[0].n1.run(x[i * d ..].ptr, hidden[at * d ..].ptr);
    }
    var asked: [state.MAX_UNITS * 3 * MAX_WIDTH]f32 align(64) = undefined;
    net.blocks[0].qkv.runAll(n_fresh, &hidden, d, &asked, 3 * d);
    for (fresh[0..n_fresh], 0..) |f, at| {
        const i: usize = f;
        @memcpy(first[i * 3 * d ..][0 .. 3 * d], asked[at * 3 * d ..][0 .. 3 * d]);
        if (stacks) |s| {
            const place: usize = @intCast(keys[i] % Stacks.PLACES);
            s.keys[place] = keys[i];
            @memcpy(s.known[place][0..d], x[i * d ..][0..d]);
            @memcpy(s.known[place][d .. 4 * d], asked[at * 3 * d ..][0 .. 3 * d]);
        }
    }

    // How every two stacks lie: rows of the bias tables.
    var gap: Table = undefined;
    var mine: Table = undefined;
    var theirs: Table = undefined;
    for (0..n) |i| {
        const from: Bytes = @splat(2 * @as(u8, @intFromBool(own[i])));
        var j: usize = 0;
        while (j < n) : (j += W) {
            const wide = @abs(sp(cx[i]) - ld(cx[j..].ptr)) - sp(hw[i]) - ld(hw[j..].ptr) + sp(1);
            const high = @abs(sp(cy[i]) - ld(cy[j..].ptr)) - sp(hh[i]) - ld(hh[j..].ptr) + sp(1);
            const free = @max(sp(0), @max(wide, high));
            const sides = from + @as(Bytes, @intCast(@intFromBool(@as(@Vector(W, bool), own[j..][0..W].*))));
            gap[i][j..][0..W].* = sides * @as(Bytes, @splat(GAPS)) + rowsOf(free, 0, GAPS);
            mine[i][j..][0..W].* = sides * @as(Bytes, @splat(REACHES)) + rowsOf(free - sp(steps[i]), 7, REACHES);
            theirs[i][j..][0..W].* = sides * @as(Bytes, @splat(REACHES)) + rowsOf(free - ld(steps[j..].ptr), 7, REACHES);
        }
    }
    for (net.blocks, 0..) |*block, at| {
        if (at > 0) {
            for (0..n) |i| block.n1.run(x[i * d ..].ptr, hidden[i * d ..].ptr);
            block.qkv.runAll(n, &hidden, d, &first, 3 * d);
        }
        attend(net, block, n, x, &first, &gap, &mine, &theirs);
    }

    // Each side's learned mean and plain sum, the position with the first.
    const pools = &r.pools;
    pools.* = @splat(0);
    var weight: [state.MAX_UNITS]f32 = undefined;
    var top = [2]f32{ -std.math.inf(f32), -std.math.inf(f32) };
    for (0..n) |i| {
        const one = x[i * d ..].ptr;
        net.norm.run(one, one);
        var s = sp(0);
        var e: usize = 0;
        while (e < d) : (e += W) s = mad(ld(one + e), ld(net.pool.ptr + e), s);
        weight[i] = math.sum8(s) + net.pool_bias;
        const k = @intFromBool(!own[i]);
        top[k] = @max(top[k], weight[i]);
    }
    var total = [2]f32{ 0, 0 };
    for (0..n) |i| {
        const k = @intFromBool(!own[i]);
        weight[i] = @as([W]f32, math.vexp(sp(weight[i] - top[k])))[0];
        total[k] += weight[i];
    }
    for (0..n) |i| {
        const k: usize = @intFromBool(!own[i]);
        addRow(d, pools[k * d ..].ptr, x[i * d ..].ptr, weight[i] / total[k]);
        addRow(d, pools[(2 + k) * d ..].ptr, x[i * d ..].ptr, 0.125);
    }
    addRow(d, pools, &g, 1);
    return true;
}

// ---- which move ------------------------------------------------------------------------------------------------------

pub const OptionKind = enum(u8) { wait = 1, defend, melee, shot, move, stone, throw, spell, other };
/// What a unit may do in its turn, as the net's move part reads it.
pub const Option = struct {
    kind: OptionKind,
    /// The script would do it.
    script: bool = false,
    /// The stack it aims at (its place in the record), or -1.
    target: i16 = -1,
    /// The unit's base cell afterwards, and the cell it aims at.
    to: [2]f32,
    aim: ?[2]f32 = null,
    /// The target's expected damage, whether that kills it, and the spell (state.CastSpell) or -1.
    damage: f32 = 0,
    kills: bool = false,
    spell: i16 = -1,
};
/// Options one call takes.
pub const MOST_OPTIONS = 64;
/// Rows of the kind table (row 0 stays unused).
const KINDS = 10;
const OPTION_NUMBERS = 9;
const MAX_MOVE_WIDTH = 64;

/// The move part: how good each option looks, from the vectors the net made of the stacks.
pub const Moves = struct {
    width: usize,
    heads: usize,
    hidden: usize,
    position: Linear,
    actor: Linear,
    target: Linear,
    kinds: []f32,
    spells: []f32,
    numbers: Linear,
    n1: Norm,
    q: Linear,
    kv: Linear,
    o: Linear,
    gap: []f32,
    mine: []f32,
    theirs: []f32,
    aim: []f32,
    n2: Norm,
    f1: Linear,
    f2: Linear,
    out: Linear,
    /// How far apart two scores lie for a difference of one in the odds they were trained on.
    scale: f32,
    fn init(a: std.mem.Allocator, src: *math.Source, d: usize, width: usize, heads: usize, expand: usize) !Moves {
        return .{
            .width = width,
            .heads = heads,
            .hidden = expand * width,
            .position = try Linear.init(a, src, width, 2 * d),
            .actor = try Linear.init(a, src, width, d),
            .target = try Linear.init(a, src, width, d),
            .kinds = try src.copy(a, KINDS * width),
            .spells = try src.copy(a, (@typeInfo(state.CastSpell).@"enum".field_names.len + 1) * width),
            .numbers = try Linear.init(a, src, width, OPTION_NUMBERS),
            .n1 = try Norm.init(a, src, width),
            .q = try Linear.init(a, src, width, width),
            .kv = try Linear.init(a, src, 2 * width, d),
            .o = try Linear.init(a, src, width, width),
            .gap = try src.copy(a, 3 * GAPS * heads),
            .mine = try src.copy(a, 3 * REACHES * heads),
            .theirs = try src.copy(a, 3 * REACHES * heads),
            .aim = try src.copy(a, (3 * GAPS + 1) * heads),
            .n2 = try Norm.init(a, src, width),
            .f1 = try Linear.init(a, src, expand * width, width),
            .f2 = try Linear.init(a, src, width, expand * width),
            .out = try Linear.init(a, src, 1, width),
            .scale = (try src.copy(a, 1))[0],
        };
    }
};
/// Gives a net its move part; false when the sizes are not supported or do not fit the weights.
pub fn giveMoves(net: *Net, width: usize, heads: usize, expand: usize, weights: []const f32) bool {
    if (width == 0 or width % 16 != 0 or width > MAX_MOVE_WIDTH or heads == 0 or heads > 8 or width % heads != 0 or width / heads % W != 0 or expand == 0 or expand > 4) return false;
    var src = math.Source{ .left = weights };
    const moves = Moves.init(net.arena.allocator(), &src, net.width, width, heads, expand) catch return false;
    if (src.short or src.left.len != 0) return false;
    net.moves = moves;
    net.serial = nextSerial();
    return true;
}

/// Scores the options, higher is better; differences times `Moves.scale` are win chances. Nothing without a move part.
pub fn prefer(net: *const Net, r: *const Reading, options: []const Option, out: []f32) bool {
    const m = if (net.moves) |*moves| moves else return false;
    const count = options.len;
    if (count == 0 or count > MOST_OPTIONS or out.len < count) return false;
    const d = net.width;
    const a = m.width;
    const n = r.n;
    const heads = m.heads;
    const part = a / heads;
    const me = r.actor;
    var base: [MAX_MOVE_WIDTH]f32 align(64) = undefined;
    var add: [MOST_OPTIONS * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    m.position.run(&r.pools, &base);
    m.actor.run(r.x[me * d ..].ptr, &add);
    addRow(a, &base, &add, 1);
    var targets: [state.MAX_UNITS * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    m.target.runAll(n, &r.x, d, &targets, a);
    var z: [MOST_OPTIONS * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    var tmp: [MOST_OPTIONS * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    var numbers: [MOST_OPTIONS * OPTION_NUMBERS]f32 = undefined;
    // How every option lies to every stack: rows of the bias tables.
    var gap: [MOST_OPTIONS][state.MAX_UNITS]u8 = undefined;
    var mine: [MOST_OPTIONS][state.MAX_UNITS]u8 = undefined;
    var theirs: [MOST_OPTIONS][state.MAX_UNITS]u8 = undefined;
    var aims: [MOST_OPTIONS][state.MAX_UNITS]u8 = undefined;
    var sides: [state.MAX_UNITS]u8 = @splat(0);
    for (0..n) |j| sides[j] = if (j == me) 2 else @intFromBool(r.own[j]);
    const GRID = state.GRID;
    for (options, 0..) |*option, i| {
        const turned = struct {
            fn x(flip: bool, v: f32) f32 {
                return if (flip) GRID - 1 - v else v;
            }
        }.x;
        const tx = turned(r.flip, option.to[0] - (r.hw[me] - 0.5));
        const ty = option.to[1] - (r.hh[me] - 0.5);
        const known = option.target >= 0;
        const pool: f32 = if (known) r.pool[@intCast(option.target)] else 1;
        const damage = @max(option.damage, 0);
        const walk = @max(@abs(tx - r.cx[me]), @abs(ty - r.cy[me]));
        numbers[i * OPTION_NUMBERS ..][0..OPTION_NUMBERS].* = [OPTION_NUMBERS]f32{
            log2(1 + damage) / 8,
            @min(damage / @max(pool, 1), 1.5),
            flag(option.kills),
            @min(walk / @max(r.steps[me], 1), 1.5),
            tx / 8 - 1,
            @abs(ty - 7.5) / 8,
            flag(known),
            flag(option.aim != null),
            flag(option.script),
        };
        var j: usize = 0;
        while (j < n) : (j += W) {
            const side = @as(Bytes, sides[j..][0..W].*);
            const wide = @abs(sp(tx) - ld(r.cx[j..].ptr)) - sp(r.hw[me]) - ld(r.hw[j..].ptr) + sp(1);
            const high = @abs(sp(ty) - ld(r.cy[j..].ptr)) - sp(r.hh[me]) - ld(r.hh[j..].ptr) + sp(1);
            const free = @max(sp(0), @max(wide, high));
            gap[i][j..][0..W].* = side * @as(Bytes, @splat(GAPS)) + rowsOf(free, 0, GAPS);
            mine[i][j..][0..W].* = side * @as(Bytes, @splat(REACHES)) + rowsOf(free - ld(r.steps[j..].ptr), 7, REACHES);
            theirs[i][j..][0..W].* = side * @as(Bytes, @splat(REACHES)) + rowsOf(free - sp(r.steps[me]), 7, REACHES);
            aims[i][j..][0..W].* = if (option.aim) |aim| at: {
                const w = @abs(sp(turned(r.flip, aim[0])) - ld(r.cx[j..].ptr)) - sp(0.5) - ld(r.hw[j..].ptr) + sp(1);
                const h = @abs(sp(aim[1]) - ld(r.cy[j..].ptr)) - sp(0.5) - ld(r.hh[j..].ptr) + sp(1);
                break :at side * @as(Bytes, @splat(GAPS)) + rowsOf(@max(sp(0), @max(w, h)), 0, GAPS);
            } else @as(Bytes, @splat(3 * GAPS));
        }
    }
    m.numbers.runAll(count, &numbers, OPTION_NUMBERS, &z, a);
    for (options, 0..) |*option, i| {
        const to = z[i * a ..].ptr;
        addRow(a, to, &base, 1);
        addRow(a, to, m.kinds.ptr + @as(usize, @backingInt(option.kind)) * a, 1);
        addRow(a, to, m.spells.ptr + @as(usize, @intCast(option.spell + 1)) * a, 1);
        if (option.target >= 0) addRow(a, to, targets[@as(usize, @intCast(option.target)) * a ..].ptr, 1);
        m.n1.run(to, tmp[i * a ..].ptr);
    }
    var q: [MOST_OPTIONS * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    m.q.runAll(count, &tmp, a, &q, a);
    var kv: [state.MAX_UNITS * 2 * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    m.kv.runAll(n, &r.x, d, &kv, 2 * a);
    const columns = (n + W - 1) / W * W;
    var keys: [MAX_MOVE_WIDTH * state.MAX_UNITS]f32 align(64) = @splat(0);
    var score: [MOST_OPTIONS * state.MAX_UNITS]f32 align(64) = undefined;
    const by = 1.0 / @sqrt(number(part));
    for (0..heads) |head| {
        for (0..n) |j| for (0..part) |e| {
            keys[e * columns + j] = kv[j * 2 * a + head * part + e];
        };
        math.multiply(count, part, columns, q[head * part ..].ptr, a, &keys, columns, null, &score, columns);
        for (0..count) |i| {
            const row = score[i * columns ..].ptr;
            for (0..n) |j| row[j] = row[j] * by + m.gap[@as(usize, gap[i][j]) * heads + head] + m.mine[@as(usize, mine[i][j]) * heads + head] + m.theirs[@as(usize, theirs[i][j]) * heads + head] + m.aim[@as(usize, aims[i][j]) * heads + head];
            shares(row, n, columns);
        }
        math.multiply(count, n, part, &score, columns, kv[a + head * part ..].ptr, 2 * a, null, tmp[head * part ..].ptr, a);
    }
    m.o.runAll(count, &tmp, a, &add, a);
    for (0..count) |i| {
        addRow(a, z[i * a ..].ptr, add[i * a ..].ptr, 1);
        m.n2.run(z[i * a ..].ptr, tmp[i * a ..].ptr);
    }
    var hidden: [MOST_OPTIONS * 4 * MAX_MOVE_WIDTH]f32 align(64) = undefined;
    m.f1.runAll(count, &tmp, a, &hidden, m.hidden);
    var e: usize = 0;
    while (e < count * m.hidden) : (e += W) st(hidden[e..].ptr, math.gelu(ld(hidden[e..].ptr)));
    m.f2.runAll(count, &hidden, m.hidden, &add, a);
    for (0..count) |i| {
        addRow(a, z[i * a ..].ptr, add[i * a ..].ptr, 1);
        var last: [W]f32 align(64) = undefined;
        m.out.run(z[i * a ..].ptr, &last);
        out[i] = last[0];
    }
    return true;
}

/// A row of `n` scores into shares that sum to one; the rest of its `columns` get none.
inline fn shares(row: [*]f32, n: usize, columns: usize) void {
    for (n..columns) |j| row[j] = -std.math.inf(f32);
    var highest = ld(row);
    var j: usize = W;
    while (j < columns) : (j += W) highest = @max(highest, ld(row + j));
    const top = sp(@reduce(.Max, highest));
    var total = sp(0);
    j = 0;
    while (j < columns) : (j += W) {
        const e = ld(row + j) - top;
        const share = @select(f32, e < sp(-86.0), sp(0.0), math.vexp(e));
        total += share;
        st(row + j, share);
    }
    const inverse = sp(1.0 / math.sum8(total));
    j = 0;
    while (j < columns) : (j += W) st(row + j, ld(row + j) * inverse);
}

/// The table row of a distance: rounded half to even as in training, then shifted and kept inside the table.
inline fn rowsOf(v: V, shift: f32, rows: f32) Bytes {
    const down = @floor(v);
    const rest = v - down;
    const half = down * sp(0.5);
    const up = @select(bool, rest == sp(0.5), half != @floor(half), rest > sp(0.5));
    const whole = @select(f32, up, down + sp(1), down);
    return @intCast(@as(@Vector(W, i32), @trunc(@min(@max(whole + sp(shift), sp(0)), sp(rows - 1)))));
}

/// A round of attention: `qkv` holds every stack's query, key and value.
fn attend(net: *const Net, block: *const Block, n: usize, x: *Vectors, qkv: []const f32, gap: *const Table, mine: *const Table, theirs: *const Table) void {
    const d = net.width;
    const part = d / HEADS;
    const scale = 1.0 / @sqrt(number(part));
    var tmp: Vectors align(64) = undefined;
    // A head at a time: every stack's scores of all stacks, their shares, and the mix of values.
    const columns = (n + W - 1) / W * W;
    var keys: [MAX_WIDTH / HEADS * state.MAX_UNITS]f32 align(64) = @splat(0);
    var score: [state.MAX_UNITS * state.MAX_UNITS]f32 align(64) = undefined;
    for (0..HEADS) |head| {
        for (0..n) |j| {
            const key = qkv[j * 3 * d + d + head * part ..];
            for (0..part) |e| keys[e * columns + j] = key[e];
        }
        math.multiply(n, part, columns, qkv[head * part ..].ptr, 3 * d, &keys, columns, null, &score, columns);
        for (0..n) |i| {
            const row = score[i * columns ..].ptr;
            for (0..n) |j| row[j] = row[j] * scale + block.gap[@as(usize, gap[i][j]) * HEADS + head] + block.mine[@as(usize, mine[i][j]) * HEADS + head] + block.theirs[@as(usize, theirs[i][j]) * HEADS + head];
            shares(row, n, columns);
        }
        math.multiply(n, n, part, &score, columns, qkv[2 * d + head * part ..].ptr, 3 * d, null, tmp[head * part ..].ptr, d);
    }
    var add: Vectors align(64) = undefined;
    block.o.runAll(n, &tmp, d, &add, d);
    for (0..n) |i| {
        addRow(d, x[i * d ..].ptr, add[i * d ..].ptr, 1);
        block.n2.run(x[i * d ..].ptr, tmp[i * d ..].ptr);
    }
    var hidden: [state.MAX_UNITS * 4 * MAX_WIDTH]f32 align(64) = undefined;
    block.f1.runAll(n, &tmp, d, &hidden, net.hidden);
    var e: usize = 0;
    while (e < n * net.hidden) : (e += W) st(hidden[e..].ptr, math.gelu(ld(hidden[e..].ptr)));
    block.f2.runAll(n, &hidden, net.hidden, &add, d);
    for (0..n) |i| addRow(d, x[i * d ..].ptr, add[i * d ..].ptr, 1);
}

// ---- what it has said before ----------------------------------------------------------------------------------------

/// One position at a time, asked through a memory of earlier answers: a quarter of a search's positions repeat, and
/// reading one is most of a rollout's work. The answers are the net's own to the bit.
pub const Memory = struct {
    const ANSWERS = 8192;
    const SCORES = 2048;
    net: ?*const Net = null,
    record: [RECORD_BYTES]u8 = @splat(0),
    len: usize = 0,
    /// The record's hash, begun with the net's serial number.
    key: u64 = 0,
    /// Whether `reading` holds the record.
    held: bool = false,
    reading: Reading = undefined,
    stacks: Stacks = .{},
    answers: [ANSWERS]struct { key: u64 = 0, said: [OUTPUTS]f32 = @splat(0) } = @splat(.{}),
    scores: [SCORES]struct { key: u64 = 0, said: [MOST_OPTIONS]f32 = @splat(0) } = @splat(.{}),

    /// Takes the position with `actor` to move.
    pub fn look(m: *Memory, net: *const Net, s: *const State, actor: i32) void {
        m.take(net, write(s, actor, &m.record));
    }
    fn take(m: *Memory, net: *const Net, len: usize) void {
        m.net = net;
        m.len = len;
        m.key = std.hash.Wyhash.hash(net.serial, m.record[0..len]);
        m.held = false;
    }
    fn hold(m: *Memory) bool {
        if (!m.held) m.held = readKnowing(m.net.?, m.record[0..m.len], &m.reading, &m.stacks);
        return m.held;
    }
    /// `judge` of the position; null when it names no acting stack.
    pub fn judged(m: *Memory) ?[OUTPUTS]f32 {
        const place = &m.answers[@intCast(m.key % ANSWERS)];
        if (place.key != m.key) {
            if (!m.hold()) return null;
            judge(m.net.?, &m.reading, &place.said);
            place.key = m.key;
        }
        return place.said;
    }
    /// `prefer` in the position.
    pub fn preferred(m: *Memory, options: []const Option, out: []f32) bool {
        if (options.len > MOST_OPTIONS) return false;
        var told: [MOST_OPTIONS][10]f32 = undefined;
        for (options, told[0..options.len]) |*o, *to| {
            const aim = o.aim orelse [2]f32{ 99, 99 };
            to.* = .{ number(@backingInt(o.kind)), flag(o.script), number(o.target), o.to[0], o.to[1], aim[0], aim[1], o.damage, flag(o.kills), number(o.spell) };
        }
        const key = std.hash.Wyhash.hash(m.key, std.mem.sliceAsBytes(told[0..options.len]));
        const place = &m.scores[@intCast(key % SCORES)];
        if (place.key != key) {
            if (!m.hold() or !prefer(m.net.?, &m.reading, options, &place.said)) return false;
            place.key = key;
        }
        @memcpy(out[0..options.len], place.said[0..options.len]);
        return true;
    }
};
threadlocal var memories: [1]Memory = .{.{}};
/// The thread's memory.
pub fn threadMemory() *Memory {
    return &memories[0];
}

// ---- the process's nets ---------------------------------------------------------------------------------------------

/// The live net: three u32 (width, layers, expand), then its weights as 16-bit floats, all little-endian. Its move part:
/// the same with width, heads and expand.
const LIVE = @embedFile("fight_net_v1.bin");
const LIVE_MOVES = @embedFile("fight_moves_v1.bin");
/// Its name in the build info; a search that wants another net does not use this library's.
pub const LIVE_NAME = "fvn-v1";

var lock: SpinLock = .{};
var live: ?*Net = null;
/// Further nets, by id from 1 (research and tests).
var nets: [8]?*Net = @splat(null);

/// The net a request names, read from the library's own weights on first use for id 0; null for an unknown id.
pub fn find(id: u32) ?*const Net {
    lock.lock();
    defer lock.unlock();
    if (id > nets.len) return null;
    if (id > 0) return nets[id - 1];
    if (live == null) live = readLive() catch null;
    return live;
}
fn readLive() !?*Net {
    const net = blk: {
        const size, const weights = try unpack(LIVE);
        defer math.allocator.free(weights);
        break :blk create(size[0], size[1], size[2], weights) orelse return null;
    };
    const size, const weights = try unpack(LIVE_MOVES);
    defer math.allocator.free(weights);
    if (giveMoves(net, size[0], size[1], size[2], weights)) return net;
    destroy(net);
    return null;
}
fn unpack(file: []const u8) !struct { [3]u32, []f32 } {
    var size: [3]u32 = undefined;
    for (&size, 0..) |*v, i| v.* = std.mem.readInt(u32, file[4 * i ..][0..4], .little);
    const half = file[12..];
    const weights = try math.allocator.alloc(f32, half.len / 2);
    for (weights, 0..) |*w, i| w.* = get16(half, 2 * i);
    return .{ size, weights };
}
/// The id of a new net, or 0 when it was refused or every place is taken.
pub fn register(width: usize, layers: usize, expand: usize, weights: []const f32) u32 {
    lock.lock();
    defer lock.unlock();
    for (&nets, 1..) |*place, id| if (place.* == null) {
        place.* = create(width, layers, expand, weights) orelse return 0;
        return @intCast(id);
    };
    return 0;
}
/// Gives net `id` its move part.
pub fn registerMoves(id: u32, width: usize, heads: usize, expand: usize, weights: []const f32) bool {
    const net = find(id) orelse return false;
    lock.lock();
    defer lock.unlock();
    return giveMoves(@constCast(net), width, heads, expand, weights);
}
/// Frees a registered net, which no rollout may still use.
pub fn release(id: u32) void {
    lock.lock();
    defer lock.unlock();
    if (id == 0 or id > nets.len) return;
    if (nets[id - 1]) |net| destroy(net);
    nets[id - 1] = null;
}

/// Two stacks face to face: an Orc of LEFT to move against a Wolf Rider, `gap` columns away.
fn testRecord(gap: u8) [HEADER_BYTES + 2 * STACK_BYTES]u8 {
    var b: [HEADER_BYTES + 2 * STACK_BYTES]u8 = @splat(0);
    b[0] = 2;
    b[1] = 1;
    b[4] = 1;
    for (0..2) |i| {
        const u = b[HEADER_BYTES + i * STACK_BYTES ..][0..STACK_BYTES];
        @memcpy(u[0..12], &[12]u8{ @intCast(1 + 12 * i), @intCast(2 - i), 1, 1, @intCast(4 + gap * i), 6, 1, 1, 1, 1, if (i == 0) 128 else 0, 0 });
        for ([_]f64{ 20, 0, 9, 10, 4, 0, 5, 3, 0, 0, 3, 8, 0, 8, 9, 0, 1, 2, 4 }, 0..) |v, k| put32(u, AT_NUMBERS + 4 * k, v);
    }
    return b;
}

test "the library's own net reads a position and refuses a broken one" {
    const net = find(0).?;
    try std.testing.expectEqual(net, find(0).?);
    var b = testRecord(7);
    var out: [OUTPUTS]f32 = undefined;
    try std.testing.expect(value(net, &b, &out));
    var again: [OUTPUTS]f32 = undefined;
    try std.testing.expect(value(net, &b, &again));
    try std.testing.expectEqualSlices(f32, &out, &again);
    for (out) |v| try std.testing.expect(std.math.isFinite(v));
    // A cut record, an acting stack that is not there, no stacks.
    try std.testing.expect(!value(net, b[0 .. b.len - 1], &out));
    b[13] = 2;
    try std.testing.expect(!value(net, &b, &out));
    b[13] = 0;
    b[0] = 0;
    try std.testing.expect(!value(net, &b, &out));
}

test "its move part strikes an enemy at hand before it walks away, and takes no more options than it has room for" {
    const net = find(0).?;
    const b = testRecord(1);
    var reading: Reading = undefined;
    try std.testing.expect(read(net, &b, &reading));
    const options = [_]Option{
        .{ .kind = .wait, .to = .{ 4, 6 } },
        .{ .kind = .melee, .script = true, .target = 1, .to = .{ 4, 6 }, .aim = .{ 5, 6 }, .damage = 60 },
        .{ .kind = .move, .to = .{ 1, 6 } },
    };
    var scores: [MOST_OPTIONS]f32 = undefined;
    try std.testing.expect(prefer(net, &reading, &options, &scores));
    try std.testing.expect(scores[1] > scores[0] and scores[1] > scores[2]);
    try std.testing.expect(!prefer(net, &reading, options[0..0], &scores));
    const crowd: [MOST_OPTIONS + 1]Option = @splat(options[0]);
    try std.testing.expect(!prefer(net, &reading, &crowd, &scores));
}

test "the memory gives the net's own answers, each net's and each move part's its own" {
    const memory = try std.testing.allocator.create(Memory);
    defer std.testing.allocator.destroy(memory);
    memory.* = .{};
    const options = [_]Option{
        .{ .kind = .wait, .to = .{ 4, 6 } },
        .{ .kind = .melee, .script = true, .target = 1, .to = .{ 4, 6 }, .aim = .{ 5, 6 }, .damage = 60 },
        .{ .kind = .move, .to = .{ 1, 6 } },
    };
    const weights = try std.testing.allocator.alloc(f32, 245_126);
    defer std.testing.allocator.free(weights);
    @memset(weights, 0.01);
    const id = register(64, 2, 2, weights);
    defer release(id);
    const first = find(0).?;
    const other = @constCast(find(id).?);
    const sizes, const part = try unpack(LIVE_MOVES);
    defer math.allocator.free(part);
    // Two distances and both stacks to act, each seen again after the others, under two nets; the second one's move part
    // changes on the way.
    for (0..16) |turn| {
        if (turn == 0 or turn == 12) {
            if (turn == 12) part[0] += 1;
            try std.testing.expect(giveMoves(other, sizes[0], sizes[1], sizes[2], part));
        }
        const net = if (turn & 4 == 0) first else other;
        var b = testRecord(if (turn & 1 == 0) 1 else 7);
        b[13] = @intCast(turn >> 1 & 1);
        var reading: Reading = undefined;
        try std.testing.expect(read(net, &b, &reading));
        var said: [OUTPUTS]f32 = undefined;
        judge(net, &reading, &said);
        for (0..2) |_| {
            @memcpy(memory.record[0..b.len], &b);
            memory.take(net, b.len);
            try std.testing.expectEqualSlices(f32, &said, &memory.judged().?);
            for ([_][]const Option{ &options, options[0..2], options[1..] }) |list| {
                var liked: [MOST_OPTIONS]f32 = undefined;
                var remembered: [MOST_OPTIONS]f32 = undefined;
                try std.testing.expect(prefer(net, &reading, list, &liked) and memory.preferred(list, &remembered));
                try std.testing.expectEqualSlices(f32, liked[0..list.len], remembered[0..list.len]);
            }
        }
    }
    // A record that names no acting stack has no answer, in memory or out of it.
    memory.record[13] = 2;
    memory.take(first, memory.len);
    try std.testing.expect(memory.judged() == null);
}

test "nets are registered by id and refused with other sizes" {
    const weights = try std.testing.allocator.alloc(f32, 245_126);
    defer std.testing.allocator.free(weights);
    @memset(weights, 0);
    const id = register(64, 2, 2, weights);
    try std.testing.expect(id > 0 and find(id) != null);
    // Without a move part a net scores no options, and a part must fit its sizes.
    const b = testRecord(7);
    var reading: Reading = undefined;
    var score: [1]f32 = undefined;
    try std.testing.expect(read(find(id).?, &b, &reading));
    try std.testing.expect(!prefer(find(id).?, &reading, &.{.{ .kind = .wait, .to = .{ 4, 6 } }}, &score));
    try std.testing.expect(!registerMoves(id, 32, 4, 2, weights[0..100]));
    release(id);
    try std.testing.expect(find(id) == null);
    try std.testing.expectEqual(@as(u32, 0), register(64, 2, 2, weights[1..]));
    try std.testing.expectEqual(@as(u32, 0), register(60, 2, 2, weights));
    try std.testing.expect(find(99) == null);
}
