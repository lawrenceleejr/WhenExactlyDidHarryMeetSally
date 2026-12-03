# WhenExactlyDidHarryMeetSally

Play *When Harry Met Sally…* on an Apple TV so that the crowd's countdown
shout, "Happy New Year!", lands exactly at **00:00:00**. Pausing doesn't break
it: pressing play jumps ahead to where the movie should be, like pausing live
TV. The design is in [PLAN.md](PLAN.md).

```
position(now) = anchor − (midnight − now)
```

Launching, resuming, coming back from the home screen and changing a setting
all do the same thing: seek to that position and start on a precise
host-clock tick.

| path | what |
|---|---|
| `MidnightPlayer/` | the tvOS app (UIKit + AVFoundation) |
| `MidnightPlayer/Sources/Core/` | the timing logic only, platform-independent and unit-tested |
| `tools/prepare_movie.sh` | converts your movie file into an MP4 the Apple TV can play and puts it in `MidnightPlayer/Movie/` |
| `web/sync.html` | backup with no app: a phone page that shows "the movie should read 1:02:13" |

---

## 1. One-time setup on the Mac

```bash
brew install xcodegen ffmpeg mpv
```

## 2. Prepare the movie

```bash
tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv
```

This writes `MidnightPlayer/Movie/movie.mp4`. When the codecs are already
compatible it's a fast remux; otherwise it re-encodes. The movie is
git-ignored and never committed.

For quick development installs, make a small 480p copy instead. It has the
same timing:

```bash
tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv --preview
```

## 3. Measure the anchor

The anchor is the timecode in `movie.mp4` where the crowd finishes "…two,
one" and shouts "Happy New Year!". Measure it on **this file**, because
different releases are offset by several seconds.

```bash
mpv --osd-fractions --osd-level=3 --start=1:24:00 MidnightPlayer/Movie/movie.mp4
```

In mpv:
- `[` and `]` slow down or speed up playback; 0.5× helps you hear the
  onset.
- `space` pauses.
- `,` and `.` step one frame at a time.

Write the time down to about 0.05 s. Then set it either in
`Sources/Core/PlayerSettings.swift` (`defaultAnchor`) or on the Apple TV
under *swipe up › Set anchor*. Until you do, the start screen shows a
warning.

## 4. Build and install on the Apple TV (free Apple ID, no paid account)

```bash
cd MidnightPlayer && xcodegen
```

```bash
open MidnightPlayer.xcodeproj
```

1. Open `project.yml` (or the target's *Signing & Capabilities* tab) and
   change `com.example.midnightplayer` to something unique, for example
   `edu.yourname.midnightplayer`.
2. Under *Signing & Capabilities*, choose your **Personal Team**. Add a
   personal Apple ID under *Xcode › Settings › Accounts* if it isn't listed.
3. On the Apple TV, open *Settings › Remotes and Devices › Remote App and
   Devices*. The Apple TV then appears in Xcode's device list; pair it.
4. Pick the Apple TV as the run destination and press ⌘R.

A free signature lasts **7 days**. Do the final install around Dec 27 and
press ⌘R again if needed. Installing the full-size movie over Wi-Fi takes a
while, so use the `--preview` copy while you're iterating.

## 5. Using it

Open **Midnight** on the Apple TV any time before about 22:30. It shows
"begins in mm:ss" and starts by itself.

| Siri Remote | does |
|---|---|
| Play/Pause | pause; press again to jump to where the movie should be now |
| Click (centre) or swipe down | show/hide the status readout (times, drift, clock error) |
| Swipe up or click up | settings: test countdowns, rehearsal time, anchor, ±0.1 s calibration, clock re-check |
| Menu | hides the readout; otherwise goes to the home screen. Reopening the app puts you back in sync |

Scrubbing is disabled on purpose.

**Testing:** *swipe up › Test: countdown in 3 min* starts the movie 3 minutes
before the countdown. To check timing, film the TV next to
[time.gov](https://time.gov). Test and rehearsal targets switch back to
midnight automatically once that run's movie would have ended, so a
forgotten test setting can't spoil the party.

## 6. Run the core tests (any Mac, or Linux with Swift)

```bash
cd MidnightPlayer && swift test
```

## Backup with no app

Open `web/sync.html` on your phone. Enter the anchor and it shows the time
to press play (Apple TV app, purchased copy) and, live, what the movie
should read right now. After a pause, scrub to that number.
