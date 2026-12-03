import Foundation

/// Persistent knobs. Everything else is derived from the clock.
public final class PlayerSettings {
    // ┌──────────────────────────────────────────────────────────────────────┐
    // │ SET THIS: where in YOUR movie file the crowd finishes "…two, one"    │
    // │ and shouts "Happy New Year!". Measure it (see README, "Anchor").     │
    // │ It can also be typed in on the Apple TV: Settings › Set anchor.      │
    // └──────────────────────────────────────────────────────────────────────┘
    public static let defaultAnchor = "1:26:00.00"

    private let defaults: UserDefaults
    private enum Key {
        static let anchor = "anchorSeconds"
        static let customTarget = "customTargetEpoch"
    }

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    /// Seconds into the movie file of the "Happy New Year!" shout.
    public var anchor: TimeInterval {
        get {
            if defaults.object(forKey: Key.anchor) != nil { return defaults.double(forKey: Key.anchor) }
            return Timecode.parse(Self.defaultAnchor)!
        }
        set { defaults.set(max(0, newValue), forKey: Key.anchor) }
    }

    public var anchorIsDefault: Bool { defaults.object(forKey: Key.anchor) == nil }

    public func resetAnchor() { defaults.removeObject(forKey: Key.anchor) }

    /// A non-midnight target (test or rehearsal). Self-expiring: once the movie
    /// would have finished relative to it, it is cleared and midnight returns,
    /// so a forgotten test setting can't ruin New Year's Eve.
    public var customTarget: Date? {
        get {
            guard defaults.object(forKey: Key.customTarget) != nil else { return nil }
            return Date(timeIntervalSince1970: defaults.double(forKey: Key.customTarget))
        }
        set {
            if let d = newValue { defaults.set(d.timeIntervalSince1970, forKey: Key.customTarget) }
            else { defaults.removeObject(forKey: Key.customTarget) }
        }
    }

    /// The schedule in force right now.
    public func schedule(now: Date, duration: TimeInterval, calendar: Calendar = .current) -> Schedule {
        let a = anchor
        if let custom = customTarget {
            if now < custom.addingTimeInterval(max(0, duration - a)) {
                return Schedule(target: custom, anchor: a)
            }
            customTarget = nil   // expired
        }
        return Schedule(target: Schedule.nextMidnight(after: now, anchor: a, duration: duration, calendar: calendar),
                        anchor: a)
    }

    public var isCustomTarget: Bool { customTarget != nil }
}
