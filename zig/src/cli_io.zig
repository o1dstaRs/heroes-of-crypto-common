//! The hoc-sim command line's process-wide I/O. `main` stores the process's `std.Io` and environment here before any
//! command runs. The engine and the C-ABI library (ffi.zig) never use it.
const std = @import("std");

pub var io: std.Io = undefined;
pub var environ: ?*const std.process.Environ.Map = null;

/// Every byte of the file at `path`, relative to the working directory.
pub fn readAll(gpa: std.mem.Allocator, path: []const u8) ![]u8 {
    return std.Io.Dir.cwd().readFileAlloc(io, path, gpa, .limited(1 << 34));
}

/// Writes `bytes` to standard output.
pub fn writeStdout(bytes: []const u8) !void {
    try std.Io.File.stdout().writeStreamingAll(io, bytes);
}

/// The environment variable `name`, if set.
pub fn getenv(name: []const u8) ?[]const u8 {
    const map = environ orelse return null;
    return map.get(name);
}

/// Nanoseconds since `start` was taken on the awake monotonic clock.
pub const Stopwatch = struct {
    start: std.Io.Timestamp,

    pub fn begin() Stopwatch {
        return .{ .start = std.Io.Clock.awake.now(io) };
    }

    pub fn readNs(w: Stopwatch) u64 {
        return @intCast(w.start.untilNow(io, .awake).toNanoseconds());
    }
};

/// This thread's CPU time in nanoseconds.
pub fn threadCpuNs() u64 {
    return @intCast(std.Io.Clock.cpu_thread.now(io).toNanoseconds());
}
