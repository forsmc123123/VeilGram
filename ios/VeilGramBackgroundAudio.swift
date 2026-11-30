import AVFAudio
import Foundation

/// Owns the mixing audio session only while background message delivery needs it.
final class VeilGramBackgroundAudio {
    private static let silence: Data = {
        // One second of mono 8 kHz, 16-bit PCM. The header includes the data length.
        var wav = Data(base64Encoded: "UklGRqQ+AABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YYA+AAA=")!
        wav.append(Data(count: 16000))
        return wav
    }()

    private var player: AVAudioPlayer?
    private var observers: [NSObjectProtocol] = []
    private var interrupted = false
    private var nextAttempt = Date.distantPast
    var onSessionChanged: (() -> Void)?
    var isPlaying: Bool { self.player?.isPlaying == true }

    init() {
        let center = NotificationCenter.default
        self.observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let self, let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
            self.interrupted = type == .began
            if self.interrupted { self.stop(releaseSession: false) }
            self.onSessionChanged?()
        })
        self.observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            self?.player = nil
            self?.interrupted = false
            self?.onSessionChanged?()
        })
    }

    func update(enabled: Bool, otherAudioActive: Bool) {
        guard enabled && !otherAudioActive && !self.interrupted else {
            self.stop(releaseSession: !otherAudioActive && !self.interrupted)
            return
        }
        guard !self.isPlaying, Date() >= self.nextAttempt else { return }
        self.nextAttempt = Date(timeIntervalSinceNow: 2)
        let session = AVAudioSession.sharedInstance()
        do {
            let player = try AVAudioPlayer(data: Self.silence)
            player.numberOfLoops = -1
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
            self.player = player
            if !player.play() { self.stop(releaseSession: true) }
        } catch {
            self.stop(releaseSession: true)
        }
    }

    private func stop(releaseSession: Bool) {
        guard let player = self.player else { return }
        self.player = nil
        player.stop()
        if releaseSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        }
    }

    deinit {
        for observer in self.observers { NotificationCenter.default.removeObserver(observer) }
        self.stop(releaseSession: true)
    }
}
