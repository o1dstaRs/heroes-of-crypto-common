//! The setup value net (docs in the server's docs/ai_setup_value_research.md): from both sides' openings, the chance that
//! LEFT wins. The TypeScript reference is src/simulation/setup_net.ts, the binding zig/ffi/setup_net.ts; the server's
//! src/simulation/setup_value/setup_value.test.ts compares the two.
//!
//! A side's stacks become vectors (creature, numbers, cell, the side's upgrades, artifacts, doctrine, synergies and map),
//! attend to each other (`selfs` layers), then to the enemy's stacks (one layer), and are pooled; the head reads both sides
//! and is antisymmetric in them up to a bias a map. What depends on one side only is a `Side`, so a setup search reads each
//! imagined enemy once.
//!
//! All arithmetic is f32 with explicit vectors and fused multiply-adds in a fixed order, so every host gives the same bits.

const std = @import("std");
const builtin = @import("builtin");

const alloc = if (builtin.cpu.arch.isWasm()) std.heap.wasm_allocator else std.heap.smp_allocator;

/// Stacks a side (the most a placement allows).
pub const MAX_STACKS = 14;
/// Numbers a stack (setup_net.ts `encodeSetupSide`).
pub const NUMBERS = 17;
/// A side's bytes: both artifacts, the doctrine, six upgrade levels, four synergies, the map.
pub const SIDE_BYTES = 14;
/// Artifact barrels a side (Barrel Barricade deploys two).
pub const MAX_BARRELS = 4;
/// Outputs a net may have.
pub const MAX_OUTPUTS = 8;
/// The kind of a lava cell in a terrain (the grid's own value); every other blocked cell counts as a stone.
const LAVA = -3;

const W = 8;
const V = @Vector(W, f32);
const MAX_WIDTH = 128;
const HEADS = 4;
const PAIR_HIDDEN = 24;
/// Pair numbers of the enemy layer: nine geometric ones, the stones and the lava between the two stacks.
const ENEMY_PAIR = 11;
const FREE = [_]usize{ 60, 20, 20, 4, 30, 48, 3 };

inline fn sp(x: f32) V {
    return @splat(x);
}
inline fn ld(p: [*]const f32) V {
    return p[0..W].*;
}
inline fn st(p: [*]f32, v: V) void {
    p[0..W].* = v;
}
inline fn mad(a: V, b: V, c: V) V {
    return @mulAdd(V, a, b, c);
}

/// e^x with a relative error of about 1e-7.
inline fn vexp(x0: V) V {
    const x = @min(@max(x0, sp(-87.0)), sp(88.0));
    const n = @round(x * sp(1.44269504088896341));
    var r = mad(n, sp(-0.693359375), x);
    r = mad(n, sp(2.12194440e-4), r);
    var p = sp(1.9875691500e-4);
    p = mad(p, r, sp(1.3981999507e-3));
    p = mad(p, r, sp(8.3334519073e-3));
    p = mad(p, r, sp(4.1665795894e-2));
    p = mad(p, r, sp(1.6666665459e-1));
    p = mad(p, r, sp(5.0000001201e-1));
    p = mad(p, r * r, r) + sp(1.0);
    const exponent: @Vector(W, i32) = @as(@Vector(W, i32), @trunc(n)) + @as(@Vector(W, i32), @splat(127));
    return p * @as(V, @bitCast(exponent << @as(@Vector(W, u5), @splat(23))));
}
inline fn vtanh(x: V) V {
    return sp(1.0) - sp(2.0) / (vexp(x + x) + sp(1.0));
}
/// x * Phi(x), with the error function of Abramowitz and Stegun 7.1.26 (error 1.5e-7).
inline fn gelu(x: V) V {
    const y = x * sp(0.70710678118654752);
    const a = @abs(y);
    const t = sp(1.0) / mad(a, sp(0.3275911), sp(1.0));
    var p = sp(1.061405429);
    p = mad(p, t, sp(-1.453152027));
    p = mad(p, t, sp(1.421413741));
    p = mad(p, t, sp(-0.284496736));
    p = mad(p, t, sp(0.254829592));
    const e = sp(1.0) - p * t * vexp(-(y * y));
    return x * sp(0.5) * (sp(1.0) + @select(f32, y < sp(0.0), -e, e));
}
inline fn sum8(v: V) f32 {
    // A fixed order: @reduce's may differ between hosts.
    const a = @as([W]f32, v);
    return ((a[0] + a[4]) + (a[2] + a[6])) + ((a[1] + a[5]) + (a[3] + a[7]));
}

/// The next weights of a flat list; `short` once it ran out.
const Source = struct {
    left: []const f32,
    short: bool = false,
    fn take(self: *Source, n: usize) []const f32 {
        if (self.left.len < n) {
            self.short = true;
            return self.left[0..0];
        }
        defer self.left = self.left[n..];
        return self.left[0..n];
    }
    fn copy(self: *Source, a: std.mem.Allocator, n: usize) ![]f32 {
        const from = self.take(n);
        const out = try a.alloc(f32, n);
        @memset(out, 0);
        @memcpy(out[0..from.len], from);
        return out;
    }
};

/// `m` outputs from `n` inputs; the weights lie by input, the outputs padded to whole vectors.
const Linear = struct {
    w: []f32,
    b: []f32,
    n: usize,
    rows: usize,
    fn init(a: std.mem.Allocator, src: *Source, m: usize, n: usize) !Linear {
        const rows = (m + W - 1) / W * W;
        const w = try a.alloc(f32, rows * n);
        const b = try a.alloc(f32, rows);
        @memset(w, 0);
        @memset(b, 0);
        const from = src.take(m * n);
        if (from.len > 0) for (0..m) |i| for (0..n) |j| {
            w[j * rows + i] = from[i * n + j];
        };
        for (src.take(m), 0..) |v, i| b[i] = v;
        return .{ .w = w, .b = b, .n = n, .rows = rows };
    }
    inline fn run(l: *const Linear, x: [*]const f32, out: [*]f32) void {
        var at: usize = 0;
        while (at + 4 * W <= l.rows) : (at += 4 * W) l.block(4, x, out, at);
        while (at < l.rows) : (at += W) l.block(1, x, out, at);
    }
    /// `k` output vectors at a time, so their sums stay in registers.
    inline fn block(l: *const Linear, comptime k: usize, x: [*]const f32, out: [*]f32, at: usize) void {
        var s: [k]V = undefined;
        inline for (0..k) |i| s[i] = ld(l.b.ptr + at + i * W);
        var row = l.w.ptr + at;
        for (0..l.n) |j| {
            const v = sp(x[j]);
            inline for (0..k) |i| s[i] = mad(v, ld(row + i * W), s[i]);
            row += l.rows;
        }
        inline for (0..k) |i| st(out + at + i * W, s[i]);
    }
};
const Norm = struct {
    w: []f32,
    b: []f32,
    fn init(a: std.mem.Allocator, src: *Source, d: usize) !Norm {
        return .{ .w = try src.copy(a, d), .b = try src.copy(a, d) };
    }
    inline fn run(n: *const Norm, x: [*]const f32, out: [*]f32) void {
        const d = n.w.len;
        const count: f32 = @floatFromInt(d);
        var total = sp(0);
        var i: usize = 0;
        while (i < d) : (i += W) total += ld(x + i);
        const mean = sp(sum8(total) / count);
        var squares = sp(0);
        i = 0;
        while (i < d) : (i += W) {
            const e = ld(x + i) - mean;
            squares = mad(e, e, squares);
        }
        const s = sp(1.0 / @sqrt(sum8(squares) / count + 1e-5));
        i = 0;
        while (i < d) : (i += W) st(out + i, mad((ld(x + i) - mean) * s, ld(n.w.ptr + i), ld(n.b.ptr + i)));
    }
};
const Attention = struct {
    n1: Norm,
    nk: Norm,
    q: Linear,
    k: Linear,
    o: Linear,
    b0: Linear,
    b2: Linear,
    n2: Norm,
    f0: Linear,
    f3: Linear,
    fn init(a: std.mem.Allocator, src: *Source, d: usize, pair: usize) !Attention {
        return .{
            .n1 = try Norm.init(a, src, d),
            .nk = try Norm.init(a, src, d),
            .q = try Linear.init(a, src, d, d),
            .k = try Linear.init(a, src, 2 * d, d),
            .o = try Linear.init(a, src, d, d),
            .b0 = try Linear.init(a, src, PAIR_HIDDEN, pair),
            .b2 = try Linear.init(a, src, 2 * HEADS, PAIR_HIDDEN),
            .n2 = try Norm.init(a, src, d),
            .f0 = try Linear.init(a, src, 2 * d, d),
            .f3 = try Linear.init(a, src, d, 2 * d),
        };
    }
    fn queries(l: *const Attention, d: usize, x: [*]const f32, n: usize, out: [*]f32) void {
        var tmp: [MAX_WIDTH]f32 align(64) = undefined;
        for (0..n) |i| {
            l.n1.run(x + i * d, &tmp);
            l.q.run(&tmp, out + i * d);
        }
    }
    fn keys(l: *const Attention, d: usize, x: [*]const f32, n: usize, out: [*]f32) void {
        var tmp: [MAX_WIDTH]f32 align(64) = undefined;
        for (0..n) |i| {
            l.nk.run(x + i * d, &tmp);
            l.k.run(&tmp, out + i * 2 * d);
        }
    }
};

pub const Net = struct {
    arena: std.heap.ArenaAllocator,
    width: usize,
    outputs: usize,
    /// Pair numbers of the own-side layers: the nine geometric ones, and with ten how far the other stands in front.
    own_pair: usize,
    creature: []f32,
    num0: Linear,
    num2: Linear,
    /// Rows a side adds to each stack: artifact 1, artifact 2, doctrine, upgrades, synergies, map.
    side: [6][]f32,
    selfs: []Attention,
    cross: Attention,
    norm: Norm,
    pool: []f32,
    pool_bias: f32,
    head0: Linear,
    head3: Linear,
    bias: []f32,
};

/// One side as a net reads it: everything that does not depend on the other side.
pub const Side = struct {
    n: usize,
    px: [MAX_STACKS]f32,
    py: [MAX_STACKS]f32,
    steps: [MAX_STACKS]f32,
    x: [MAX_STACKS * MAX_WIDTH]f32 align(64),
    q: [MAX_STACKS * MAX_WIDTH]f32 align(64),
    kv: [MAX_STACKS * 2 * MAX_WIDTH]f32 align(64),
    /// Its artifact barrels, x and y each; they block the way as the map's stones do.
    barrels: [2 * MAX_BARRELS]i8,
    barrel_count: usize,
};

/// The net of a flat list of weights in setup_net.ts's `SETUP_NET_ORDER`; null when a size does not fit.
pub fn create(width: usize, selfs: usize, own_pair: usize, outputs: usize, weights: []const f32) ?*Net {
    if (width == 0 or width % 32 != 0 or width > MAX_WIDTH or selfs > 4 or outputs == 0 or outputs > MAX_OUTPUTS) return null;
    if (own_pair != 9 and own_pair != 10) return null;
    const net = alloc.create(Net) catch return null;
    net.arena = std.heap.ArenaAllocator.init(alloc);
    const complete = fill(net, width, selfs, own_pair, outputs, weights) catch false;
    if (!complete) {
        destroy(net);
        return null;
    }
    return net;
}
fn fill(net: *Net, d: usize, selfs: usize, own_pair: usize, outputs: usize, weights: []const f32) !bool {
    const a = net.arena.allocator();
    var src = Source{ .left = weights };
    net.width = d;
    net.outputs = outputs;
    net.own_pair = own_pair;
    net.creature = try src.copy(a, FREE[0] * d);
    net.num0 = try Linear.init(a, &src, d, NUMBERS);
    net.num2 = try Linear.init(a, &src, d, d);
    for (&net.side, FREE[1..]) |*rows, count| rows.* = try src.copy(a, count * d);
    net.selfs = try a.alloc(Attention, selfs);
    for (net.selfs) |*layer| layer.* = try Attention.init(a, &src, d, own_pair);
    net.cross = try Attention.init(a, &src, d, ENEMY_PAIR);
    net.norm = try Norm.init(a, &src, d);
    net.pool = try src.copy(a, d);
    net.pool_bias = (try src.copy(a, 1))[0];
    net.head0 = try Linear.init(a, &src, 2 * d, 4 * d);
    net.head3 = try Linear.init(a, &src, outputs, 2 * d);
    net.bias = try src.copy(a, 3 * outputs);
    return !src.short and src.left.len == 0;
}
pub fn destroy(net: *Net) void {
    net.arena.deinit();
    alloc.destroy(net);
}

/// Eight values from `at`; past the last stack zeros, which no result reads.
inline fn tail(p: *const [MAX_STACKS]f32, at: usize, n: usize) V {
    var out: [W]f32 = @splat(0);
    for (at..@min(n, at + W)) |i| out[i - at] = p[i];
    return out;
}
/// The stacks of X (`x`, queries `q`) attend to those of Y (`kv`), then the feed-forward step. `between` holds the stones and
/// lava between X's i and Y's j; `front` is +1 or -1, X's direction to the enemy along x, for own-side layers with ten numbers.
fn attend(d: usize, layer: *const Attention, X: *const Side, x: [*]const f32, q: [*]const f32, Y: *const Side, kv: [*]const f32, between: ?*const [MAX_STACKS * MAX_STACKS * 2]f32, front: f32, out: [*]f32) void {
    const part = d / HEADS;
    const scale = 1.0 / @sqrt(@as(f32, @floatFromInt(part)));
    var bias: [MAX_STACKS][2 * HEADS]f32 align(64) = undefined;
    var score: [HEADS][MAX_STACKS + W]f32 align(64) = undefined;
    var gate: [HEADS][MAX_STACKS + W]f32 align(64) = undefined;
    var hidden: [2 * MAX_WIDTH]f32 align(64) = undefined;
    var tmp: [MAX_WIDTH]f32 align(64) = undefined;
    var mix: [MAX_WIDTH]f32 align(64) = undefined;
    var res: [MAX_WIDTH]f32 align(64) = undefined;
    const ny = Y.n;
    for (0..X.n) |i| {
        // The pairs' numbers, eight pairs at a time.
        var geo: [10][MAX_STACKS + W]f32 align(64) = undefined;
        var j: usize = 0;
        while (j < ny) : (j += W) {
            const yx = tail(&Y.px, j, ny);
            const dx = @abs(sp(X.px[i]) - yx);
            const dy = @abs(sp(X.py[i]) - tail(&Y.py, j, ny));
            const far = @sqrt(mad(dx, dx, mad(dy, dy, sp(1e-9))));
            const sx = sp(X.steps[i]);
            const sy = tail(&Y.steps, j, ny);
            const r1 = sx - far;
            const r2 = sy - far;
            st(geo[0][j..].ptr, dx * sp(0.125));
            st(geo[1][j..].ptr, dy * sp(0.125));
            st(geo[2][j..].ptr, far * sp(0.125));
            st(geo[3][j..].ptr, vtanh(r1 * sp(0.5)));
            st(geo[4][j..].ptr, vtanh(r2 * sp(0.5)));
            st(geo[5][j..].ptr, vtanh((r1 + sx) * sp(1.0 / 3.0)));
            st(geo[6][j..].ptr, vtanh((r2 + sy) * sp(1.0 / 3.0)));
            st(geo[7][j..].ptr, vexp(far * sp(-0.5)));
            st(geo[8][j..].ptr, @select(f32, far < sp(1.6), sp(1.0), sp(0.0)));
            st(geo[9][j..].ptr, vtanh((yx - sp(X.px[i])) * sp(front * 0.25)));
        }
        for (0..ny) |k| {
            var f: [ENEMY_PAIR]f32 = undefined;
            inline for (0..10) |e| f[e] = geo[e][k];
            if (between) |b| {
                f[9] = b[(i * MAX_STACKS + k) * 2];
                f[10] = b[(i * MAX_STACKS + k) * 2 + 1];
            }
            var h: [PAIR_HIDDEN]f32 align(64) = undefined;
            layer.b0.run(&f, &h);
            comptime var e: usize = 0;
            inline while (e < PAIR_HIDDEN) : (e += W) st(h[e..].ptr, gelu(ld(h[e..].ptr)));
            layer.b2.run(&h, &bias[k]);
        }
        for (0..HEADS) |g| {
            const qi = q + i * d + g * part;
            var top: f32 = -std.math.inf(f32);
            for (0..ny) |k| {
                const ky = kv + k * 2 * d + g * part;
                var s = sp(0);
                var e: usize = 0;
                while (e < part) : (e += W) s = mad(ld(qi + e), ld(ky + e), s);
                score[g][k] = sum8(s) * scale + bias[k][g];
                gate[g][k] = bias[k][HEADS + g];
                top = @max(top, score[g][k]);
            }
            for (ny..ny + W) |k| {
                score[g][k] = top - 1000;
                gate[g][k] = 0;
            }
            var total = sp(0);
            var k: usize = 0;
            while (k < ny) : (k += W) {
                const e = ld(score[g][k..].ptr) - sp(top);
                const s = @select(f32, e < sp(-86.0), sp(0.0), vexp(e));
                total += s;
                st(score[g][k..].ptr, s * (sp(1.0) + vtanh(ld(gate[g][k..].ptr))));
            }
            const inverse = sp(1.0 / sum8(total));
            var e: usize = 0;
            while (e < part) : (e += W) {
                var m = sp(0);
                for (0..ny) |y| m = mad(sp(score[g][y]), ld(kv + y * 2 * d + d + g * part + e), m);
                st(mix[g * part + e ..].ptr, m * inverse);
            }
        }
        layer.o.run(&mix, &res);
        var e: usize = 0;
        while (e < d) : (e += W) st(out + i * d + e, ld(x + i * d + e) + ld(res[e..].ptr));
        layer.n2.run(out + i * d, &tmp);
        layer.f0.run(&tmp, &hidden);
        e = 0;
        while (e < 2 * d) : (e += W) st(hidden[e..].ptr, gelu(ld(hidden[e..].ptr)));
        layer.f3.run(&hidden, &res);
        e = 0;
        while (e < d) : (e += W) st(out + i * d + e, ld(out + i * d + e) + ld(res[e..].ptr));
    }
}

/// Reads a side (`barrels`: x and y each); false when an id, a level or a count is out of range.
pub fn read(net: *const Net, S: *Side, creatures: []const u8, numbers: [*]const f32, places: [*]const f32, side: *const [SIDE_BYTES]u8, left: bool, barrels: []const i8) bool {
    const d = net.width;
    const n = creatures.len;
    if (n == 0 or n > MAX_STACKS or barrels.len > S.barrels.len) return false;
    S.n = n;
    S.barrel_count = barrels.len / 2;
    @memcpy(S.barrels[0..barrels.len], barrels);
    var common: [MAX_WIDTH]f32 align(64) = @splat(0);
    // The rows a side adds: a table of `net.side` and the row in it.
    const tables = [SIDE_BYTES]usize{ 0, 1, 2, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 5 };
    const first = [SIDE_BYTES]usize{ 0, 0, 0, 0, 5, 10, 15, 20, 25, 0, 12, 24, 36, 0 };
    const limit = [SIDE_BYTES]usize{ 20, 20, 4, 5, 5, 5, 5, 5, 5, 12, 12, 12, 12, 3 };
    for (side, tables, first, limit) |value, table, from, most| {
        if (value >= most) return false;
        const row = net.side[table].ptr + (from + value) * d;
        var e: usize = 0;
        while (e < d) : (e += W) st(common[e..].ptr, ld(common[e..].ptr) + ld(row + e));
    }
    var g: [MAX_WIDTH]f32 align(64) = undefined;
    var o: [MAX_WIDTH]f32 align(64) = undefined;
    for (creatures, 0..) |creature, i| {
        if (creature >= FREE[0]) return false;
        S.px[i] = places[i * 3];
        S.py[i] = places[i * 3 + 1];
        S.steps[i] = places[i * 3 + 2];
        net.num0.run(numbers + i * NUMBERS, &g);
        var e: usize = 0;
        while (e < d) : (e += W) st(g[e..].ptr, gelu(ld(g[e..].ptr)));
        net.num2.run(&g, &o);
        const row = net.creature.ptr + @as(usize, creature) * d;
        e = 0;
        while (e < d) : (e += W) st(S.x[i * d + e ..].ptr, ld(row + e) + ld(o[e..].ptr) + ld(common[e..].ptr));
    }
    for (net.selfs) |*layer| {
        var out: [MAX_STACKS * MAX_WIDTH]f32 align(64) = undefined;
        layer.queries(d, &S.x, n, &S.q);
        layer.keys(d, &S.x, n, &S.kv);
        attend(d, layer, S, &S.x, &S.q, S, &S.kv, null, if (left) 1 else -1, &out);
        @memcpy(S.x[0 .. n * d], out[0 .. n * d]);
    }
    net.cross.queries(d, &S.x, n, &S.q);
    net.cross.keys(d, &S.x, n, &S.kv);
    return true;
}
fn pool(net: *const Net, x: [*]const f32, n: usize, out: [*]f32) void {
    const d = net.width;
    var z: [MAX_STACKS * MAX_WIDTH]f32 align(64) = undefined;
    var weight: [MAX_STACKS + W]f32 align(64) = undefined;
    var top: f32 = -std.math.inf(f32);
    for (0..n) |i| {
        net.norm.run(x + i * d, z[i * d ..].ptr);
        var v = sp(0);
        var e: usize = 0;
        while (e < d) : (e += W) v = mad(ld(net.pool.ptr + e), ld(z[i * d + e ..].ptr), v);
        weight[i] = sum8(v) + net.pool_bias;
        top = @max(top, weight[i]);
    }
    for (n..n + W) |i| weight[i] = top - 1000;
    var total = sp(0);
    var i: usize = 0;
    while (i < n) : (i += W) {
        const e = ld(weight[i..].ptr) - sp(top);
        const s = @select(f32, e < sp(-86.0), sp(0.0), vexp(e));
        total += s;
        st(weight[i..].ptr, s);
    }
    const sum = sum8(total);
    var e: usize = 0;
    while (e < d) : (e += W) {
        var a = sp(0);
        var b = sp(0);
        for (0..n) |k| {
            const v = ld(z[k * d + e ..].ptr);
            a = mad(v, sp(weight[k] / sum), a);
            b += v;
        }
        st(out + e, a);
        st(out + d + e, b * sp(0.125));
    }
}
/// Blocked cells between two stacks' centres: within 0.7 of the line, at most four, halved. Stones and barrels, then lava.
const Line = struct {
    ax: f32,
    ay: f32,
    dx: f32,
    dy: f32,
    length: f32,
    found: [2]f32 = .{ 0, 0 },
    fn init(ax: f32, ay: f32, bx: f32, by: f32) Line {
        const dx = bx - ax;
        const dy = by - ay;
        return .{ .ax = ax, .ay = ay, .dx = dx, .dy = dy, .length = @max(dx * dx + dy * dy, 1e-6) };
    }
    fn cell(l: *Line, at_x: i8, at_y: i8, lava: bool) void {
        const x: f32 = @floatFromInt(at_x);
        const y: f32 = @floatFromInt(at_y);
        const t = @min(1.0, @max(0.0, ((x - l.ax) * l.dx + (y - l.ay) * l.dy) / l.length));
        const ex = l.ax + t * l.dx - x;
        const ey = l.ay + t * l.dy - y;
        if (ex * ex + ey * ey < 0.49) l.found[@intFromBool(lava)] += 1;
    }
    fn barrels(l: *Line, side: *const Side) void {
        for (0..side.barrel_count) |b| l.cell(side.barrels[2 * b], side.barrels[2 * b + 1], false);
    }
};
/// `net.outputs` numbers for LEFT; `terrain` holds the map's blocked cells: x, y and kind (-1 stone, -3 lava) each.
pub fn matchup(net: *const Net, L: *const Side, R: *const Side, map: usize, terrain: []const i8, out: [*]f32) void {
    const d = net.width;
    var lr: [MAX_STACKS * MAX_STACKS * 2]f32 = @splat(0);
    var rl: [MAX_STACKS * MAX_STACKS * 2]f32 = @splat(0);
    if (terrain.len > 0 or L.barrel_count + R.barrel_count > 0) for (0..L.n) |i| for (0..R.n) |j| {
        var line = Line.init(L.px[i], L.py[i], R.px[j], R.py[j]);
        var c: usize = 0;
        while (c < terrain.len) : (c += 3) line.cell(terrain[c], terrain[c + 1], terrain[c + 2] == LAVA);
        line.barrels(L);
        line.barrels(R);
        for (line.found, 0..) |count, k| {
            lr[(i * MAX_STACKS + j) * 2 + k] = @min(4.0, count) / 2.0;
            rl[(j * MAX_STACKS + i) * 2 + k] = @min(4.0, count) / 2.0;
        }
    };
    var x: [MAX_STACKS * MAX_WIDTH]f32 align(64) = undefined;
    // Left's pool, right's, left's again: the head reads (left, right) and (right, left).
    var pools: [6 * MAX_WIDTH]f32 align(64) = undefined;
    attend(d, &net.cross, L, &L.x, &L.q, R, &R.kv, &lr, 0, &x);
    pool(net, &x, L.n, &pools);
    attend(d, &net.cross, R, &R.x, &R.q, L, &L.kv, &rl, 0, &x);
    pool(net, &x, R.n, pools[2 * d ..].ptr);
    @memcpy(pools[4 * d .. 6 * d], pools[0 .. 2 * d]);
    var h: [2 * MAX_WIDTH]f32 align(64) = undefined;
    var forward: [MAX_OUTPUTS]f32 align(64) = undefined;
    var back: [MAX_OUTPUTS]f32 align(64) = undefined;
    for ([_]usize{ 0, 2 * d }, [_]*[MAX_OUTPUTS]f32{ &forward, &back }) |at, to| {
        net.head0.run(pools[at..].ptr, &h);
        var e: usize = 0;
        while (e < 2 * d) : (e += W) st(h[e..].ptr, gelu(ld(h[e..].ptr)));
        net.head3.run(&h, to);
    }
    for (0..net.outputs) |i| out[i] = forward[i] - back[i] + net.bias[map * net.outputs + i];
}

// ---- the C ABI -----------------------------------------------------------------------------------------------------

/// A net from its weights (copied); null when the sizes do not fit the weights.
pub export fn hoc_setup_net_new(width: u32, selfs: u32, own_pair: u32, outputs: u32, weights: ?[*]const f32, len: usize) ?*Net {
    return create(width, selfs, own_pair, outputs, if (weights) |w| w[0..len] else &.{});
}
pub export fn hoc_setup_net_free(net: ?*Net) void {
    if (net) |n| destroy(n);
}
/// `read` with a caller's pointers.
fn readRaw(net: *const Net, S: *Side, stacks: u32, creatures: ?[*]const u8, numbers: ?[*]const f32, places: ?[*]const f32, side: ?*const [SIDE_BYTES]u8, left: u32, barrels: ?[*]const i8, barrel_count: u32) bool {
    if (creatures == null or numbers == null or places == null or side == null) return false;
    if (stacks > MAX_STACKS or barrel_count > MAX_BARRELS or (barrel_count > 0 and barrels == null)) return false;
    const cells: []const i8 = if (barrel_count > 0) barrels.?[0 .. 2 * barrel_count] else &.{};
    return read(net, S, creatures.?[0..stacks], numbers.?, places.?, side.?, left != 0, cells);
}
/// A side as `net` reads it (free it with hoc_setup_side_free); null on a side the net cannot read.
pub export fn hoc_setup_side_new(net: ?*const Net, stacks: u32, creatures: ?[*]const u8, numbers: ?[*]const f32, places: ?[*]const f32, side: ?*const [SIDE_BYTES]u8, left: u32, barrels: ?[*]const i8, barrel_count: u32) ?*Side {
    const n = net orelse return null;
    const S = alloc.create(Side) catch return null;
    if (!readRaw(n, S, stacks, creatures, numbers, places, side, left, barrels, barrel_count)) {
        alloc.destroy(S);
        return null;
    }
    return S;
}
pub export fn hoc_setup_side_free(side: ?*Side) void {
    if (side) |s| alloc.destroy(s);
}
/// One side, read here, against `count` sides of the other seat read before by the same net: `outputs` numbers for LEFT each,
/// written to `out`. Returns the outputs a side, or -1 on a side or a map the net cannot read.
pub export fn hoc_setup_net_against(net: ?*const Net, stacks: u32, creatures: ?[*]const u8, numbers: ?[*]const f32, places: ?[*]const f32, side: ?*const [SIDE_BYTES]u8, left: u32, barrels: ?[*]const i8, barrel_count: u32, others: ?[*]const ?*const Side, count: u32, map: u32, terrain: ?[*]const i8, cells: u32, out: ?[*]f32) i32 {
    const n = net orelse return -1;
    if (others == null or out == null or map > 2) return -1;
    var me: Side = undefined;
    if (!readRaw(n, &me, stacks, creatures, numbers, places, side, left, barrels, barrel_count)) return -1;
    const ground: []const i8 = if (terrain) |t| t[0 .. @as(usize, cells) * 3] else &.{};
    for (0..count) |k| {
        const other = others.?[k] orelse return -1;
        const to = out.? + k * n.outputs;
        if (left != 0) matchup(n, &me, other, map, ground, to) else matchup(n, other, &me, map, ground, to);
    }
    return @intCast(n.outputs);
}

// ---- tests ---------------------------------------------------------------------------------------------------------

/// The weights a net of these sizes needs.
pub fn weightCount(d: usize, selfs: usize, own_pair: usize, outputs: usize) usize {
    const layer = struct {
        fn count(w: usize, pair: usize) usize {
            return 6 * w + (w * w + w) + (2 * w * w + 2 * w) + (w * w + w) + (pair * PAIR_HIDDEN + PAIR_HIDDEN) + (PAIR_HIDDEN * 2 * HEADS + 2 * HEADS) + (2 * w * w + 2 * w) + (2 * w * w + w);
        }
    }.count;
    var rows: usize = 0;
    for (FREE) |r| rows += r;
    return rows * d + (NUMBERS * d + d) + (d * d + d) + selfs * layer(d, own_pair) + layer(d, ENEMY_PAIR) + 2 * d + (d + 1) + (8 * d * d + 2 * d) + (2 * d * outputs + outputs) + 3 * outputs;
}

test "a setup net reads both sides the same way" {
    const d = 32;
    const n = weightCount(d, 1, 10, 3);
    const weights = try std.testing.allocator.alloc(f32, n);
    defer std.testing.allocator.free(weights);
    var random = std.Random.DefaultPrng.init(7);
    for (weights) |*w| w.* = (random.random().float(f32) - 0.5) * 0.4;
    // No bias a map: the head is then antisymmetric.
    @memset(weights[n - 9 ..], 0);
    try std.testing.expect(create(d, 1, 10, 3, weights[0 .. n - 1]) == null);
    try std.testing.expect(create(d + 1, 1, 10, 3, weights) == null);
    const net = create(d, 1, 10, 3, weights) orelse return error.TestUnexpectedResult;
    defer destroy(net);
    var numbers: [9 * NUMBERS]f32 = undefined;
    for (&numbers) |*v| v.* = random.random().float(f32);
    const creatures = [_]u8{ 3, 11, 24, 40, 7, 7, 52, 18, 30 };
    // Mirrored places: nine stacks on the left, the same on the right.
    var at_left: [27]f32 = undefined;
    var at_right: [27]f32 = undefined;
    for (0..9) |i| {
        const x: f32 = @floatFromInt(i % 5);
        const y: f32 = @floatFromInt(i);
        at_left[i * 3 ..][0..3].* = .{ x, y, 4.5 };
        at_right[i * 3 ..][0..3].* = .{ 15 - x, y, 4.5 };
    }
    const side = [SIDE_BYTES]u8{ 1, 2, 3, 0, 1, 2, 0, 0, 2, 3, 0, 0, 11, 1 };
    var L: Side = undefined;
    var R: Side = undefined;
    try std.testing.expect(read(net, &L, creatures[0..], &numbers, &at_left, &side, true, &.{}));
    try std.testing.expect(read(net, &R, creatures[0..], &numbers, &at_right, &side, false, &.{}));
    var out: [3]f32 = undefined;
    const stones = [_]i8{ 7, 4, -1, 8, 4, -1 };
    matchup(net, &L, &R, 1, &stones, &out);
    for (out) |v| try std.testing.expectApproxEqAbs(@as(f32, 0), v, 1e-5);
    // Fewer stacks on the right: no longer even, and the exported call agrees with the two steps.
    try std.testing.expect(read(net, &R, creatures[0..6], &numbers, &at_right, &side, false, &.{}));
    matchup(net, &L, &R, 1, &stones, &out);
    try std.testing.expect(@abs(out[0]) > 1e-4);
    const other: [1]?*const Side = .{&R};
    var again: [3]f32 = undefined;
    try std.testing.expectEqual(@as(i32, 3), hoc_setup_net_against(net, 9, &creatures, &numbers, &at_left, &side, 1, null, 0, &other, 1, 1, &stones, 2, &again));
    try std.testing.expectEqualSlices(f32, &out, &again);
    // The same two cells as one side's barrels.
    try std.testing.expectEqual(@as(i32, 3), hoc_setup_net_against(net, 9, &creatures, &numbers, &at_left, &side, 1, &.{ 7, 4, 8, 4 }, 2, &other, 1, 1, null, 0, &again));
    try std.testing.expectEqualSlices(f32, &out, &again);
    var bad = side;
    bad[3] = 5;
    try std.testing.expectEqual(@as(i32, -1), hoc_setup_net_against(net, 9, &creatures, &numbers, &at_left, &bad, 1, null, 0, &other, 1, 1, &stones, 2, &again));
}
