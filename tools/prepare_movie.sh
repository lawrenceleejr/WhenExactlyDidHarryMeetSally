#!/usr/bin/env bash
# Turn whatever movie file you have into something AVPlayer on Apple TV plays,
# and drop it where the Xcode project picks it up.
#
#   tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv            # full quality
#   tools/prepare_movie.sh ~/Movies/WhenHarryMetSally.mkv --preview  # small 480p copy for fast dev installs
#
# Both variants keep identical timing, so the anchor measured on one holds for the other.
# Measure the anchor on the file this script writes, not on the original.
set -euo pipefail

in="${1:?usage: prepare_movie.sh INPUT [--preview]}"
mode="${2:-full}"
here="$(cd "$(dirname "$0")" && pwd)"
out_dir="$here/../MidnightPlayer/Movie"
out="$out_dir/movie.mp4"
mkdir -p "$out_dir"
rm -f "$out_dir"/*.mp4 "$out_dir"/*.m4v "$out_dir"/*.mov

vcodec=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$in")
acodec=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 "$in")
echo "source: video=$vcodec audio=$acodec"

common=(-map 0:v:0 -map 0:a:0 -sn -dn -map_metadata -1 -movflags +faststart -avoid_negative_ts make_zero)

if [[ "$mode" == "--preview" ]]; then
  ffmpeg -hide_banner -y -i "$in" "${common[@]}" \
    -vf "scale=-2:480" -c:v libx264 -preset veryfast -crf 28 \
    -c:a aac -b:a 96k -ac 2 "$out"
else
  case "$vcodec" in
    h264) vopts=(-c:v copy) ;;
    hevc) vopts=(-c:v copy -tag:v hvc1) ;;          # Apple needs the hvc1 tag
    *)    vopts=(-c:v libx264 -preset slow -crf 18) ;;
  esac
  case "$acodec" in
    aac|ac3|eac3) aopts=(-c:a copy) ;;
    *)            aopts=(-c:a aac -b:a 192k) ;;     # e.g. DTS, TrueHD, FLAC
  esac
  ffmpeg -hide_banner -y -i "$in" "${common[@]}" "${vopts[@]}" "${aopts[@]}" "$out"
fi

size=$(du -h "$out" | cut -f1)
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$out")
echo "wrote $out ($size, ${dur}s)"
