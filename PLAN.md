# When Exactly Did Harry Meet Sally: design plan

Goal: play *When Harry Met Sally…* at a New Year's party so that the on-screen
countdown ("…three, two, one, Happy New Year!") hits exactly **00:00:00 local
time**, or any other target time for testing. Pressing pause and then play
should resume **where the movie should be right now**, so it still lands on
midnight. Ideally only the Apple TV or the LG TV is involved.

> **Decisions (Dec 4):**
> - **Option B, the LG webOS app** (`lgtv/`), using our own movie file.
> - The crowd's "Happy New Year!" hits midnight.
> - Play always jumps ahead after a pause.
> - No computer at the party. The Mac is used once, to install.
> - LG web apps can't read USB drives, so the movie is packaged inside the
>   app. The first test is whether a full-size package installs.
> - The Apple TV app (`MidnightPlayer/`) stays as a fallback. CI builds it
>   with Xcode.
>
> **Update (Dec 29): the TV is rooted** with
> [manifestbro](https://github.com/slatinsky/manifestbro), which installs
> Homebrew Channel and gives a root shell.
> - `tools/lgtv_deploy.py` installs the app over SSH (Homebrew Channel's
>   SSH server; telnet is off) with webOS's own installer. No Developer Mode is needed, so nothing expires.
> - The movie is stored once on the TV and hard-linked into the app,
>   instead of being packed inside it. Playing straight from USB is an
>   option.
>
> Setup steps are in [README.md](README.md).

---

## 1. Core idea: the movie position depends only on the clock

Define two constants:

| symbol | meaning | example |
|---|---|---|
| `T` | target wall-clock time | 2027-01-01 00:00:00 local |
| `A` | anchor: the point in *your copy* of the film where the crowd hits zero | ≈ 1:2x:xx (measure it, see §5) |

The correct playback position at wall-clock time `t` is

```
P(t) = A − (T − t)
```

Every event is handled by the same rule, **seek to P(now) and play**:

| event | behaviour |
|---|---|
| app opened before the start time `T − A` | hold on a title card showing "starts in mm:ss", then start by itself |
| app opened late | start partway through, at `P(now)` |
| play after pause | jump to `P(now)` (like pausing live TV) |
| app crash, relaunch, Apple TV reboot | come back at `P(now)` with nothing to recover |
| test mode | set `T = now + N minutes` |

Because nothing needs to be remembered, the system can't get out of step. The
worst case is a jump.

```
wall clock  T−A ──────────────── pause ░░░░ play ─────────────── T (00:00:00)
movie       0:00 ─────────────── x      ⤳ x+Δ  ─────────────── A ("Happy New Year!")
                                         └ skips the Δ seconds of film missed during the pause
```

---

## 2. Hard constraints

1. **iTunes / Apple TV app purchases use FairPlay DRM.** Only Apple's TV app
   can play them. Your own code can't open the file. The TV app can only be
   steered remotely over the Apple TV's network remote-control protocol (the
   one the iPhone Remote uses). In practice that means `pyatv` or Home
   Assistant running on *another device*.
2. **Third-party players (Infuse, Plex, VLC) can't run a schedule.** Infuse
   reportedly ignores remote "set position" commands
   ([Firecore forum](https://community.firecore.com/t/missing-set-position-tvos-15-native-protocols-home-assistant/34566.md)).
3. So the choice is:
   - **No computer at the party** → a small app of your own on the Apple TV
     (or LG TV) playing **your own movie file**.
   - **Use the purchased copy** → a small always-on helper on the network (a
     Raspberry Pi, a Mac, or an existing Home Assistant box), or do it by hand.

---

## 3. Options

| | A. Custom tvOS app (recommended) | B. LG webOS web app | C. Purchased copy + pyatv/Home Assistant | D. By hand + phone helper |
|---|---|---|---|---|
| Video source | your file (MP4/MOV) | your file | iTunes purchase | either |
| Device at the party | Apple TV only | LG TV only | Apple TV + Pi/Mac/HA | Apple TV + your phone |
| Accuracy at midnight | ~1 frame (plus clock error, ~0.1 s) | ~0.1–0.5 s | ~1 s (positions reported in whole seconds) | ~1–2 s |
| Pause → resume handled by itself | yes | yes | yes (watches play state, then seeks) | no: you scrub to the time shown on your phone |
| One-time setup | a Mac with Xcode, 1–2 evenings | any computer with webOS CLI, 1–2 evenings | Pi/HA + Python script, 1 evening | build a tiny web page, about 1 hour |
| Main risks | 7-day signing with a free Apple ID; multi-GB app install | dev-mode session expiry; how to get a large video file into the app (needs a test first) | tvOS updates have broken pyatv before; seek precision | human error after a few drinks |

**Recommendation:** build **A**, and keep **D** as the backup that needs no
code. If you have no Mac, use **B**. If you really want the purchased copy,
use **C**.

---

## 4. Option A in detail: the "Midnight Player" tvOS app

### 4.1 Pieces
- **Player:** `AVPlayer` drawing into a custom `AVPlayerLayer` view, *not*
  `AVPlayerViewController`. That way the app owns the transport controls and
  the system scrubber can't drift it.
- **Movie:** included in the app bundle (simplest and works offline). Remux
  or encode to MP4 (H.264 or HEVC, AAC or AC-3 audio). AVPlayer won't play
  MKV. Example: `ffmpeg -i in.mkv -c copy -map 0:v:0 -map 0:a:0 out.mp4`
  works if the codecs are already compatible.
- **Schedule:** `T` (default: the next 00:00:00 local), `A` (constant from
  §5), and an optional `offset` (see §6, broadcast delay).
- **Precise start:** seek with `toleranceBefore/After = .zero`, wait until the
  player is ready, then call
  `player.setRate(1, time: P(now + lead), atHostTime: hostNow + lead)` with
  `lead ≈ 0.5 s`, so the first frame comes out at exactly the right moment.
- **Drift guard:** every 30 s, compare `currentTime` with `P(now)`. If they
  differ by more than 0.25 s, nudge the rate (for example 1.03×, pitch
  corrected) until they match. Jump only if the gap is larger than 3 s.
  With a local file, drift should be close to zero.
- **Clock check:** a small SNTP query to `time.apple.com` at launch. The app
  shows the clock error in the status overlay and can correct for it. The
  Apple TV is normally within ~0.1 s.

### 4.2 Remote mapping (Siri Remote and iPhone Remote / Control Center)
| input | action |
|---|---|
| Play/Pause | pause; on play, seek to `P(now)` and resume |
| Up/Down (or swipe) | show/hide the status overlay: target, `P(now)`, drift, clock error, time to midnight |
| Left/Right | ignored by default (no scrubbing). In calibration mode: shift `A` by ±0.1 s |
| Menu, long press | settings: target time, test mode, pause behaviour, calibration |

Also register `MPRemoteCommandCenter` play/pause handlers so the iPhone Remote
behaves the same way.

### 4.3 Pause behaviour (setting)
- **Live (default, what you asked for):** resuming jumps ahead by the paused
  time.
- **Catch-up (optional extra):** resume *where you paused* and make up the
  lost time by skipping marked "slack" segments that come later. This film
  has natural slack: the documentary-style **couples interview vignettes**
  are self-contained and can be dropped. Total slack = the sum of their
  lengths, likely a few minutes. If the lost time is larger than the slack
  left before midnight, fall back to a Live jump. This needs a list of
  segment in/out times, measured once.

### 4.4 Screens
- **Before start:** a dark title card with "*When Harry Met Sally…* begins in
  12:34". The movie starts by itself at `T − A`.
- **During:** the movie, with no on-screen controls unless you ask for the
  overlay.
- **After midnight:** just keep playing to the credits.

### 4.5 Getting it onto the Apple TV
- Xcode on a Mac. Pair the Apple TV under *Settings › Remotes and Devices ›
  Remote App and Devices*, then build and run over Wi-Fi.
- **No paid developer account is needed.** Xcode's free "Personal Team"
  signing works with any ordinary Apple ID: *Xcode › Settings › Accounts ›
  +*. The Apple ID used for signing doesn't have to be the one signed in on
  the Apple TV. A school or work (Managed) Apple ID usually can't be used
  for this, so use a personal one.
- A free-signed app expires after **7 days**, so do the final install on
  ~Dec 27. Re-installing from Xcode resets the clock. Free accounts also
  have small limits on app IDs and devices, which is plenty for one app.
- **Do a test install in week 1.** If free signing to the Apple TV is
  refused, change plan:
  - Option C (use the Mac as the pyatv helper), or
  - Option B (LG webOS, which needs no Apple signing).
- A multi-GB install over Wi-Fi is slow. Do a full trial install well
  before the party.

---

## 5. Measuring the anchor `A`

Measure it **on the exact copy you'll play**. Copies differ by several
seconds because of different studio logos at the start, and 25 fps PAL
copies run ~4 % fast.

- **File:** open it in `mpv`, step frame by frame (`.` / `,`), and note the
  timestamp where the crowd's "one!" ends and "Happy New Year!" begins.
  Record it to 0.01 s.
- **iTunes copy:** the scrub bar shows whole seconds. Find the second, then
  fine-tune by ear in test mode with a ±0.1 s calibration offset.
- Decide which moment you mean. Reportedly the fan tradition (start around
  10:30 PM) lines up **Harry's declaration** with midnight rather than the
  crowd's count
  ([Rob Reiner via AOL](https://www.aol.com/articles/rob-reiner-shared-harry-met-190516771.html)).
  `A` is just a number, so either works. Choose before the party.

Start time = `T − A`. For example, if `A = 1:26:00`, press play at 22:34:00.

---

## 6. Gotchas

- **Time zone:** confirm the Apple TV (or LG) time zone is right. That's the
  most likely way to be off by exactly one hour.
- **Broadcast delay:** if guests also watch the Times Square ball drop on
  another screen, that broadcast or stream runs **5–60 s behind real time**.
  The `offset` setting lets you line up with the broadcast instead of the
  true time, if that's what the room will compare against.
- **Sleep and screensaver:** AVPlayer keeps the screen awake while playing.
  Also set Apple TV *Sleep After* to Never for the night. Watch out for
  HDMI-CEC switching the TV input.
- **Automatic updates:** turn off automatic tvOS/webOS updates for the week.
  An update overnight could reboot the box or break pyatv (Option C).
- **Option B:** LG Developer Mode sessions expire (reported as 50 h on older
  firmware and ~1000 h on newer), and **sideloaded apps are removed when the
  session lapses**. Press *Extend* on Dec 31
  ([LG docs](https://webostv.developer.lge.com/develop/getting-started/developer-mode-app)).
- **Option C:** Home Assistant's cached `media_position` can be stale
  ([HA forum](https://community.home-assistant.io/t/apple-tv-integration-tvos-15-beta/321151/103)).
  Use pyatv's push updates directly rather than polling.

---

## 7. Test plan

1. **Test mode, short:** `T = now + 3 min`, so the movie starts ~3 minutes
   before the anchor. Film the TV and a phone showing
   [time.gov](https://time.gov) in the same shot. Check frame by frame that
   "Happy New Year" lands on :00.
2. **Pause:** pause for 20 s, 2 min, and 10 min, then resume. Check that
   midnight still lands.
3. **Abuse:** force-quit the app mid-movie, reboot the Apple TV, pull the
   network, press Play many times quickly. Each should come back at `P(now)`.
4. **Late launch:** open the app 20 minutes after the start time.
5. **Full run:** a whole-movie rehearsal with `T` set to some evening, for
   example 21:00, on the actual TV.
6. **Dec 31:** launch the app at ~22:00. Check the clock-error readout. Keep
   the phone helper page (Option D) open as a backup.

---

## 8. Milestones

| by | do |
|---|---|
| Dec 10 | Decide A/B/C. Have the file. Measure `A`. Build the phone helper page (D) as a backup |
| Dec 17 | First working build: scheduled start + Live pause |
| Dec 22 | Overlay, settings, test mode, clock check. Run tests 1–4 |
| Dec 27 | Final install (fresh 7-day signature). Full rehearsal (test 5) |
| Dec 31 | Pre-flight (test 6) |

---

## 9. Open questions

1. Do you have a **Mac** with Xcode? (This decides between A and B.)
2. Do you already have a **movie file**, or only the iTunes purchase?
3. Do you run **Home Assistant** or have a spare Raspberry Pi? (This makes C
   cheap.)
4. Which moment should hit midnight: the crowd's "Happy New Year!" or Harry's
   declaration?
5. Pause behaviour: always **Live** jump, or try **Catch-up** using the
   couples vignettes?
