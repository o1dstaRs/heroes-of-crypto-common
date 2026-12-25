//! The arithmetic the value nets share (setup_net.zig, fight_net.zig): f32 vectors with fused multiply-adds in a fixed
//! order, so every native host gives the same bits. A WebAssembly module has no fused multiply-add and rounds twice.

const std = @import("std");
const builtin = @import("builtin");

pub const W = 8;
pub const V = @Vector(W, f32);

/// Where a net's weights live.
pub const allocator = if (builtin.cpu.arch.isWasm()) std.heap.wasm_allocator else std.heap.smp_allocator;

pub inline fn sp(x: f32) V {
    return @splat(x);
}
pub inline fn ld(p: [*]const f32) V {
    return p[0..W].*;
}
pub inline fn st(p: [*]f32, v: V) void {
    p[0..W].* = v;
}
pub inline fn mad(a: V, b: V, c: V) V {
    return if (comptime builtin.cpu.arch.isWasm()) a * b + c else @mulAdd(V, a, b, c);
}

/// e^x with a relative error of about 1e-7.
pub inline fn vexp(x0: V) V {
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
/// ln x of a normal x above 0, with a relative error of about 1e-7 (Cephes' logf), without the host's own logarithm.
pub fn ln(x0: f32) f32 {
    const bits: u32 = @bitCast(x0);
    var exponent: f32 = @floatFromInt(@as(i32, @intCast(bits >> 23)) - 126);
    var x: f32 = @bitCast((bits & 0x007f_ffff) | 0x3f00_0000);
    if (x < 0.70710678118654752) {
        exponent -= 1;
        x += x;
    }
    x -= 1;
    const z = x * x;
    var y: f32 = 7.0376836292e-2;
    for ([_]f32{ -1.1514610310e-1, 1.1676998740e-1, -1.2420140846e-1, 1.4249322787e-1, -1.6668057665e-1, 2.0000714765e-1, -2.4999993993e-1, 3.3333331174e-1 }) |c| y = y * x + c;
    y = y * x * z - 2.12194440e-4 * exponent - 0.5 * z;
    return x + y + 0.693359375 * exponent;
}
pub inline fn vtanh(x: V) V {
    return sp(1.0) - sp(2.0) / (vexp(x + x) + sp(1.0));
}
/// x * Phi(x), with the error function of Abramowitz and Stegun 7.1.26 (error 1.5e-7).
pub inline fn gelu(x: V) V {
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
pub inline fn sum8(v: V) f32 {
    // A fixed order: @reduce's may differ between hosts.
    const a = @as([W]f32, v);
    return ((a[0] + a[4]) + (a[2] + a[6])) + ((a[1] + a[5]) + (a[3] + a[7]));
}

/// The next weights of a flat list; `short` once it ran out.
pub const Source = struct {
    left: []const f32,
    short: bool = false,
    pub fn take(self: *Source, n: usize) []const f32 {
        if (self.left.len < n) {
            self.short = true;
            return self.left[0..0];
        }
        defer self.left = self.left[n..];
        return self.left[0..n];
    }
    pub fn copy(self: *Source, a: std.mem.Allocator, n: usize) ![]f32 {
        const from = self.take(n);
        const out = try a.alloc(f32, n);
        @memset(out, 0);
        @memcpy(out[0..from.len], from);
        return out;
    }
};

/// `m` outputs from `n` inputs; the weights lie by input, the outputs padded to whole vectors.
pub const Linear = struct {
    w: []f32,
    b: []f32,
    n: usize,
    rows: usize,
    pub fn init(a: std.mem.Allocator, src: *Source, m: usize, n: usize) !Linear {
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
    pub fn run(l: *const Linear, x: [*]const f32, out: [*]f32) void {
        l.runAll(1, x, 0, out, 0);
    }
    /// `count` inputs that lie `from` floats apart, into outputs `to` floats apart: the bits of `run`, sooner.
    pub fn runAll(l: *const Linear, count: usize, x: [*]const f32, from: usize, out: [*]f32, to: usize) void {
        multiply(count, l.n, l.rows, x, from, l.w.ptr, l.rows, l.b.ptr, out, to);
    }
};
/// `out[i][r] = b[r] + sum over j < n of x[i][j] * w[j][r]` for `count` rows i and `rows` (whole vectors) columns r, each
/// sum in the order of j. Rows of x, w and out lie `from`, `stride` and `to` floats apart; without b the sums begin at 0.
/// Several rows and columns at a time share the reads, and their sums stay in registers.
pub fn multiply(count: usize, n: usize, rows: usize, x: [*]const f32, from: usize, w: [*]const f32, stride: usize, b: ?[*]const f32, out: [*]f32, to: usize) void {
    // Vectors of sums at a time; a browser's module has half the registers.
    const most = if (comptime builtin.cpu.arch.isWasm()) 4 else 8;
    var i: usize = 0;
    inline for ([_]usize{ 4, 2, 1 }) |c| {
        while (i + c <= count) : (i += c) {
            var at: usize = 0;
            inline for ([_]usize{ 8, 4, 2, 1 }) |k| {
                if (c * k <= most) while (at + k * W <= rows) : (at += k * W)
                    tile(c, k, n, x + i * from, from, w + at, stride, if (b) |bias| bias + at else null, out + i * to + at, to);
            }
        }
    }
}
/// `c` rows by `k` vectors of `multiply`.
inline fn tile(comptime c: usize, comptime k: usize, n: usize, x: [*]const f32, from: usize, w: [*]const f32, stride: usize, b: ?[*]const f32, out: [*]f32, to: usize) void {
    var s: [c][k]V = undefined;
    inline for (0..c) |i| {
        inline for (0..k) |e| s[i][e] = if (b) |bias| ld(bias + e * W) else sp(0);
    }
    var row = w;
    for (0..n) |j| {
        var weights: [k]V = undefined;
        inline for (0..k) |e| weights[e] = ld(row + e * W);
        inline for (0..c) |i| {
            const v = sp(x[i * from + j]);
            inline for (0..k) |e| s[i][e] = mad(v, weights[e], s[i][e]);
        }
        row += stride;
    }
    inline for (0..c) |i| {
        inline for (0..k) |e| st(out + i * to + e * W, s[i][e]);
    }
}
pub const Norm = struct {
    w: []f32,
    b: []f32,
    pub fn init(a: std.mem.Allocator, src: *Source, d: usize) !Norm {
        return .{ .w = try src.copy(a, d), .b = try src.copy(a, d) };
    }
    pub inline fn run(n: *const Norm, x: [*]const f32, out: [*]f32) void {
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

test "ln and vexp agree with the standard library's" {
    var x: f32 = 1e-3;
    while (x < 1e7) : (x *= 1.037) {
        const want = @log(@as(f64, x));
        try std.testing.expect(@abs(ln(x) - want) <= 3e-7 * @max(1.0, @abs(want)));
    }
    try std.testing.expectEqual(@as(f32, 0), ln(1));
    var y: f32 = -86;
    while (y < 86) : (y += 0.37) {
        const want = @exp(@as(f64, y));
        try std.testing.expect(@abs(@as([W]f32, vexp(sp(y)))[3] - want) <= 4e-7 * want);
    }
}
