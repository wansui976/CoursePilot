type Track = { selected: boolean };
type MediaWithTracks = HTMLVideoElement & { videoTracks?: ArrayLike<Track> };

// Some Android System WebViews do not expose videoTracks. Leave the audio timeline
// and all seek/loop handlers on the original element even on those devices.
export function suspendPicture(video: MediaWithTracks) {
  let restore: Track | undefined;
  const disable = () => {
    const track = Array.from(video.videoTracks ?? []).find((item) => item.selected);
    if (!track) return;
    try {
      track.selected = false;
      restore = track;
    } catch { /* visual fallback is handled by the stage */ }
  };
  disable();
  video.addEventListener("loadedmetadata", disable);
  return () => {
    video.removeEventListener("loadedmetadata", disable);
    if (restore) {
      try { restore.selected = true; } catch { /* old source already detached */ }
    }
  };
}
