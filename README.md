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
the party, to install the app. The design notes are in [PLAN.md](PLAN.md).

| path | what |
|---|---|
| `lgtv/` | **the LG webOS app** (the main route) |
| `tools/lgtv_deploy.py` | installs it on a **rooted** LG TV over SSH: app, movie, status, launch, uninstall |
| `tools/prepare_movie.sh` | converts your movie file into one the TV plays |
| `MidnightPlayer/` | an Apple TV version of the same app, if signing for Apple TV ever works out |
| `web/sync.html` | backup with no app: a phone page showing "the movie should read 1:02:13" |
| `.github/workflows/ci.yml` | CI: unit tests, a browser end-to-end test, the deploy tool against a fake TV, LG packaging, and an Xcode build of the Apple TV app |

---

## LG TV (rooted): setup

These steps assume the TV is **rooted with
[manifestbro](https://github.com/slatinsky/manifestbro)**. manifestbro
installs **Homebrew Channel**, whose **SSH server** gives a root shell
(user `root`, port 22). Telnet isn't needed and can stay off.

On a rooted TV, apps install directly, with no LG Developer Mode, no
developer account and **no expiry**.

### 0. On the TV (once)
1. **Homebrew Channel › Settings:**
   - Turn on **SSH Server**. Telnet can stay off.
   - Turn on **Block system updates**, as manifestbro recommends. A firmware
     update can remove root.
2. If **LG's Developer Mode app** is installed, uninstall it. On a rooted TV
   its countdown can delete developer-installed apps, this one included. The
   deploy script warns you if it finds it.
3. **TV settings:**
   - Set the time **automatically** and check the **time zone**.
   - Turn off **Auto Power Off**: the TV switches itself off after 4 hours
     with no remote presses. It's under the Eco or power-saving settings
     (the name varies by model).
4. Note the TV's IP address (*Settings › Network*).

### 1. On the Mac (once)
```bash
brew install ffmpeg mpv
```
The deploy script needs nothing else: it uses the Mac's built-in `python3`
and `ssh`.

**Recommended: log in with a key instead of a password.** Homebrew
Channel's default root password is `alpine` unless you changed it. Copy your
key to the TV once, entering that password when asked:
```bash
ssh-copy-id root@192.168.1.50
```
If you don't have a key yet, make one first with `ssh-keygen -t ed25519`.
After that, nothing asks for a password. Without a key, the deploy script
asks for the password once per run.

### 2. Prepare the movie
```bash
tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv
```
This writes `lgtv/movie/movie.mp4`: H.264 or HEVC video with stereo AAC
audio, at most 1080p. Sources over 4 GB are re-encoded to HEVC. Add `--small`
to force a ~1.5 GB encode, or `--preview` for a tiny 480p copy with
identical timing.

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

### 4. Install
```bash
tools/lgtv_deploy.py install --tv 192.168.1.50 --anchor 1:26:13.42 --launch
```

What this does:
1. Opens one SSH connection as root and reuses it for every step. It
   checks the setup: webOS version, Homebrew
   Channel's developer flag, a leftover Developer Mode app, and the TV's
   clock and time zone.
2. Builds the app package without the movie, with your anchor built in, and
   installs it with webOS's own installer.
3. Streams the movie over SSH once to `/media/developer/midnight/`, with a
   progress bar, after checking there's room. It then hard-links the movie into the
   app, so it takes no extra space and survives app updates. If the movie
   hasn't changed, running the command again **skips the upload**.

| | |
|---|---|
| show what's on the TV | `tools/lgtv_deploy.py status --tv 192.168.1.50` |
| update the app only | `tools/lgtv_deploy.py install --tv … --anchor … --no-movie` |
| play the movie from a **USB stick** instead (put `movie.mp4` on it) | `tools/lgtv_deploy.py install --tv … --usb` |
| open the app from the Mac | `tools/lgtv_deploy.py launch --tv 192.168.1.50` |
| remove the app and the stored movie | `tools/lgtv_deploy.py uninstall --tv 192.168.1.50` |
| other SSH settings | `--user`, `--ssh-port`, `-i ~/.ssh/key`, `-o Option=value` (passed to `ssh`) |

The app looks for the movie inside itself first, then directly in
`/media/developer/midnight/`. *▲ › movie file* shows which one it's playing.
USB playback relies on the TV's web engine following a symlink onto the
stick. If the app says it can't load the movie in USB mode, re-run without
`--usb`.

<details>
<summary>Installing by hand over SSH instead</summary>

On the Mac, in the repo, build the package. It's written to
`dist/com.example.midnight_1.0.0_all.ipk`:
```bash
tools/lgtv_deploy.py build --anchor 1:26:13.42
```
Copy the package to the TV. This uses `cat` over SSH because the TV's SSH
server may not support the SFTP protocol that modern `scp` uses:
```bash
ssh root@TV 'cat > /tmp/m.ipk' < dist/com.example.midnight_1.0.0_all.ipk
```
Install it, then wait for `"state": "installed"` and press Ctrl-C:
```bash
ssh root@TV "luna-send -w 60000 -i luna://com.webos.appInstallService/dev/install '{\"id\":\"com.ares.defaultName\",\"ipkUrl\":\"/tmp/m.ipk\",\"subscribe\":true}'"
```
Copy the movie into its storage folder:
```bash
ssh root@TV 'mkdir -p /media/developer/midnight && cat > /media/developer/midnight/movie.mp4' < lgtv/movie/movie.mp4
```
Link it into the app:
```bash
ssh root@TV 'ln /media/developer/midnight/movie.mp4 /media/developer/apps/usr/palm/applications/com.example.midnight/movie/movie.mp4'
```
</details>

### 5. Using it
Open **Midnight** on the TV any time before about 22:30. It shows "begins in
mm:ss" and starts by itself.

| LG remote | does |
|---|---|
| **OK** (or ▶ / ❚❚, or a pointer click on the picture) | pause; press again to **jump ahead** and stay on time |
| **▲** or BLUE | status readout: times, drift, TV clock error, movie file |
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
is more than twice the measurement's uncertainty, so correcting can't make
it worse.

### 6. Test (this week)
1. *▼ › Test: countdown in 3 min.* Film the TV next to
   [time.gov](https://time.gov) and check that the shout lands on :00. If it
   doesn't, adjust with ◀▶ on Anchor.
2. Pause for 20 s, for 2 minutes, and for 10 minutes. Each time, resuming
   must still land the shout on time.
3. Press HOME and reopen the app. Switch the TV off and on. Both should come
   back in sync.
4. Do one full rehearsal from 0:00, using *Rehearsal* set to an evening time.

### Not rooted?
Use LG's Developer Mode instead:
1. Install the Developer Mode app, turn on Dev Mode and Key Server, and set
   up `ares-setup-device` and `ares-novacom --getkey` from
   `npm i -g @webos-tools/cli`.
2. Build the package with the movie inside:
   ```bash
   APP_ID=… ANCHOR=… tools/package_lg.sh
   ```
3. Install it:
   ```bash
   ares-install --device tv dist/*.ipk
   ```

Without root, web apps can't read USB sticks, which is why the movie goes
inside the package. Developer Mode also expires, removing the app; press
*Extend* before the party.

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
python3 tools/test_lgtv_deploy.py
```
Tests the deploy tool against a **fake rooted TV**: a real OpenSSH server on
localhost, plus a stand-in installer that unpacks the `.ipk` the way webOS
does. It covers install, skipped re-uploads, changed
movies, USB mode, status, an unreachable TV and uninstall. It also checks that the generated
`.ipk` matches the layout of LG's `ares-package` output.

```bash
cd MidnightPlayer && swift test
```
The Apple TV version's core tests.

CI (`.github/workflows/ci.yml`) runs all of these and builds the Apple TV app
with Xcode on a macOS runner.

## Apple TV version (optional)

`MidnightPlayer/` has the same behaviour as a tvOS app:
```bash
tools/prepare_movie.sh in.mkv --dest tvos
```
```bash
cd MidnightPlayer && xcodegen && open MidnightPlayer.xcodeproj
```
Installing it on an Apple TV still needs Apple signing.

## Backup with no app

Open `web/sync.html` on your phone. It shows when to press play and, live,
what the movie should read right now. After a pause, scrub to that number.
