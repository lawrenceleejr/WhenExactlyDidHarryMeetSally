#!/usr/bin/env bash
# Turn whatever movie file you have into one the TV plays, and put it where
# the app packaging picks it up.
#
#   tools/prepare_movie.sh INPUT                 # LG TV (default): lgtv/movie/movie.mp4
#   tools/prepare_movie.sh INPUT --size 1.8      # LG, two-pass H.264 720p sized to fit 1.8 GB (keyframe every 2 s)
#   tools/prepare_movie.sh INPUT --tv            # LG, H.264 1080p, keyframe every second (large: ~3–5 GB)
#   tools/prepare_movie.sh INPUT --small         # LG, re-encoded to ~1.5 GB HEVC (if the TV is short on space)
#   tools/prepare_movie.sh INPUT --preview       # tiny 480p copy for fast test installs
#   tools/prepare_movie.sh INPUT --dest tvos     # Apple TV app: MidnightPlayer/Movie/movie.mp4
#
# Every variant keeps identical timing, so an anchor measured on one holds for
# the others. Measure the anchor on the file this script writes.
set -euo pipefail

in="${1:?usage: prepare_movie.sh INPUT [--size GB|--tv|--preview|--small] [--dest lg|tvos]}"; shift
mode=full dest=lg
while [[ $# -gt 0 ]]; do
  case "$1" in
    --preview) mode=preview ;;
    --small)   mode=small ;;
    --tv)      mode=tv ;;
    --size)    mode=size; size_gb="${2:?--size needs a size in GB, e.g. 1.8}"; shift ;;
    --dest)    dest="${2:?--dest needs lg or tvos}"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

here="$(cd "$(dirname "$0")" && pwd)"
case "$dest" in
  lg)   out_dir="$here/../lgtv/movie" ;;
  tvos) out_dir="$here/../MidnightPlayer/Movie" ;;
  *) echo "--dest must be lg or tvos" >&2; exit 2 ;;
esac
out="$out_dir/movie.mp4"
mkdir -p "$out_dir"
rm -f "$out_dir"/*.mp4 "$out_dir"/*.m4v "$out_dir"/*.mov

vcodec=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$in")
acodec=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 "$in")
bytes=$(stat -c %s "$in" 2>/dev/null || stat -f %z "$in")
echo "source: video=$vcodec audio=$acodec size=$((bytes / 1000000)) MB → $dest ($mode)"

common=(-map 0:v:0 -map 0:a:0 -sn -dn -map_metadata -1 -movflags +faststart -avoid_negative_ts make_zero)
# Cap at 1080p; a TV app doesn't need 4K for this.
scale1080="scale='min(1920,iw)':-2"

if [[ "$mode" == size ]]; then
  # Two-pass at the bitrate that fills the budget: 3 % margin for the container, 128 kbit/s stereo AAC.
  dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$in")
  vkbps=$(awk -v gb="$size_gb" -v d="$dur" 'BEGIN { printf "%d", (gb * 1e9 * 8 * 0.97 / d - 128000) / 1000 }')
  if (( vkbps < 600 )); then echo "$size_gb GB is too small for a ${dur%.*} s movie (${vkbps} kbit/s video)" >&2; exit 2; fi
  echo "two-pass: ${dur%.*} s at ${vkbps} kbit/s video + 128 kbit/s audio → about ${size_gb} GB"
  passlog="$(mktemp -d)/pass"
  venc=(-vf "scale='min(1280,iw)':-2" -c:v libx264 -preset slow -b:v "${vkbps}k" -profile:v high -level 4.1
        -pix_fmt yuv420p -force_key_frames "expr:gte(t,n_forced*2)" -passlogfile "$passlog")
  ffmpeg -hide_banner -y -i "$in" -map 0:v:0 -an -sn -dn "${venc[@]}" -pass 1 -f null /dev/null
  ffmpeg -hide_banner -y -i "$in" "${common[@]}" "${venc[@]}" -pass 2 -c:a aac -b:a 128k -ac 2 "$out"
  rm -rf "$(dirname "$passlog")"
  size=$(du -h "$out" | cut -f1)
  echo "wrote $out ($size, $(stat -c %s "$out" 2>/dev/null || stat -f %z "$out") bytes)"
  exit 0
fi

case "$mode" in
  preview)
    vopts=(-vf "scale=-2:480" -c:v libx264 -preset veryfast -crf 28)
    aopts=(-c:a aac -b:a 96k -ac 2) ;;
  tv)
    # TV players seek to keyframes; one every second keeps re-syncs short and exact.
    vopts=(-vf "$scale1080" -c:v libx264 -preset medium -crf 20 -profile:v high -level 4.1 -pix_fmt yuv420p
           -force_key_frames "expr:gte(t,n_forced*1)")
    aopts=(-c:a aac -b:a 192k -ac 2) ;;
  small)
    vopts=(-vf "$scale1080" -c:v libx265 -preset medium -crf 24 -tag:v hvc1)
    aopts=(-c:a aac -b:a 160k -ac 2) ;;
  full)
    if [[ "$dest" == lg && $bytes -gt 4000000000 ]]; then
      echo "source is over 4 GB; re-encoding to HEVC so it fits on the TV (this takes a while)"
      vopts=(-vf "$scale1080" -c:v libx265 -preset medium -crf 22 -tag:v hvc1)
    else
      case "$vcodec" in
        h264) vopts=(-c:v copy) ;;
        hevc) vopts=(-c:v copy -tag:v hvc1) ;;     # Apple needs the hvc1 tag; LG accepts it
        *)    vopts=(-vf "$scale1080" -c:v libx264 -preset slow -crf 18) ;;
      esac
    fi
    if [[ "$dest" == lg ]]; then
      # Stereo AAC is the safest bet for the TV's web player.
      if [[ "$acodec" == aac ]]; then aopts=(-c:a copy); else aopts=(-c:a aac -b:a 192k -ac 2); fi
    else
      case "$acodec" in
        aac|ac3|eac3) aopts=(-c:a copy) ;;
        *)            aopts=(-c:a aac -b:a 192k) ;;  # e.g. DTS, TrueHD, FLAC
      esac
    fi ;;
esac

ffmpeg -hide_banner -y -i "$in" "${common[@]}" "${vopts[@]}" "${aopts[@]}" "$out"

size=$(du -h "$out" | cut -f1)
dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$out")
echo "wrote $out ($size, ${dur}s)"
