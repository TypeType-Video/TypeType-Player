import { expect, test } from "bun:test";
import type { PlaybackManifest } from "../src/manifest";
import type { MediaBufferedRange } from "../src/media-source-controller";
import type { PlaybackWindow, PlaybackWindowRequest } from "../src/playback-window";
import { playbackSessionExpiredError } from "../src/playback-window-error";
import type { LoadedSession } from "../src/session-loader";
import { takeOverSession, takeoverStartMs } from "../src/session-takeover";
import { harness, response } from "./type-type-mse-recovery-harness";

const ranges: MediaBufferedRange[] = [
  { kind: "audio", startMs: 0, endMs: 391_000 },
  { kind: "video", startMs: 0, endMs: 389_000 },
];

function manifest(session: string): PlaybackManifest {
  return {
    durationMs: 600_000,
    endOfStream: false,
    audio: { kind: "audio", mime: "audio/mp4", initUrl: `/${session}/audio/init`, segments: [] },
    video: { kind: "video", mime: "video/mp4", initUrl: `/${session}/video/init`, segments: [] },
  };
}

function lost(): LoadedSession {
  return {
    response: response("lost"),
    manifest: manifest("lost"),
    videoItag: 137,
    audioItag: 140,
    audioTrackId: null,
    audioOnly: false,
  };
}

function takeover(ready = true, created = response("fresh")) {
  const steps: string[] = [];
  const requests: PlaybackWindowRequest[] = [];
  const answer = async (id: string, request: PlaybackWindowRequest): Promise<PlaybackWindow> => {
    requests.push(request);
    return {
      sessionId: id,
      generation: 0,
      ready,
      retryAfterMs: 1,
      terminalError: ready ? null : "refused",
      recoveryAction: null,
      retryVideoItags: [],
      status: null,
      blockedBy: null,
      bufferedEdgeMs: null,
      manifest: ready ? manifest(id) : null,
    };
  };
  const result = takeOverSession({
    deps: {
      loop: { quiesce: async () => void steps.push("quiesce") },
      media: {
        attach: async (next, keep) => void steps.push(`attach ${next.audio.initUrl} ${keep}`),
        bufferedRanges: () => ranges,
        resetParser: async (kind) => void steps.push(`parser ${kind}`),
        updateTiming: () => undefined,
      },
      playback: { position: answer, prefetch: answer, segments: answer },
      playbackRate: () => 1,
      policy: {
        bufferGoalMs: 10_000,
        backBufferMs: 30_000,
        pollIntervalMs: 500,
        manifestRefreshMs: 8_000,
        manifestPollLimit: 2,
        segmentPollLimit: 2,
      },
      scheduler: {
        appendInit: async (next) => void steps.push(`init ${next.audio.initUrl}`),
        reset: () => void steps.push("reset"),
      },
    },
    video: { currentTime: 379.441 },
    current: lost(),
    response: created,
    signal: new AbortController().signal,
  });
  return { result, steps, requests };
}

test("a new session starts where the buffered media ends on every track", () => {
  const media = { bufferedRanges: () => ranges };
  expect(takeoverStartMs(media, { currentTime: 379.441 }, manifest("lost"))).toBe(389_000);
  expect(takeoverStartMs(media, { currentTime: 450 }, manifest("lost"))).toBe(450_000);
});

test("a takeover keeps the source and only adds what follows the buffer", async () => {
  const { result, steps, requests } = takeover();
  const session = await result;

  expect(session.response.sessionId).toBe("fresh");
  expect(session.manifest.audio.initUrl).toBe("/fresh/audio/init");
  expect(steps).toEqual([
    "quiesce",
    "reset",
    "attach /fresh/audio/init true",
    "parser audio",
    "parser video",
    "init /fresh/audio/init",
  ]);
  expect(requests[0]?.playerTimeMs).toBe(379_441);
  expect(requests[0]?.bufferedRanges.map((range) => range.endMs)).toEqual([391_000, 389_000]);
});

test("a takeover leaves the buffered media alone when the new session cannot play", async () => {
  const refused = takeover(false);
  await expect(refused.result).rejects.toThrow("refused");
  const other = takeover(true, { ...response("fresh"), videoItag: 136 });
  await expect(other.result).rejects.toThrow("other formats");
  expect([...refused.steps, ...other.steps]).toEqual([]);
});

function expire(setup: ReturnType<typeof harness>) {
  const { player } = setup;
  player.deps.media = { continues: () => true, bufferedRanges: () => ranges };
  return () => {
    player.handlePlaybackLoopError(playbackSessionExpiredError(), {
      sessionId: "source",
      signal: player.operation.signal,
    });
    return Bun.sleep(0);
  };
}

test("a lost session is replaced behind the buffer without a buffering state", async () => {
  const setup = harness(async () => response("fresh"));
  const states: string[] = [];
  setup.player.playerState.set = (state) => void states.push(state);
  const taken: string[] = [];
  setup.player.continueOn = async (next) => {
    taken.push(next.sessionId);
    return lost();
  };
  await expire(setup)();

  expect(setup.requests.map((request) => request.startTimeMs)).toEqual([389_000]);
  expect(taken).toEqual(["fresh"]);
  expect(states).toEqual([]);
  expect(setup.failures).toEqual([]);
});

test("a failed takeover falls back to a recovery where playback is by then", async () => {
  const setup = harness(async () => response("fresh"));
  setup.player.continueOn = async () => {
    setup.player.video.currentTime = 383;
    throw new Error("refused");
  };
  await expire(setup)();

  expect(setup.requests.map((request) => request.startTimeMs)).toEqual([389_000, 383_000]);
  expect(setup.player.session?.response.sessionId).toBe("fresh");
  expect(setup.failures).toEqual([]);
});

test("a recovery resumes a video the viewer started again from its own controls", async () => {
  const { player } = harness(async () => response("fresh"));
  player.playbackIntent.pause();
  player.handlePlaybackLoopError(playbackSessionExpiredError(), {
    sessionId: "source",
    signal: player.operation.signal,
  });
  expect(player.playbackIntent.shouldResume).toBe(true);
});

test("a seek that interrupts a recovery can recover the same session again", async () => {
  const setup = harness(
    (_request, signal) =>
      new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
      ),
  );
  const again = expire(setup);
  await again();
  setup.player.operation.next();
  await Bun.sleep(0);
  await again();

  expect(setup.requests).toHaveLength(2);
});
