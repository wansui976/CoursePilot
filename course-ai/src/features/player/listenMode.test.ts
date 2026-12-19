import { expect, it } from "vitest";
import { suspendPicture } from "./listenMode";

it("suspends the selected video track and restores only that track", () => {
  const video = Object.assign(document.createElement("video"), {
    videoTracks: [{ selected: false }, { selected: true }],
  });
  const restore = suspendPicture(video);
  expect(video.videoTracks.map((track) => track.selected)).toEqual([false, false]);
  restore();
  video.dispatchEvent(new Event("loadedmetadata"));
  expect(video.videoTracks.map((track) => track.selected)).toEqual([false, true]);
});

it("supports WebViews without the track API", () => {
  const video = document.createElement("video");
  expect(() => suspendPicture(video)()).not.toThrow();
});
