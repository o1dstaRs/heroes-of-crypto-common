//! The C library's `exp`, exactly as Bun's Math.exp computes it: the learned leaves' sigmoid and the bridge's self-test
//! compare against TypeScript bit for bit, so the port must call the same `exp` Bun calls.
//!
//! A plain `extern "c" fn exp` can be satisfied by the weak `exp` of the compiler-rt Zig bundles (a local `t exp`, ported
//! from musl): on Linux in the shared library, and since Zig 0.17 on macOS in an executable too. Its results differ from
//! glibc's libm in the last bit on about one input in ten (the self-test's table: 519 of 5,138), and from libSystem's in
//! the learned leaves. So on Linux and macOS the port binds the C library's `exp` at run time instead: glibc's from
//! libm.so.6, libSystem's from libSystem.B.dylib. A missing library (never on those hosts) falls back to the bundled
//! `exp`, and the bridge's self-test then refuses the library, so nothing is served inexactly.

const std = @import("std");
const builtin = @import("builtin");

extern "c" fn exp(x: f64) f64;

const ExpFn = *const fn (f64) callconv(.c) f64;

var system_exp: ?ExpFn = null;
/// 0 unbound, 1 binding, 2 bound (system_exp final). The first caller binds; a concurrent one spins until it is done.
var bind_state: std.atomic.Value(u8) = .init(0);

inline fn bindOnce() void {
    if (bind_state.load(.acquire) != 2) bindSlow();
}

fn bindSlow() void {
    @branchHint(.cold);
    if (bind_state.cmpxchgStrong(0, 1, .acquire, .acquire) == null) {
        bind();
        bind_state.store(2, .release);
    } else while (bind_state.load(.acquire) != 2) std.atomic.spinLoopHint();
}

/// The C library that holds `exp`, where the port binds it at run time.
const system_libm: ?[:0]const u8 = switch (builtin.os.tag) {
    .linux => "libm.so.6",
    .macos => "/usr/lib/libSystem.B.dylib",
    else => null,
};

fn bind() void {
    const name = system_libm orelse return;
    const handle = std.c.dlopen(name, .{ .LAZY = true }) orelse return;
    const sym = std.c.dlsym(handle, "exp") orelse return;
    system_exp = @ptrCast(@alignCast(sym));
}

/// In WebAssembly the host's own Math.exp: a browser's TypeScript search calls that one, so ties break the same way.
extern "env" fn hoc_host_exp(x: f64) f64;

/// Math.exp: glibc's on Linux, libSystem's on macOS, the host's in WebAssembly.
pub inline fn cExp(x: f64) f64 {
    if (comptime builtin.cpu.arch.isWasm()) return hoc_host_exp(x);
    if (comptime system_libm != null) {
        bindOnce();
        if (system_exp) |f| return f(x);
    }
    return exp(x);
}

/// True when the run-time binding found the C library's `exp` (always true where the port does not bind one).
pub fn systemExp() bool {
    if (comptime system_libm == null) return true;
    bindOnce();
    return system_exp != null;
}

test "cExp is the C library's exp" {
    try std.testing.expectEqual(@as(f64, 1.0), cExp(0.0));
    try std.testing.expect(systemExp());
}
