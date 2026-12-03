import Foundation

/// Parse and format "H:MM:SS.ss" style movie timecodes and clock times.
public enum Timecode {
    /// Accepts "SS", "M:SS", "H:MM:SS", each optionally with a fractional
    /// seconds part (".5", ".42"). Returns nil on garbage or negative fields.
    public static func parse(_ text: String) -> TimeInterval? {
        let parts = text.trimmingCharacters(in: .whitespaces).split(separator: ":", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count) else { return nil }
        var total: TimeInterval = 0
        for (i, part) in parts.enumerated() {
            let isLast = i == parts.count - 1
            guard !part.isEmpty, let v = Double(part), v >= 0, v.isFinite else { return nil }
            if !isLast && v != v.rounded() { return nil }   // only seconds may be fractional
            if i > 0 && v >= 60 { return nil }              // minutes/seconds must be < 60
            total = total * 60 + v
        }
        return total
    }

    /// "1:26:13.4" (hours shown only when non-zero unless `alwaysHours`).
    public static func format(_ seconds: TimeInterval, decimals: Int = 1, alwaysHours: Bool = false) -> String {
        let sign = seconds < 0 ? "-" : ""
        let scale = pow(10.0, Double(decimals))
        let rounded = (abs(seconds) * scale).rounded() / scale
        let whole = Int(rounded)
        let h = whole / 3600, m = (whole % 3600) / 60
        let s = rounded - Double(h * 3600 + m * 60)
        let secWidth = decimals > 0 ? 3 + decimals : 2
        let sStr = String(format: "%0\(secWidth).\(decimals)f", s)
        if h > 0 || alwaysHours {
            return String(format: "%@%d:%02d:", sign, h, m) + sStr
        }
        return String(format: "%@%d:", sign, m) + sStr
    }
}
