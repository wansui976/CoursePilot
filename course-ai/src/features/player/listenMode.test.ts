import { expect, it } from "vitest";
import { suspendPicture } from "./listenMode";

it("suspends the selected video track and restores only that track", () => {
  const video = document.createElement("video");
  const tracks = [{ selected: false }, { selected: true }];
  Object.defineProperty(video, "videoTracks", { get: () => tracks });
  const restore = suspendPicture(video);
  expect(tracks.map((track) => track.selected)).toEqual([false, false]);
  restore();
  video.dispatchEvent(new Event("loadedmetadata"));
  expect(tracks.map((track) => track.selected)).toEqual([false, true]);
});

it("supports WebViews without the track API", () => {
  const video = document.createElement("video");
  Object.defineProperty(video, "videoTracks", { value: undefined });
  expect(() => suspendPicture(video)()).not.toThrow();
});
