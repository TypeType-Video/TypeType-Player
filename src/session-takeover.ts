import type { PlaybackManifest } from "./manifest";
import { bufferedEndAtCurrentTrackRanges } from "./media-buffer";
import type { PlaybackResponse } from "./playback-client";
import type { PlayerDeps } from "./player-deps";
import { currentTimeMs } from "./player-snapshot";
import { type LoadedSession, refreshPlaybackWindow } from "./session-loader";

type Args = {
  deps: {
    loop: Pick<PlayerDeps["loop"], "quiesce">;
    media: Pick<PlayerDeps["media"], "attach" | "bufferedRanges" | "resetParser" | "updateTiming">;
    playback: Pick<PlayerDeps["playback"], "position" | "prefetch" | "segments">;
    playbackRate: PlayerDeps["playbackRate"];
    policy: PlayerDeps["policy"];
    scheduler: Pick<PlayerDeps["scheduler"], "appendInit" | "reset">;
  };
  video: { currentTime: number };
  current: LoadedSession;
  response: PlaybackResponse;
  signal: AbortSignal;
};

/** Where a session that takes over from a lost one has to bring media from: the end of what is buffered. */
export function takeoverStartMs(
  media: Pick<PlayerDeps["media"], "bufferedRanges">,
  video: { currentTime: number },
  manifest: PlaybackManifest,
): number {
  const positionMs = currentTimeMs(video);
  const endMs = bufferedEndAtCurrentTrackRanges(
    media.bufferedRanges(),
    positionMs,
    manifest.video !== null,
  );
  return Math.max(positionMs, Math.round(endMs));
}

/**
 * Goes on with a new session behind the media already buffered. The element keeps its source, its position and its
 * play state: playback does not notice that the server lost the previous session.
 */
export async function takeOverSession(args: Args): Promise<LoadedSession> {
  const { deps, current, response, signal, video } = args;
  if (
    (response.videoItag ?? current.videoItag) !== current.videoItag ||
    (response.audioItag ?? current.audioItag) !== current.audioItag
  ) {
    throw new Error("The new session plays other formats");
  }
  const session: LoadedSession = { ...current, response };
  await refreshPlaybackWindow(
    deps.playback,
    deps.media,
    session,
    deps.policy,
    () => currentTimeMs(video),
    signal,
    deps.playbackRate,
  );
  if (session.manifest === current.manifest) throw new Error("The new session has no media yet");
  await deps.loop.quiesce();
  ensureNotAborted(signal);
  deps.scheduler.reset();
  await deps.media.attach(session.manifest, true);
  await Promise.all([
    deps.media.resetParser("audio"),
    ...(session.manifest.video ? [deps.media.resetParser("video")] : []),
  ]);
  ensureNotAborted(signal);
  await deps.scheduler.appendInit(session.manifest, signal);
  return session;
}

function ensureNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Operation aborted", "AbortError");
}
