# WhenExactlyDidHarryMeetSally

Play *When Harry Met Sally…* so that the crowd's countdown shout, "Happy New
Year!", lands exactly at **00:00:00**. Pausing doesn't break it: pressing
play again jumps ahead to where the movie should be, like pausing live TV.

```
position(now) = anchor − (midnight − now)
```

Launching, resuming, returning to the app and changing a setting all do the
same thing: seek to where the movie should be a moment from now, wait for
that moment, then play. A once-a-second check trims any remaining error by
playing ±5 % faster or slower, with the pitch kept the same.

**At the party only the TV is involved.** A computer is needed once, before
the party, to prepare the file and install the app. The design notes are in
[PLAN.md](PLAN.md).

| path | what |
|---|---|
| `lgtv/` | **the LG webOS app** (the main route) |
| `MidnightPlayer/` | an Apple TV version of the same app, if signing for Apple TV ever works out |
| `tools/prepare_movie.sh` | converts your movie file into one the TV plays |
| `tools/package_lg.sh` | builds the LG app package (`.ipk`), with the movie inside |
| `web/sync.html` | backup with no app: a phone page showing "the movie should read 1:02:13" |
| `.github/workflows/ci.yml` | CI: unit tests, a browser end-to-end test, LG packaging, and an Xcode build of the Apple TV app |

---

## LG TV: setup

### 0. On the TV (once)
1. In the LG Content Store, install **Developer Mode**. Sign in with a free
   LG developer account from <https://webostv.developer.lge.com>.
2. Turn **Dev Mode Status** on (the TV restarts), then turn **Key Server**
   on. Note the IP address and passphrase it shows.
3. Settings:
   - Set the time **automatically** and check the **time zone**.
   - Turn off **Auto Power Off**: the TV switches itself off after 4 hours
     with no remote presses. It's under the Eco or power-saving settings
     (the name varies by model).
   - Turn off automatic software updates until January.

### 1. On the Mac (once)
```bash
brew install ffmpeg mpv node
```
```bash
npm install -g @webos-tools/cli
```
```bash
ares-setup-device
```
In `ares-setup-device`, add a device named `tv` with the TV's IP, port 9922
and user `prisoner`. Then fetch the key, entering the passphrase from the
Developer Mode app:
```bash
ares-novacom --device tv --getkey
```

### 2. Prepare the movie
```bash
tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv
```
This writes `lgtv/movie/movie.mp4`: H.264 or HEVC video with stereo AAC
audio, at most 1080p. Sources over 4 GB are re-encoded to HEVC so the file
fits on the TV. Add `--small` to force a ~1.5 GB encode, or `--preview` for a
tiny 480p copy that keeps identical timing.

**LG web apps can't read USB sticks**, so the movie has to go inside the app
package. LG doesn't publish a size limit, so **install the `--preview`
version first**, then the full one, well before the party.

### 3. Measure the anchor
The anchor is the timecode where the crowd finishes "…two, one" and shouts
"Happy New Year!". Measure it on the file from step 2:
```bash
mpv --osd-fractions --osd-level=3 --start=1:24:00 lgtv/movie/movie.mp4
```
In mpv:
- `[` and `]` change speed.
- `space` pauses.
- `,` and `.` step one frame at a time.

Note the time to about 0.05 s.

### 4. Package and install
```bash
APP_ID=edu.yourname.midnight ANCHOR=1:26:13.42 tools/package_lg.sh
```
```bash
ares-install --device tv dist/*.ipk
```
```bash
ares-launch --device tv edu.yourname.midnight
```
`ANCHOR` builds your measurement into the app. You can still fine-tune it on
the TV.

### 5. Using it
Open **Midnight** on the TV any time before about 22:30. It shows "begins in
mm:ss" and starts by itself.

| LG remote | does |
|---|---|
| **OK** (or ▶ / ❚❚, or a pointer click on the picture) | pause; press again to **jump ahead** and stay on time |
| **▲** or BLUE | status readout: times, drift, TV clock error |
| **▼** or RED | settings (see below) |
| **BACK** | closes the readout or settings. It never exits the app by accident; use HOME to leave |

The settings menu has:
- test countdowns in 1, 3 or 10 minutes;
- a rehearsal at a chosen time of day (◀▶ in 15-minute steps);
- *Back to midnight*;
- the anchor: ◀▶ moves the shout 0.1 s later or earlier, and OK lets you type
  the value;
- *Correct TV clock from internet time* (on by default).

Test and rehearsal targets switch back to midnight by themselves once that
run's movie would have ended.

The app checks the TV's clock against internet time from `time.akamai.com`,
or `cloudflare.com` as a fallback. It corrects the clock only when the error
is more than twice the measurement's uncertainty, so correcting can't make it worse. The status readout shows
the result.

**Developer Mode expires.** Recent TVs allow ~1000 hours and older ones 50
hours, and **apps are removed when it lapses**. Before the party, open the
Developer Mode app and press **Extend**. This needs no computer.

### 6. Test (December)
1. *▼ › Test: countdown in 3 min.* Film the TV next to
   [time.gov](https://time.gov) and check that the shout lands on :00. If it
   doesn't, adjust with ◀▶ on Anchor.
2. Pause for 20 s, for 2 minutes, and for 10 minutes. Each time, resuming
   must still land the shout on time.
3. Press HOME and reopen the app. Switch the TV off and on. Both should come
   back in sync.
4. Do one full rehearsal from 0:00, using *Rehearsal* set to an evening time.

---

## Tests

```bash
TZ=America/New_York node --test lgtv/test/*.test.js
```
Unit tests for the timing core.

```bash
node lgtv/test/e2e.js
```
Runs the real app in headless Chromium with a generated 3-minute video
(needs ffmpeg and Playwright).

```bash
cd MidnightPlayer && swift test
```
The Apple TV version's core tests.

CI (`.github/workflows/ci.yml`) runs all of these, packages the LG app with
LG's own tool, and builds the Apple TV app with Xcode on a macOS runner.

## Apple TV version (optional)

`MidnightPlayer/` has the same behaviour as a tvOS app:

```bash
tools/prepare_movie.sh in.mkv --dest tvos
```
```bash
cd MidnightPlayer && xcodegen && open MidnightPlayer.xcodeproj
```

Choose a Personal Team for signing and run it on the Apple TV. CI checks that
it compiles, but installing it still needs Apple signing.

## Backup with no app

Open `web/sync.html` on your phone. It shows when to press play and, live,
what the movie should read right now. After a pause, scrub to that number.
