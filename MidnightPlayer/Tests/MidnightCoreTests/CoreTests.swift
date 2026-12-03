import XCTest
@testable import MidnightCore

final class ScheduleTests: XCTestCase {
    var cal: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "America/New_York")!
        return c
    }()

    func date(_ y: Int, _ mo: Int, _ d: Int, _ h: Int, _ mi: Int, _ s: Double = 0) -> Date {
        let whole = cal.date(from: DateComponents(year: y, month: mo, day: d, hour: h, minute: mi, second: 0))!
        return whole.addingTimeInterval(s)
    }

    let anchor: TimeInterval = 86 * 60 + 13.4   // 1:26:13.4
    let duration: TimeInterval = 96 * 60        // 1:36:00

    func testPositionIsAnchorAtTarget() {
        let t = date(2027, 1, 1, 0, 0)
        let s = Schedule(target: t, anchor: anchor)
        XCTAssertEqual(s.position(at: t), anchor, accuracy: 1e-6)
        XCTAssertEqual(s.position(at: t.addingTimeInterval(-10)), anchor - 10, accuracy: 1e-6)
        XCTAssertEqual(s.position(at: s.movieStart), 0, accuracy: 1e-6)
        XCTAssertEqual(s.movieStart, date(2026, 12, 31, 22, 33, 46.6))
    }

    func testPauseThenResumeLandsOnMidnight() {
        // Live semantics: whatever happened before, resuming at time t seeks to P(t),
        // and playing at rate 1 from there reaches the anchor exactly at target.
        let t = date(2027, 1, 1, 0, 0)
        let s = Schedule(target: t, anchor: anchor)
        let resume = date(2026, 12, 31, 23, 41, 7.3)
        let p = s.position(at: resume)
        XCTAssertEqual(p + t.timeIntervalSince(resume), anchor, accuracy: 1e-6)
    }

    func testPhases() {
        let t = date(2027, 1, 1, 0, 0)
        let s = Schedule(target: t, anchor: anchor)
        guard case .before(let wait) = s.phase(at: s.movieStart.addingTimeInterval(-5), duration: duration) else {
            return XCTFail("expected .before")
        }
        XCTAssertEqual(wait, 5, accuracy: 1e-6)
        guard case .during(let p) = s.phase(at: t, duration: duration) else { return XCTFail("expected .during") }
        XCTAssertEqual(p, anchor, accuracy: 1e-6)
        XCTAssertEqual(s.phase(at: s.date(forPosition: duration), duration: duration), .after)
    }

    func testNextMidnightOnNewYearsEve() {
        // 10 PM Dec 31 → aim at Jan 1 00:00.
        let m = Schedule.nextMidnight(after: date(2026, 12, 31, 22, 0), anchor: anchor, duration: duration, calendar: cal)
        XCTAssertEqual(m, date(2027, 1, 1, 0, 0))
    }

    func testNextMidnightJustAfterMidnightStillUsesIt() {
        // 00:05 Jan 1: the movie is still in its last ~10 minutes; keep the midnight that just passed.
        let m = Schedule.nextMidnight(after: date(2027, 1, 1, 0, 5), anchor: anchor, duration: duration, calendar: cal)
        XCTAssertEqual(m, date(2027, 1, 1, 0, 0))
        // 00:30: movie long over; aim at the next night.
        let n = Schedule.nextMidnight(after: date(2027, 1, 1, 0, 30), anchor: anchor, duration: duration, calendar: cal)
        XCTAssertEqual(n, date(2027, 1, 2, 0, 0))
    }

    func testNextOccurrenceForRehearsal() {
        let nine = 21.0 * 3600
        XCTAssertEqual(Schedule.nextOccurrence(ofSecondsIntoDay: nine, after: date(2026, 12, 10, 19, 0),
                                               anchor: anchor, duration: duration, calendar: cal),
                       date(2026, 12, 10, 21, 0))
        XCTAssertEqual(Schedule.nextOccurrence(ofSecondsIntoDay: nine, after: date(2026, 12, 10, 21, 5),
                                               anchor: anchor, duration: duration, calendar: cal),
                       date(2026, 12, 10, 21, 0))   // still within its tail
        XCTAssertEqual(Schedule.nextOccurrence(ofSecondsIntoDay: nine, after: date(2026, 12, 10, 22, 0),
                                               anchor: anchor, duration: duration, calendar: cal),
                       date(2026, 12, 11, 21, 0))
    }

    func testCorrection() {
        XCTAssertEqual(Correction.forDrift(0.01), .none)
        XCTAssertEqual(Correction.forDrift(-0.03), .none)
        XCTAssertEqual(Correction.forDrift(0.2), .nudge(rate: 0.95))   // ahead → slow down
        XCTAssertEqual(Correction.forDrift(-0.2), .nudge(rate: 1.05))  // behind → speed up
        XCTAssertEqual(Correction.forDrift(1.5), .jump)
        XCTAssertEqual(Correction.forDrift(-30), .jump)
    }
}

final class TimecodeTests: XCTestCase {
    func testParse() {
        XCTAssertEqual(Timecode.parse("1:26:13.42")!, 5173.42, accuracy: 1e-6)
        XCTAssertEqual(Timecode.parse("26:13")!, 1573, accuracy: 1e-6)
        XCTAssertEqual(Timecode.parse(" 42.5 ")!, 42.5, accuracy: 1e-6)
        XCTAssertNil(Timecode.parse("1:60:00"))
        XCTAssertNil(Timecode.parse("1.5:00"))
        XCTAssertNil(Timecode.parse("abc"))
        XCTAssertNil(Timecode.parse("1::2"))
        XCTAssertNil(Timecode.parse("-3"))
        XCTAssertNil(Timecode.parse("1:2:3:4"))
    }

    func testFormat() {
        XCTAssertEqual(Timecode.format(5173.42, decimals: 2), "1:26:13.42")
        XCTAssertEqual(Timecode.format(73.0), "1:13.0")
        XCTAssertEqual(Timecode.format(59.96), "1:00.0")          // rounding carries
        XCTAssertEqual(Timecode.format(-5.25, decimals: 1), "-0:05.3")
        XCTAssertEqual(Timecode.format(3599.99, decimals: 0), "1:00:00")
        XCTAssertEqual(Timecode.format(5, decimals: 0, alwaysHours: true), "0:00:05")
    }

    func testRoundTrip() {
        for v in [0.0, 1.25, 59.75, 61.5, 3600.0, 5173.42] {
            XCTAssertEqual(Timecode.parse(Timecode.format(v, decimals: 2))!, v, accuracy: 0.005)
        }
    }
}

final class NTPTests: XCTestCase {
    func reply(serverReceive t1: Date, serverTransmit t2: Date) -> [UInt8] {
        var p = [UInt8](repeating: 0, count: 48)
        p[0] = 0x24      // VN=4, mode=4 (server)
        p[1] = 1         // stratum 1
        NTP.write(t1, into: &p, at: 32)
        NTP.write(t2, into: &p, at: 40)
        return p
    }

    func testOffsetAndDelay() {
        // Local clock is 0.3 s behind true time; 40 ms each way; server takes 1 ms.
        let trueSend = Date(timeIntervalSince1970: 1_798_761_600)   // 2027-01-01T00:00:00Z
        let t0 = trueSend.addingTimeInterval(-0.3)
        let t1 = trueSend.addingTimeInterval(0.040)
        let t2 = t1.addingTimeInterval(0.001)
        let t3 = t2.addingTimeInterval(0.040 - 0.3)
        let s = NTP.sample(response: reply(serverReceive: t1, serverTransmit: t2), sentAt: t0, receivedAt: t3)!
        XCTAssertEqual(s.offset, 0.3, accuracy: 1e-4)
        XCTAssertEqual(s.delay, 0.080, accuracy: 1e-4)
    }

    func testRejectsBadPackets() {
        let now = Date()
        XCTAssertNil(NTP.sample(response: [0x24], sentAt: now, receivedAt: now))
        var kod = reply(serverReceive: now, serverTransmit: now); kod[1] = 0
        XCTAssertNil(NTP.sample(response: kod, sentAt: now, receivedAt: now))
        var clientMode = reply(serverReceive: now, serverTransmit: now); clientMode[0] = 0x23
        XCTAssertNil(NTP.sample(response: clientMode, sentAt: now, receivedAt: now))
    }

    func testRequestShape() {
        let p = NTP.request(sentAt: Date())
        XCTAssertEqual(p.count, 48)
        XCTAssertEqual(p[0], 0x23)
    }

    func testBestPicksLowestDelay() {
        let s = [NTP.Sample(offset: 0.5, delay: 0.3), NTP.Sample(offset: 0.1, delay: 0.02), NTP.Sample(offset: 9, delay: -1)]
        XCTAssertEqual(NTP.best(s), NTP.Sample(offset: 0.1, delay: 0.02))
    }
}

final class PlayerSettingsTests: XCTestCase {
    func freshDefaults() -> UserDefaults {
        let name = "test-\(UUID().uuidString)"
        return UserDefaults(suiteName: name)!
    }

    func testCustomTargetExpiresBackToMidnight() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/New_York")!
        let s = PlayerSettings(defaults: freshDefaults())
        s.anchor = 5000
        let duration: TimeInterval = 5760
        let now = cal.date(from: DateComponents(year: 2026, month: 12, day: 20, hour: 20))!
        s.customTarget = now.addingTimeInterval(180)
        XCTAssertEqual(s.schedule(now: now, duration: duration, calendar: cal).target, now.addingTimeInterval(180))
        // After the movie would have ended relative to the custom target, it reverts.
        let later = now.addingTimeInterval(180 + 760 + 1)
        let sched = s.schedule(now: later, duration: duration, calendar: cal)
        XCTAssertNil(s.customTarget)
        XCTAssertEqual(sched.target, cal.date(from: DateComponents(year: 2026, month: 12, day: 21))!)
    }

    func testAnchorDefaultAndReset() {
        let s = PlayerSettings(defaults: freshDefaults())
        XCTAssertTrue(s.anchorIsDefault)
        XCTAssertEqual(s.anchor, Timecode.parse(PlayerSettings.defaultAnchor)!)
        s.anchor = 123.4
        XCTAssertFalse(s.anchorIsDefault)
        XCTAssertEqual(s.anchor, 123.4)
        s.resetAnchor()
        XCTAssertTrue(s.anchorIsDefault)
    }
}
