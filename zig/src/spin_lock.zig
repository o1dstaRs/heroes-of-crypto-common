//! A lock for the library's two process-wide registries (engine.zig's interned summon templates, ffi.zig's manifest).
//! Each is held only for an intern lookup or a one-time build, and the C ABI has no `std.Io` to block on, so a
//! contender spins.
const std = @import("std");

pub const SpinLock = struct {
    held: std.atomic.Value(bool) = .init(false),

    pub fn lock(l: *SpinLock) void {
        while (l.held.cmpxchgWeak(false, true, .acquire, .monotonic) != null) std.atomic.spinLoopHint();
    }

    pub fn unlock(l: *SpinLock) void {
        l.held.store(false, .release);
    }
};
