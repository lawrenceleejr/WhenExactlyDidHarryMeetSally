import Foundation
import Network

/// Asks an NTP server how far off the Apple TV's clock is. Display-only: the
/// Apple TV already syncs its clock, this just lets you *see* that it did.
final class ClockCheck {
    private(set) var result: NTP.Sample?
    private(set) var host = "time.apple.com"
    private(set) var running = false
    private let queue = DispatchQueue(label: "ClockCheck")

    func run(host: String = "time.apple.com", samples: Int = 4, completion: @escaping () -> Void) {
        guard !running else { return }
        running = true
        self.host = host
        var collected: [NTP.Sample] = []

        func attempt(_ remaining: Int) {
            guard remaining > 0 else {
                let best = NTP.best(collected)
                DispatchQueue.main.async {
                    self.result = best
                    self.running = false
                    completion()
                }
                return
            }
            let conn = NWConnection(host: NWEndpoint.Host(host), port: 123, using: .udp)
            var done = false
            let finish = {
                guard !done else { return }
                done = true
                conn.stateUpdateHandler = nil
                conn.cancel()
                self.queue.asyncAfter(deadline: .now() + 0.25) { attempt(remaining - 1) }
            }
            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    let t0 = Date()
                    conn.send(content: Data(NTP.request(sentAt: t0)), completion: .contentProcessed { _ in })
                    conn.receiveMessage { data, _, _, _ in
                        let t3 = Date()
                        if let data, let s = NTP.sample(response: [UInt8](data), sentAt: t0, receivedAt: t3) {
                            collected.append(s)
                        }
                        finish()
                    }
                case .failed, .cancelled:
                    finish()
                default:
                    break
                }
            }
            conn.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 2) { finish() }   // timeout
        }
        queue.async { attempt(samples) }
    }
}
