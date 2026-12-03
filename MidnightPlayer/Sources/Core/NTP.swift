import Foundation

/// Minimal SNTP (RFC 4330) packet building/parsing and offset math.
/// The networking lives in the app (Network.framework); this part is pure.
public enum NTP {
    /// Seconds between 1900-01-01 (NTP epoch) and 1970-01-01 (Unix epoch).
    static let epochDelta: TimeInterval = 2_208_988_800

    /// 48-byte client request: LI=0, VN=4, Mode=3 (client), with our transmit time.
    public static func request(sentAt t0: Date) -> [UInt8] {
        var p = [UInt8](repeating: 0, count: 48)
        p[0] = 0x23
        write(t0, into: &p, at: 40)
        return p
    }

    public struct Sample: Equatable {
        /// How far the local clock is *behind* true time (add to local to get true).
        public let offset: TimeInterval
        /// Round-trip network delay.
        public let delay: TimeInterval
    }

    /// - Parameters: t0 = local send time, t3 = local receive time.
    public static func sample(response: [UInt8], sentAt t0: Date, receivedAt t3: Date) -> Sample? {
        guard response.count >= 48 else { return nil }
        let mode = response[0] & 0x7
        let stratum = response[1]
        guard mode == 4, stratum != 0 else { return nil }   // server reply, not kiss-of-death
        let t1 = read(response, at: 32)   // server receive
        let t2 = read(response, at: 40)   // server transmit
        guard t1 > 0, t2 > 0 else { return nil }
        let a = t0.timeIntervalSince1970, d = t3.timeIntervalSince1970
        let offset = ((t1 - a) + (t2 - d)) / 2
        let delay = (d - a) - (t2 - t1)
        return Sample(offset: offset, delay: delay)
    }

    /// Pick the most trustworthy of several samples (the one with least delay).
    public static func best(_ samples: [Sample]) -> Sample? {
        samples.filter { $0.delay >= 0 }.min { $0.delay < $1.delay }
    }

    static func read(_ p: [UInt8], at i: Int) -> TimeInterval {
        var secs: UInt32 = 0, frac: UInt32 = 0
        for k in 0..<4 { secs = secs << 8 | UInt32(p[i + k]) }
        for k in 4..<8 { frac = frac << 8 | UInt32(p[i + k]) }
        if secs == 0 && frac == 0 { return 0 }
        return TimeInterval(secs) - epochDelta + TimeInterval(frac) / 4_294_967_296
    }

    static func write(_ date: Date, into p: inout [UInt8], at i: Int) {
        let t = date.timeIntervalSince1970 + epochDelta
        let secs = UInt32(truncatingIfNeeded: Int64(t.rounded(.down)))
        let frac = UInt32(truncatingIfNeeded: Int64((t - t.rounded(.down)) * 4_294_967_296))
        for k in 0..<4 { p[i + k] = UInt8(truncatingIfNeeded: secs >> (24 - 8 * UInt32(k))) }
        for k in 0..<4 { p[i + 4 + k] = UInt8(truncatingIfNeeded: frac >> (24 - 8 * UInt32(k))) }
    }
}
