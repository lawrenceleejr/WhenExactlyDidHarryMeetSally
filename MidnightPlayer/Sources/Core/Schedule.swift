import Foundation

/// The whole timing model: the movie position is a pure function of the wall clock.
///
///     position(t) = anchor − (target − t)
///
/// `target` is the wall-clock instant the anchor frame should be on screen
/// (normally local midnight), `anchor` is how far into the movie file the
/// on-screen crowd shouts "Happy New Year!".
public struct Schedule: Equatable {
    public var target: Date
    public var anchor: TimeInterval

    public init(target: Date, anchor: TimeInterval) {
        self.target = target
        self.anchor = anchor
    }

    /// Where the movie should be at wall-clock `date` (may be negative or past the end).
    public func position(at date: Date) -> TimeInterval {
        anchor - target.timeIntervalSince(date)
    }

    /// Wall-clock instant at which position 0 plays — when to "press play".
    public var movieStart: Date { target.addingTimeInterval(-anchor) }

    /// Wall-clock instant at which a given movie position plays.
    public func date(forPosition p: TimeInterval) -> Date { movieStart.addingTimeInterval(p) }

    public enum Phase: Equatable {
        /// Movie hasn't started; associated value is seconds until it does.
        case before(TimeInterval)
        /// Movie should be playing at this position.
        case during(TimeInterval)
        /// Movie is over.
        case after
    }

    public func phase(at date: Date, duration: TimeInterval) -> Phase {
        let p = position(at: date)
        if p < 0 { return .before(-p) }
        if p >= duration { return .after }
        return .during(p)
    }

    /// The local midnight to aim for: the one that just passed if the movie is
    /// still running relative to it, otherwise the next one.
    public static func nextMidnight(after now: Date,
                                    anchor: TimeInterval,
                                    duration: TimeInterval,
                                    calendar: Calendar = .current) -> Date {
        let today = calendar.startOfDay(for: now)
        let tail = max(0, duration - anchor)          // movie time after the countdown
        if now < today.addingTimeInterval(tail) { return today }
        return calendar.date(byAdding: .day, value: 1, to: today)!
    }

    /// Next occurrence (strictly after `now`, or still in its post-target tail)
    /// of a wall-clock time of day, e.g. "21:00:00" for a rehearsal.
    public static func nextOccurrence(ofSecondsIntoDay secs: TimeInterval,
                                      after now: Date,
                                      anchor: TimeInterval,
                                      duration: TimeInterval,
                                      calendar: Calendar = .current) -> Date {
        let today = calendar.startOfDay(for: now)
        let tail = max(0, duration - anchor)
        let candidate = calendar.date(byAdding: .second, value: Int(secs.rounded(.down)), to: today)!
            .addingTimeInterval(secs - secs.rounded(.down))
        if now < candidate.addingTimeInterval(tail) { return candidate }
        return calendar.date(byAdding: .day, value: 1, to: candidate)!
    }
}

/// How to react to a measured drift between where the player is and where it should be.
public enum Correction: Equatable {
    case none
    /// Play slightly fast/slow (pitch-corrected) until back in sync.
    case nudge(rate: Float)
    /// Too far off: re-seek.
    case jump

    public static let deadband: TimeInterval = 0.04
    public static let jumpThreshold: TimeInterval = 1.0
    public static let nudgeAmount: Float = 0.05

    /// - Parameter drift: actual − expected, seconds. Positive = player is ahead.
    public static func forDrift(_ drift: TimeInterval) -> Correction {
        let m = abs(drift)
        if m < deadband { return .none }
        if m >= jumpThreshold { return .jump }
        return .nudge(rate: drift > 0 ? 1 - nudgeAmount : 1 + nudgeAmount)
    }
}
