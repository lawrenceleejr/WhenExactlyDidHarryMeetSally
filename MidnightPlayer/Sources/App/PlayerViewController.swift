import UIKit
import AVFoundation
import CoreMedia
import MediaPlayer

/// Plays the movie so that `Schedule.position(at: now)` is always on screen.
///
/// Every event — launch, play after pause, returning from the home screen,
/// a changed setting — is handled the same way: seek to where the movie
/// *should* be and start at a precise host-clock instant.
final class PlayerViewController: UIViewController {

    private enum State: Equatable {
        case loading
        case waiting            // before the movie's start time; title card
        case starting           // seek/preroll in flight
        case playing
        case paused
        case finished
        case failed(String)
    }

    // MARK: Model

    private let settings = PlayerSettings()
    private let clockCheck = ClockCheck()
    private let player = AVPlayer()
    private var duration: TimeInterval = 0
    private var ready = false
    private var state: State = .loading { didSet { render() } }

    /// Bumped on every pause/seek so stale async completions are ignored.
    private var generation = 0
    private var pausedAt: Date?
    private var startingSince = Date.distantPast
    private var lastToggle = Date.distantPast
    private var lastDriftCheck = Date.distantPast
    private var lastDrift: TimeInterval?
    private var nudging = false
    private var tickTimer: Timer?
    private var statusObservation: NSKeyValueObservation?

    // MARK: Views

    private let playerLayer = AVPlayerLayer()
    private let cardTitle = UILabel()
    private let cardSubtitle = UILabel()
    private let cardNote = UILabel()
    private let card = UIStackView()
    private let pauseLabel = UILabel()
    private let overlay = UILabel()
    private var overlayVisible = false { didSet { menuRecognizer?.isEnabled = overlayVisible; render() } }
    private var menuRecognizer: UITapGestureRecognizer?

    private static let clockFormat: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "HH:mm:ss.S"; return f
    }()
    private static let dayFormat: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "EEE d MMM HH:mm:ss"; return f
    }()

    // MARK: Lifecycle

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        buildViews()
        installControls()

        NotificationCenter.default.addObserver(self, selector: #selector(appDidBecomeActive),
                                               name: UIApplication.didBecomeActiveNotification, object: nil)

        tickTimer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(tickTimer!, forMode: .common)

        clockCheck.run { [weak self] in self?.render() }
        loadMovie()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        playerLayer.frame = view.bounds
    }

    @objc private func appDidBecomeActive() {
        // The system pauses video when we go to the home screen. Unless the
        // user paused on purpose, come back exactly where we should be.
        if state != .paused { evaluate() }
    }

    // MARK: Loading

    private static func movieURL() -> URL? {
        for ext in ["mp4", "m4v", "mov"] {
            if let url = Bundle.main.urls(forResourcesWithExtension: ext, subdirectory: nil)?.sorted(by: { $0.path < $1.path }).first {
                return url
            }
        }
        return nil
    }

    private func loadMovie() {
        guard let url = Self.movieURL() else {
            state = .failed("No movie in the app. Put movie.mp4 in MidnightPlayer/Movie/, regenerate the project and rebuild.")
            return
        }
        let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
        Task { @MainActor in
            do {
                let d = try await asset.load(.duration)
                self.duration = d.seconds
                let item = AVPlayerItem(asset: asset)
                item.audioTimePitchAlgorithm = .spectral    // drift nudges don't change pitch
                self.player.automaticallyWaitsToMinimizeStalling = false   // required by setRate(_:time:atHostTime:)
                self.player.actionAtItemEnd = .pause
                self.statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
                    DispatchQueue.main.async { self?.itemStatusChanged(item) }
                }
                NotificationCenter.default.addObserver(self, selector: #selector(self.didPlayToEnd),
                                                       name: .AVPlayerItemDidPlayToEndTime, object: item)
                self.player.replaceCurrentItem(with: item)
            } catch {
                self.state = .failed("Couldn't open \(url.lastPathComponent): \(error.localizedDescription)")
            }
        }
    }

    private func itemStatusChanged(_ item: AVPlayerItem) {
        switch item.status {
        case .readyToPlay where !ready:
            ready = true
            evaluate()
        case .failed:
            state = .failed("Movie failed to load: \(item.error?.localizedDescription ?? "unknown error")")
        default:
            break
        }
    }

    @objc private func didPlayToEnd() {
        generation += 1
        state = .finished
    }

    // MARK: Timing

    private func schedule(_ now: Date = Date()) -> Schedule {
        settings.schedule(now: now, duration: duration)
    }

    /// Decide what should be happening right now, and make it happen.
    private func evaluate() {
        guard ready else { return }
        let now = Date()
        switch schedule(now).phase(at: now, duration: duration) {
        case .before(let wait) where wait > 2.5:
            generation += 1
            player.pause()
            pausedAt = nil
            state = .waiting
        case .before, .during:
            syncStart()
        case .after:
            generation += 1
            player.pause()
            state = .finished
        }
    }

    /// Seek to where the movie should be `lead` seconds from now, preroll, and
    /// start playback at exactly that host-clock instant.
    private func syncStart(lead: TimeInterval = 0.8) {
        generation += 1
        let gen = generation
        nudging = false
        player.pause()

        let now = Date()
        let hostNow = CMClockGetTime(CMClockGetHostTimeClock())
        let sched = schedule(now)
        let startDate = max(now.addingTimeInterval(lead), sched.movieStart)
        let wait = startDate.timeIntervalSince(now)
        if wait > 3 { state = .waiting; return }   // tick() will call back closer to the time
        let position = sched.position(at: startDate)
        guard position < duration else { state = .finished; return }

        let hostStart = CMTimeAdd(hostNow, CMTime(seconds: wait, preferredTimescale: 1_000_000_000))
        let itemTime = CMTime(seconds: position, preferredTimescale: 90_000)
        state = .starting
        startingSince = now

        player.seek(to: itemTime, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] finished in
            DispatchQueue.main.async {
                guard let self, gen == self.generation else { return }
                guard finished else {
                    if lead < 8 { self.syncStart(lead: lead * 2) }
                    else { self.state = .failed("Seeking keeps failing. Quit and reopen the app.") }
                    return
                }
                let go = { [weak self] in
                    guard let self, gen == self.generation else { return }
                    let margin = CMTime(seconds: 0.03, preferredTimescale: 1_000_000_000)
                    let hostNow = CMClockGetTime(CMClockGetHostTimeClock())
                    if CMTimeCompare(hostNow, CMTimeSubtract(hostStart, margin)) >= 0 {
                        // Seeking took longer than our lead; try again with more.
                        if lead < 8 { self.syncStart(lead: lead * 2) }
                        else { self.player.rate = 1; self.pausedAt = nil; self.state = .playing }
                        return
                    }
                    self.player.setRate(1, time: .invalid, atHostTime: hostStart)
                    self.pausedAt = nil
                    self.state = .playing
                }
                if self.player.status == .readyToPlay {
                    self.player.preroll(atRate: 1) { _ in DispatchQueue.main.async(execute: go) }
                } else {
                    go()
                }
            }
        }
    }

    private func tick() {
        let now = Date()
        switch state {
        case .waiting:
            if case .before(let wait) = schedule(now).phase(at: now, duration: duration), wait > 2.5 {
                break
            }
            evaluate()
        case .starting:
            // Watchdog: a seek/preroll that never calls back shouldn't strand us.
            if now.timeIntervalSince(startingSince) > 12 { syncStart() }
        case .playing:
            if now.timeIntervalSince(lastDriftCheck) >= 1 {
                lastDriftCheck = now
                checkDrift(now)
            }
        default:
            break
        }
        render()
    }

    private func checkDrift(_ now: Date) {
        guard player.timeControlStatus == .playing else { return }
        let expected = schedule(now).position(at: now)
        let actual = player.currentTime().seconds
        guard actual.isFinite else { return }
        let drift = actual - expected
        lastDrift = drift
        switch Correction.forDrift(drift) {
        case .none:
            if nudging { player.rate = 1; nudging = false }
        case .nudge(let rate):
            if player.rate != rate { player.rate = rate }
            nudging = true
        case .jump:
            syncStart()
        }
    }

    // MARK: Controls

    private func installControls() {
        func press(_ type: UIPress.PressType, _ action: Selector) -> UITapGestureRecognizer {
            let g = UITapGestureRecognizer(target: self, action: action)
            g.allowedPressTypes = [NSNumber(value: type.rawValue)]
            view.addGestureRecognizer(g)
            return g
        }
        _ = press(.playPause, #selector(togglePlayPause))
        _ = press(.select, #selector(toggleOverlay))
        _ = press(.upArrow, #selector(showSettings))
        let menu = press(.menu, #selector(hideOverlay))
        menu.isEnabled = false          // only swallow Menu while the overlay is up
        menuRecognizer = menu

        let swipeUp = UISwipeGestureRecognizer(target: self, action: #selector(showSettings))
        swipeUp.direction = .up
        view.addGestureRecognizer(swipeUp)
        let swipeDown = UISwipeGestureRecognizer(target: self, action: #selector(toggleOverlay))
        swipeDown.direction = .down
        view.addGestureRecognizer(swipeDown)

        // iPhone Remote / Control Center / Siri. Scrubbing is deliberately off.
        let center = MPRemoteCommandCenter.shared()
        center.togglePlayPauseCommand.addTarget { [weak self] _ in self?.togglePlayPause(); return .success }
        center.playCommand.addTarget { [weak self] _ in
            if self?.state == .paused { self?.togglePlayPause() }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            if self?.state == .playing || self?.state == .starting { self?.togglePlayPause() }
            return .success
        }
        center.changePlaybackPositionCommand.isEnabled = false
        center.skipForwardCommand.isEnabled = false
        center.skipBackwardCommand.isEnabled = false
        center.seekForwardCommand.isEnabled = false
        center.seekBackwardCommand.isEnabled = false
    }

    @objc private func togglePlayPause() {
        // The same physical press can arrive both as a UIPress and a remote
        // command; ignore the echo.
        let now = Date()
        guard now.timeIntervalSince(lastToggle) > 0.35 else { return }
        lastToggle = now

        switch state {
        case .playing, .starting:
            generation += 1
            player.pause()
            nudging = false
            pausedAt = now
            state = .paused
        case .paused:
            evaluate()          // jump to where the movie should be now
        default:
            break
        }
    }

    @objc private func toggleOverlay() { overlayVisible.toggle() }
    @objc private func hideOverlay() { overlayVisible = false }

    // MARK: Settings

    @objc private func showSettings() {
        guard presentedViewController == nil else { return }
        let now = Date()
        let s = schedule(now)
        let kind = settings.isCustomTarget ? "TEST / REHEARSAL" : "midnight"
        let message = """
        Countdown at \(Self.dayFormat.string(from: s.target)) (\(kind))
        Anchor \(Timecode.format(s.anchor, decimals: 2))\(settings.anchorIsDefault ? "  — NOT MEASURED YET" : "")
        Movie starts \(Self.clockFormat.string(from: s.movieStart))
        """
        let alert = UIAlertController(title: "Midnight Player", message: message, preferredStyle: .alert)

        for minutes in [1, 3, 10] {
            alert.addAction(UIAlertAction(title: "Test: countdown in \(minutes) min", style: .default) { [weak self] _ in
                self?.settings.customTarget = Date().addingTimeInterval(TimeInterval(minutes * 60))
                self?.targetChanged()
            })
        }
        alert.addAction(UIAlertAction(title: "Rehearsal: countdown at a time of day…", style: .default) { [weak self] _ in
            self?.askForTimeOfDay()
        })
        if settings.isCustomTarget {
            alert.addAction(UIAlertAction(title: "Back to midnight", style: .default) { [weak self] _ in
                self?.settings.customTarget = nil
                self?.targetChanged()
            })
        }
        alert.addAction(UIAlertAction(title: "Set anchor (timecode of \u{201C}Happy New Year!\u{201D})…", style: .default) { [weak self] _ in
            self?.askForAnchor()
        })
        // Larger anchor ⇒ that frame is reached sooner ⇒ the shout happens earlier.
        alert.addAction(UIAlertAction(title: "Shout 0.1 s earlier", style: .default) { [weak self] _ in
            self?.adjustAnchor(+0.1)
        })
        alert.addAction(UIAlertAction(title: "Shout 0.1 s later", style: .default) { [weak self] _ in
            self?.adjustAnchor(-0.1)
        })
        alert.addAction(UIAlertAction(title: "Re-check clock (\(clockCheck.host))", style: .default) { [weak self] _ in
            self?.clockCheck.run { self?.render() }
            self?.overlayVisible = true
        })
        alert.addAction(UIAlertAction(title: "Close", style: .cancel))
        present(alert, animated: true)
    }

    private func askForTimeOfDay() {
        let alert = UIAlertController(title: "Countdown at…",
                                      message: "Local time of day for the shout, e.g. 21:00 or 21:00:00. Reverts to midnight by itself after that run.",
                                      preferredStyle: .alert)
        alert.addTextField { $0.placeholder = "21:00" }
        alert.addAction(UIAlertAction(title: "Set", style: .default) { [weak self, weak alert] _ in
            guard let self, let text = alert?.textFields?.first?.text else { return }
            // "21:00" means 21 h 00 m (not 21 m 00 s) for a time of day.
            let normalized = text.split(separator: ":").count == 2 ? text + ":00" : text
            guard let secs = Timecode.parse(normalized), secs < 86_400 else { return }
            self.settings.customTarget = Schedule.nextOccurrence(ofSecondsIntoDay: secs, after: Date(),
                                                                 anchor: self.settings.anchor, duration: self.duration)
            self.targetChanged()
        })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        present(alert, animated: true)
    }

    private func askForAnchor() {
        let alert = UIAlertController(title: "Anchor",
                                      message: "Movie timecode where the crowd shouts \u{201C}Happy New Year!\u{201D}, e.g. 1:26:13.42",
                                      preferredStyle: .alert)
        alert.addTextField { [settings] field in field.text = Timecode.format(settings.anchor, decimals: 2) }
        alert.addAction(UIAlertAction(title: "Set", style: .default) { [weak self, weak alert] _ in
            guard let self, let text = alert?.textFields?.first?.text, let a = Timecode.parse(text) else { return }
            self.settings.anchor = a
            self.targetChanged()
        })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        present(alert, animated: true)
    }

    private func adjustAnchor(_ delta: TimeInterval) {
        settings.anchor += delta
        // While playing, the drift guard absorbs a small change smoothly
        // (pitch-corrected speed nudge) instead of a visible jump.
        if state != .playing { targetChanged() }
        overlayVisible = true
    }

    private func targetChanged() {
        if state == .paused { render() } else { evaluate() }
    }

    // MARK: Rendering

    private func buildViews() {
        playerLayer.player = player
        playerLayer.videoGravity = .resizeAspect
        view.layer.addSublayer(playerLayer)

        let serif = UIFont.systemFont(ofSize: 76, weight: .regular).fontDescriptor
            .withDesign(.serif)?.withSymbolicTraits(.traitItalic)
        cardTitle.font = serif.map { UIFont(descriptor: $0, size: 76) } ?? .italicSystemFont(ofSize: 76)
        cardTitle.textColor = UIColor(white: 0.92, alpha: 1)
        cardTitle.textAlignment = .center
        cardSubtitle.font = .monospacedDigitSystemFont(ofSize: 38, weight: .regular)
        cardSubtitle.textColor = UIColor(white: 0.7, alpha: 1)
        cardSubtitle.textAlignment = .center
        cardSubtitle.numberOfLines = 0
        cardNote.font = .systemFont(ofSize: 26, weight: .regular)
        cardNote.textColor = UIColor(red: 0.95, green: 0.75, blue: 0.35, alpha: 1)
        cardNote.textAlignment = .center
        cardNote.numberOfLines = 0

        card.axis = .vertical
        card.alignment = .center
        card.spacing = 24
        [cardTitle, cardSubtitle, cardNote].forEach(card.addArrangedSubview)

        pauseLabel.font = .monospacedDigitSystemFont(ofSize: 28, weight: .regular)
        pauseLabel.textColor = UIColor(white: 0.85, alpha: 1)

        overlay.font = .monospacedSystemFont(ofSize: 24, weight: .regular)
        overlay.textColor = UIColor(white: 0.9, alpha: 1)
        overlay.numberOfLines = 0
        overlay.layer.shadowColor = UIColor.black.cgColor
        overlay.layer.shadowOpacity = 1
        overlay.layer.shadowRadius = 4
        overlay.layer.shadowOffset = .zero
        pauseLabel.layer.shadowColor = UIColor.black.cgColor
        pauseLabel.layer.shadowOpacity = 1
        pauseLabel.layer.shadowRadius = 4
        pauseLabel.layer.shadowOffset = .zero

        for v in [card, pauseLabel, overlay] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(v)
        }
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            card.widthAnchor.constraint(lessThanOrEqualTo: safe.widthAnchor),
            pauseLabel.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            pauseLabel.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            overlay.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            overlay.topAnchor.constraint(equalTo: safe.topAnchor),
        ])
    }

    private func render() {
        guard isViewLoaded else { return }
        let now = Date()
        let anchorWarning = settings.anchorIsDefault
            ? "Anchor not measured yet — swipe up › Set anchor"
            : ""

        card.isHidden = false
        pauseLabel.isHidden = true
        switch state {
        case .loading:
            cardTitle.text = "Loading…"
            cardSubtitle.text = ""
            cardNote.text = ""
        case .waiting:
            let s = schedule(now)
            let wait = s.movieStart.timeIntervalSince(now)
            cardTitle.text = "When Harry Met Sally\u{2026}"
            cardSubtitle.text = "begins in \(Timecode.format(wait, decimals: 0))"
            var notes = [String]()
            if settings.isCustomTarget {
                notes.append("TEST — countdown at \(Self.clockFormat.string(from: s.target)), not midnight")
            }
            if !anchorWarning.isEmpty { notes.append(anchorWarning) }
            cardNote.text = notes.joined(separator: "\n")
        case .starting, .playing:
            card.isHidden = true
        case .paused:
            card.isHidden = true
            pauseLabel.isHidden = false
            let behind = pausedAt.map { now.timeIntervalSince($0) } ?? 0
            pauseLabel.text = "Paused \(Timecode.format(behind, decimals: 0)) — play jumps ahead to stay on time"
        case .finished:
            cardTitle.text = "Happy New Year."
            cardSubtitle.text = ""
            cardNote.text = ""
        case .failed(let message):
            cardTitle.text = "Can\u{2019}t play"
            cardSubtitle.text = ""
            cardNote.text = message
        }

        overlay.isHidden = !overlayVisible
        if overlayVisible { overlay.text = statusText(now) }
    }

    private func statusText(_ now: Date) -> String {
        guard ready else { return "loading…" }
        let s = schedule(now)
        let toTarget = s.target.timeIntervalSince(now)
        let should = s.position(at: now)
        let actual = player.currentTime().seconds
        func row(_ k: String, _ v: String) -> String { k.padding(toLength: 14, withPad: " ", startingAt: 0) + v }
        var rows = [
            row("now", Self.clockFormat.string(from: now)),
            row("countdown at", Self.dayFormat.string(from: s.target) + (settings.isCustomTarget ? "   TEST" : "   midnight")),
            row(toTarget >= 0 ? "in" : "past", Timecode.format(abs(toTarget), decimals: 1)),
            row("movie start", Self.clockFormat.string(from: s.movieStart)),
            row("anchor", Timecode.format(s.anchor, decimals: 2) + (settings.anchorIsDefault ? "   NOT MEASURED" : "")),
            row("should be at", should >= 0 ? Timecode.format(should, decimals: 2) : "—"),
            row("is at", actual.isFinite ? Timecode.format(actual, decimals: 2) : "—"),
        ]
        if let d = lastDrift, state == .playing {
            rows.append(row("drift", String(format: "%+.3f s%@", d, nudging ? "   correcting" : "")))
        }
        if clockCheck.running {
            rows.append(row("clock", "checking \(clockCheck.host)…"))
        } else if let c = clockCheck.result {
            // offset > 0 means the Apple TV clock is behind true time.
            rows.append(row("clock", String(format: "%+.3f s vs %@ (±%.0f ms)", -c.offset, clockCheck.host, c.delay * 500)))
        } else {
            rows.append(row("clock", "\(clockCheck.host) unreachable"))
        }
        rows.append(row("state", "\(state)"))
        return rows.joined(separator: "\n")
    }
}
