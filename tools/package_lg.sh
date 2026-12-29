#!/usr/bin/env bash
# Build the LG webOS app package (.ipk), movie included.
#
#   tools/package_lg.sh                     # → dist/<app id>_1.0.0_all.ipk
#   APP_ID=edu.yourname.midnight tools/package_lg.sh
#   ANCHOR=1:26:13.42 tools/package_lg.sh   # bake in the measured anchor
#   ALLOW_NO_MOVIE=1 tools/package_lg.sh    # CI / smoke test without the movie
#
# Needs Node (uses the official LG CLI via npx: @webos-tools/cli).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
app="$root/lgtv"
dist="$root/dist"
stage="$dist/.stage-$$"          # inside the repo, so the movie can be hard-linked
mkdir -p "$stage"
trap 'rm -rf "$stage"' EXIT

cp "$app"/{appinfo.json,index.html,style.css,icon.png,largeIcon.png,keepawake.mp4} "$stage/"
cp -R "$app/js" "$stage/js"
cp -R "$app/fonts" "$stage/fonts"
mkdir -p "$stage/movie"

if [[ -f "$app/movie/movie.mp4" ]]; then
  # Hard-link rather than copy a multi-GB file when we can.
  ln "$app/movie/movie.mp4" "$stage/movie/movie.mp4" 2>/dev/null || cp "$app/movie/movie.mp4" "$stage/movie/movie.mp4"
elif [[ "${ALLOW_NO_MOVIE:-}" != 1 ]]; then
  echo "No lgtv/movie/movie.mp4 — run tools/prepare_movie.sh first (or ALLOW_NO_MOVIE=1 for a smoke test)." >&2
  exit 1
fi

if [[ -n "${APP_ID:-}" ]]; then
  node -e '
    const fs = require("fs"), p = process.argv[1], j = JSON.parse(fs.readFileSync(p, "utf8"));
    j.id = process.argv[2]; fs.writeFileSync(p, JSON.stringify(j, null, 2) + "\n");' "$stage/appinfo.json" "$APP_ID"
fi

if [[ -n "${ANCHOR:-}" ]]; then
  node -e '
    const C = require(process.argv[1]); if (C.parseTimecode(process.argv[2]) === null) { console.error("bad ANCHOR"); process.exit(1); }
    const fs = require("fs"), p = process.argv[1];
    const src = fs.readFileSync(p, "utf8").replace(/var DEFAULT_ANCHOR = \x27[^\x27]*\x27;/, "var DEFAULT_ANCHOR = \x27" + process.argv[2] + "\x27;");
    fs.writeFileSync(p, src);' "$stage/js/core.js" "$ANCHOR"
  grep -o "DEFAULT_ANCHOR = '[^']*'" "$stage/js/core.js"
fi

mkdir -p "$dist"
npx --yes -p @webos-tools/cli ares-package --no-minify "$stage" -o "$dist"
ls -lh "$dist"/*.ipk
