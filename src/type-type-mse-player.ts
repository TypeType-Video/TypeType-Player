import { BufferedSeekRecovery } from "./buffered-seek-recovery";
import { decodeStartMs, runDecodePreroll } from "./decode-preroll";
import { EventEmitter } from "./event-emitter";
import { TypeTypeHttpError } from "./http-client";
import { LiveEdgeFollower } from "./live-edge-follower";
import { skipBufferedLiveGap } from "./live-media-gap";
import type { PlaybackManifest } from "./manifest";
import { alignPlayheadToBufferedRange, canUseBufferedMediaSeek } from "./media-buffer";
import { MediaElementPlaybackError } from "./media-element-observer";
import { playMedia, tryResumePlayback, waitForNativeSeek } from "./media-playback";
import {
  chooseHandoffMs,
  firstSegmentStartMs,
  MODE_SWITCH_BUFFER_MS,
  planModeHandoff,
  sessionTrackKinds,
  waitForPlayhead,
} from "./mode-switch-handoff";
import { PlaybackIntent } from "./playback-intent";
import {
  browserPlaybackLifecycleTargets,
  observePlaybackLifecycle,
} from "./playback-lifecycle-observer";
import type { PlaybackLoopFailureContext } from "./playback-loop";
import { PlaybackWindowTimeoutError } from "./playback-window-error";
import { createPlayerDeps, type PlayerDeps } from "./player-deps";
import { emitManifest, emitQuality } from "./player-events";
import { ensurePlayerAlive, PlayerOperation } from "./player-operation";
import { PlaybackRecovery, recoverPlaybackSession } from "./player-recovery";
import { loadPlayerSession, loadPlayerSessionOnce } from "./player-session-loader";
import { createSnapshot, currentTimeMs, type TypeTypeMseSnapshot } from "./player-snapshot";
import { PlayerState } from "./player-state";
import { SeekController } from "./seek-controller";
import { createSeekStrategy, type SeekStrategy } from "./seek-strategy";
import { type LoadedSession, PlaybackWindowRecoveryError } from "./session-loader";
import { shouldApplySessionPosition } from "./session-position";
import { takeOverSession, takeoverStartMs } from "./session-takeover";
import { SessionTransitionQueue } from "./session-transition-queue";
import {
  observePageSuspension,
  suspendAutoplay,
  TransientMediaState,
} from "./transient-media-state";
import type {
  TypeTypeMseConfig,
  TypeTypeMseEventType,
  TypeTypeMseListener,
  TypeTypeMseQuality,
  TypeTypeMseState,
} from "./types";

/** Drives TypeType SABR playback through Media Source Extensions on an HTML video element. */ export class TypeTypeMsePlayer {
  private readonly emitter = new EventEmitter();
  private readonly deps: PlayerDeps;
  private readonly playerState = new PlayerState(this.emitter);
  private readonly playbackIntent = new PlaybackIntent();
  private readonly seekController = new SeekController();
  private readonly operation = new PlayerOperation();
  private readonly playbackAttempt = new PlayerOperation();
  private readonly playbackRecovery = new PlaybackRecovery();
  private readonly bufferedSeekRecovery = new BufferedSeekRecovery();
  private readonly transientMediaState: TransientMediaState;
  private readonly stopPageSuspensionObserver: () => void;
  private readonly stopPlaybackLifecycleObserver: () => void;
  private readonly liveEdgeFollower: LiveEdgeFollower;
  private session: LoadedSession | null = null;
  private pendingPrerollTargetMs: number | null = null;
  private pendingLoadSeekMs: number | null = null;
  private bufferKeepingRevision: number | null = null;
  private loadTask: Promise<void> | null = null;
  private liveEdgeCatchUpTask: Promise<void> | null = null;
  private lifecycleResumeTask: Promise<void> | null = null;
  private readonly sessionTransitions = new SessionTransitionQueue();
  private audioOnly: boolean;
  private recoveryPositionMs: number;
  private preserveRecoveryPosition = false;
  private playbackLifecycleActive = true;
  private destroyed = false;
  private readonly seekStrategy: SeekStrategy;

  /** Creates a player without starting network or media operations. */ constructor(
    private readonly video: HTMLVideoElement,
    private readonly config: TypeTypeMseConfig,
  ) {
    this.video.crossOrigin = "anonymous";
    this.video.playsInline = true;
    this.audioOnly = config.audioOnly === true;
    this.recoveryPositionMs = Math.max(0, Math.round(config.startTimeMs ?? 0));
    this.seekStrategy = createSeekStrategy(config.seekMode);
    this.liveEdgeFollower = new LiveEdgeFollower(config.isLive === true);
    this.transientMediaState = new TransientMediaState(video);
    this.stopPageSuspensionObserver = observePageSuspension(() =>
      this.transientMediaState.restore(),
    );
    this.deps = createPlayerDeps({
      video,
      config,
      emitter: this.emitter,
      session: () => this.session,
      signal: () => this.operation.signal,
      state: (state) => this.applyMediaState(state),
      error: (error) => {
        if (this.bufferedSeekRecovery.handleDecoderError(error)) return true;
        this.bufferedSeekRecovery.cancel();
        if (isRecoverableDecodeError(error) && this.session) {
          this.handlePlaybackLoopError(error, {
            sessionId: this.session.response.sessionId,
            signal: this.operation.signal,
          });
          return true;
        }
        this.reportPlaybackFailure(error);
        return false;
      },
      progress: (positionMs) => {
        this.preserveRecoveryPosition = false;
        this.rememberRecoveryPosition(positionMs);
        this.playbackRecovery.observeProgress(positionMs);
        this.followLiveEdge(positionMs);
      },
      busy: () => this.isTransitioning(),
      loopError: (error, context) => this.handlePlaybackLoopError(error, context),
    });
    if (config.isLive) {
      this.emitter.on("segment", () => {
        if (!skipBufferedLiveGap(this.video)) return;
        this.rememberRecoveryPosition(currentTimeMs(this.video));
        this.deps.loop.wake();
      });
    }
    this.video.addEventListener?.("pause", this.onNativePause);
    this.stopPlaybackLifecycleObserver = observePlaybackLifecycle(
      {
        active: (active) => this.syncPlaybackLifecycle(active),
        wake: () => this.deps.loop.wake(),
      },
      browserPlaybackLifecycleTargets(video),
    );
    this.deps.mediaEvents.start();
    this.deps.stallWatchdog?.start();
  }
  /** Subscribes to player events. */ on(
    type: TypeTypeMseEventType,
    listener: TypeTypeMseListener,
  ): () => void {
    return this.emitter.on(type, listener);
  }

  /** Creates the initial playback session and fills the first media window. */ load(): Promise<void> {
    ensurePlayerAlive(this.destroyed);
    const task = this.loadInitialSession().catch((error: unknown) => {
      if (!isAbortError(error)) this.reportPlaybackFailure(asError(error));
      throw error;
    });
    this.loadTask = task;
    const clearTask = () => {
      if (this.loadTask === task) this.loadTask = null;
    };
    void task.then(clearTask, clearTask);
    return task;
  }

  /** Creates and attaches the initial SABR session. */
  private async loadInitialSession(): Promise<void> {
    this.resetPlaybackRecovery();
    const revision = this.operation.next();
    const signal = this.operation.signal;
    this.playerState.set("loading");
    const startTimeMs =
      this.pendingLoadSeekMs ?? Math.max(0, Math.round(this.config.startTimeMs ?? 0));
    this.pendingLoadSeekMs = null;
    this.setPendingRecoveryPosition(startTimeMs);
    const response = await this.deps.playback.create(
      {
        videoId: this.config.videoId,
        videoItag: this.config.videoItag,
        audioItag: this.config.audioItag,
        audioTrackId: this.config.audioTrackId,
        startTimeMs,
        audioOnly: this.audioOnly,
        ...(this.config.isLive ? { isLive: true } : {}),
      },
      signal,
    );
    await this.switchSession(response, startTimeMs, revision, signal);
  }
  /** Starts or resumes playback after loading. */ async play(): Promise<void> {
    ensurePlayerAlive(this.destroyed);
    this.playbackIntent.play();
    if (!this.session || this.isTransitioning()) return;
    if (this.video.ended && !this.config.isLive) {
      await this.seek(0);
      if (this.video.ended) return;
      return this.play();
    }
    const revision = this.playbackAttempt.next();
    const signal = this.playbackAttempt.signal;
    if (this.pendingPrerollTargetMs !== null) {
      const targetMs = this.pendingPrerollTargetMs;
      await this.runDecodePreroll(targetMs, true, signal);
      this.playbackAttempt.ensureCurrent(this.destroyed, revision);
      this.pendingPrerollTargetMs = null;
      this.playerState.set("playing");
      return;
    }
    await playMedia(this.video, signal);
    this.playbackAttempt.ensureCurrent(this.destroyed, revision);
    this.playerState.set("playing");
  }

  /** Pauses playback while preserving the current session and buffer. */ pause(): void {
    this.playbackIntent.pause();
    this.playbackAttempt.abort();
    this.video.pause();
    if (!this.isTransitioning()) this.playerState.set("ready");
  }
  /** Seeks to a millisecond position without replacing the media element. */
  async seek(positionMs: number): Promise<void> {
    const targetMs = Math.max(0, Math.round(positionMs));
    if (this.loadTask || !this.session) return this.seekAfterLoad(targetMs);
    this.bufferedSeekRecovery.cancel();
    this.playbackIntent.capture(this.video.paused, this.isTransitioning());
    this.liveEdgeFollower.observeUserSeek(targetMs, this.session?.manifest.live);
    this.setPendingRecoveryPosition(targetMs);
    if (!this.isTransitioning() && canUseBufferedMediaSeek(this.video, targetMs)) {
      const completion = this.bufferedSeekRecovery.arm(
        this.video,
        targetMs,
        () => {
          this.preserveRecoveryPosition = false;
          this.rememberRecoveryPosition(currentTimeMs(this.video));
          this.deps.loop.wake();
        },
        (fallbackTargetMs, freshMediaSource) => {
          const restoreMediaState = freshMediaSource ? this.transientMediaState.preserve() : null;
          if (freshMediaSource) this.deps.media.requireFreshAttachment();
          const fallback = this.seekController.seek(
            fallbackTargetMs,
            `buffered-recovery:${fallbackTargetMs}`,
            (target) => this.performSeek(target),
            () => this.operation.abort(),
          );
          return restoreMediaState ? fallback.finally(restoreMediaState) : fallback;
        },
      );
      try {
        this.video.currentTime = targetMs / 1000;
      } catch (error) {
        this.bufferedSeekRecovery.cancel();
        throw error;
      }
      this.emitter.emit({ type: "seek", positionMs: targetMs });
      this.deps.loop.wake();
      return completion;
    }
    return this.seekController.seek(
      targetMs,
      `seek:${targetMs}`,
      (target) => this.performSeek(target),
      () => this.operation.abort(),
    );
  }

  /** Applies the latest seek requested before the initial session became active. */
  private seekAfterLoad(targetMs: number): Promise<void> {
    this.pendingLoadSeekMs = targetMs;
    this.setPendingRecoveryPosition(targetMs);
    const loadTask = this.loadTask;
    if (!loadTask) return Promise.resolve();
    return loadTask.then(
      () => {
        if (this.destroyed || this.pendingLoadSeekMs !== targetMs) return;
        this.pendingLoadSeekMs = null;
        return this.seek(targetMs);
      },
      () => undefined,
    );
  }

  /** Switches formats at the current position without changing playback intent. */
  async setQuality(quality: TypeTypeMseQuality): Promise<void> {
    this.playbackIntent.capture(this.video.paused, this.isTransitioning());
    const targetMs = currentTimeMs(this.video);
    const key = `quality:${targetMs}:${quality.videoItag}:${quality.audioItag}:${quality.audioTrackId ?? ""}`;
    return this.seekController.seek(
      targetMs,
      key,
      (target) => this.performSeek(target, quality),
      () => this.operation.abort(),
    );
  }

  /** Switches between audio-only and audiovisual playback on the active session. */
  async setAudioOnly(audioOnly: boolean): Promise<void> {
    ensurePlayerAlive(this.destroyed);
    if (this.audioOnly === audioOnly && this.session?.audioOnly === audioOnly) return;
    const previous = this.audioOnly;
    this.audioOnly = audioOnly;
    if (!this.session && this.loadTask) await this.loadTask;
    ensurePlayerAlive(this.destroyed);
    if (this.audioOnly !== audioOnly) return;
    if (this.session?.audioOnly === audioOnly) {
      return;
    }
    this.playbackIntent.capture(this.video.paused, this.isTransitioning());
    const targetMs = currentTimeMs(this.video);
    try {
      await this.seekController.seek(
        targetMs,
        `mode:${targetMs}:${audioOnly}`,
        (target) => this.performModeSwitch(target, audioOnly),
        () => this.operation.abort(),
      );
    } catch (error) {
      if (this.audioOnly === audioOnly) this.audioOnly = previous;
      throw error;
    }
  }

  /** Returns current state, timing, buffer, and session diagnostics. */
  snapshot(): TypeTypeMseSnapshot {
    return createSnapshot(this.video, this.playerState.value, this.session);
  }

  /** Reports whether Player is temporarily changing media element preferences. */
  isApplyingTransientMediaState(): boolean {
    return this.transientMediaState.active;
  }

  private onNativePause = (): void => {
    if (
      !this.destroyed &&
      !this.isTransitioning() &&
      !this.transientMediaState.active &&
      !(this.video as { seeking?: boolean }).seeking
    ) {
      this.playbackIntent.pause();
      if (this.playerState.value === "playing" || this.playerState.value === "buffering") {
        this.playerState.set("ready");
      }
    }
  };

  /** Aborts pending work and releases all media and event resources. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.video.removeEventListener?.("pause", this.onNativePause);
    this.operation.abort();
    this.playbackAttempt.abort();
    this.transientMediaState.restore();
    this.stopPageSuspensionObserver();
    this.stopPlaybackLifecycleObserver();
    this.bufferedSeekRecovery.cancel();
    this.seekController.reset();
    this.pendingPrerollTargetMs = null;
    this.deps.destroy();
    this.emitter.clear();
    this.playerState.destroy();
  }

  /** Switches between audio only and video while the current media keeps playing until the swap. */
  private async performModeSwitch(positionMs: number, audioOnly: boolean): Promise<void> {
    ensurePlayerAlive(this.destroyed);
    const current = this.session;
    const nowMs = currentTimeMs(this.video);
    const plan =
      current && !this.video.paused && !this.config.isLive
        ? planModeHandoff(this.deps.media.bufferedRanges(), nowMs, sessionTrackKinds(current))
        : null;
    if (!current || !plan) return this.performSeek(positionMs, undefined, audioOnly);
    this.bufferedSeekRecovery.cancel();
    this.resetPlaybackRecovery();
    const revision = this.operation.next();
    const signal = this.operation.signal;
    this.recoveryPositionMs = plan.targetMs;
    this.deps.loop.stop();
    await this.deps.loop.quiesce();
    this.operation.ensureCurrent(this.destroyed, revision);
    const handoff = async (manifest: PlaybackManifest): Promise<number> => {
      const handoffMs = chooseHandoffMs(manifest, plan, currentTimeMs(this.video));
      const windowStartMs = firstSegmentStartMs(manifest) ?? plan.targetMs;
      this.deps.scheduler.prime(
        manifest,
        decodeStartMs(manifest, handoffMs),
        handoffMs + MODE_SWITCH_BUFFER_MS,
        signal,
      );
      const startMs = Math.max(windowStartMs, await waitForPlayhead(this.video, handoffMs, signal));
      this.operation.ensureCurrent(this.destroyed, revision);
      if (isWebKitMediaElement(this.video)) this.deps.media.requireFreshAttachment();
      this.playerState.set("seeking");
      this.emitter.emit({ type: "seek", positionMs: startMs });
      this.video.pause();
      this.setPendingRecoveryPosition(startMs);
      return startMs;
    };
    try {
      const response = await this.deps.playback.seek(
        current.response.sessionId,
        plan.targetMs,
        { audioOnly },
        signal,
      );
      await this.switchSession(
        response,
        plan.targetMs,
        revision,
        signal,
        undefined,
        audioOnly,
        false,
        true,
        handoff,
      );
    } catch (error) {
      await this.handleSeekOperationFailure(
        error,
        current,
        revision,
        signal,
        currentTimeMs(this.video),
      );
    } finally {
      this.deps.scheduler.discardPrimed();
    }
  }

  /** Executes the latest coalesced seek or quality operation. */
  private async performSeek(
    positionMs: number,
    quality?: TypeTypeMseQuality,
    audioOnly = this.audioOnly,
    userInitiated = true,
  ): Promise<void> {
    ensurePlayerAlive(this.destroyed);
    this.bufferedSeekRecovery.cancel();
    const current = this.session;
    const targetMs = Math.max(0, Math.round(positionMs));
    if (!current) {
      void this.seekAfterLoad(targetMs).catch((error: unknown) => {
        if (!isAbortError(error)) this.reportPlaybackFailure(asError(error));
      });
      return;
    }
    if (userInitiated) this.resetPlaybackRecovery();
    const revision = this.operation.next();
    const signal = this.operation.signal;
    this.setPendingRecoveryPosition(targetMs);
    if (isWebKitMediaElement(this.video)) this.deps.media.requireFreshAttachment();
    if (!quality) {
      this.deps.loop.stop();
      await this.deps.loop.quiesce();
      this.operation.ensureCurrent(this.destroyed, revision);
    }
    this.playerState.set("seeking");
    if (!quality) this.video.pause();
    this.emitter.emit({ type: "seek", positionMs: targetMs });
    try {
      const response = await this.deps.playback.seek(
        current.response.sessionId,
        targetMs,
        { ...quality, audioOnly },
        signal,
      );
      const session = await this.switchSession(
        response,
        targetMs,
        revision,
        signal,
        quality,
        audioOnly,
        true,
      );
      if (quality) emitQuality(this.emitter, session);
    } catch (error) {
      await this.handleSeekOperationFailure(error, current, revision, signal, targetMs);
    }
  }

  /** Recovers recoverable seek failures or restores session playback before rethrowing. */
  private async handleSeekOperationFailure(
    error: unknown,
    current: LoadedSession,
    revision: number,
    signal: AbortSignal,
    recoveryPositionMs: number,
  ): Promise<void> {
    if (!this.destroyed && this.operation.isCurrent(revision) && this.session === current) {
      if (isRecoverableSeekError(error)) {
        const handled = await this.handlePlaybackLoopError(
          error,
          { sessionId: current.response.sessionId, signal },
          recoveryPositionMs,
        );
        if (
          !handled &&
          !this.destroyed &&
          this.operation.isCurrent(revision) &&
          this.session === current &&
          !this.playbackRecovery.active
        ) {
          this.restoreUnrecoveredSessionPlayback();
        }
        return;
      }
      this.restoreUnrecoveredSessionPlayback();
    }
    throw error;
  }

  /** Restores loop scheduling and playback state after a failed transition stays on the session. */
  private restoreUnrecoveredSessionPlayback(): void {
    this.preserveRecoveryPosition = false;
    this.deps.loop.start();
    this.playerState.set(this.video.paused ? "ready" : "playing");
  }

  /** Loads and activates a replacement backend playback session. */
  private async switchSession(
    response: LoadedSession["response"],
    startTimeMs: number,
    revision: number,
    signal: AbortSignal,
    quality?: TypeTypeMseQuality,
    audioOnly = this.audioOnly,
    finalizePausedSeek = false,
    allowWindowRecovery = true,
    handoff?: (manifest: PlaybackManifest) => Promise<number>,
  ): Promise<LoadedSession> {
    return this.enqueueSessionTransition(() =>
      this.activateSession(
        response,
        startTimeMs,
        revision,
        signal,
        quality,
        audioOnly,
        finalizePausedSeek,
        allowWindowRecovery,
        handoff,
      ),
    );
  }

  /** Quiesces old media work before attaching and starting a replacement session. */
  private async activateSession(
    response: LoadedSession["response"],
    startTimeMs: number,
    revision: number,
    signal: AbortSignal,
    quality?: TypeTypeMseQuality,
    audioOnly = this.audioOnly,
    finalizePausedSeek = false,
    allowWindowRecovery = true,
    handoff?: (manifest: PlaybackManifest) => Promise<number>,
  ): Promise<LoadedSession> {
    let attachmentStateActive = false;
    const quiesce = async () => {
      if (quality && !attachmentStateActive) {
        this.deps.loop.stop();
        this.video.pause();
        this.transientMediaState.beginAttachment();
        attachmentStateActive = true;
      }
      await this.deps.loop.quiesce();
      this.operation.ensureCurrent(this.destroyed, revision);
    };
    if (!quality) await quiesce();
    // A WebKit seek reattaches the MediaSource, which re-arms the autoplay the page keeps set while playing.
    const restoreAutoplay = this.session ? suspendAutoplay(this.video) : null;
    try {
      const load = allowWindowRecovery ? loadPlayerSession : loadPlayerSessionOnce;
      const session = await load({
        deps: this.deps,
        config: { ...this.config, audioOnly },
        video: this.video,
        response,
        current: this.session,
        quality,
        startTimeMs,
        signal,
        recovery: this.playbackRecovery,
        ...(quality ? { beforeAttach: quiesce } : {}),
        ...(handoff ? { handoff, startupBufferMs: MODE_SWITCH_BUFFER_MS } : {}),
        ...(this.bufferKeepingRevision === revision ? { keepBufferedMedia: true } : {}),
      });
      this.operation.ensureCurrent(this.destroyed, revision);
      const resolvedStartTimeMs =
        session.response.startTimeMs ?? session.manifest.startTimeMs ?? startTimeMs;
      this.recoveryPositionMs = resolvedStartTimeMs;
      if (shouldApplySessionPosition(resolvedStartTimeMs, finalizePausedSeek)) {
        this.seekStrategy.alignSessionPosition({
          video: this.video,
          resolvedStartTimeMs,
          manifest: session.manifest,
          finalizePausedSeek,
          shouldResume: this.playbackIntent.shouldResume,
          transientMediaState: this.transientMediaState,
        });
      }
      this.session = session;
      alignPlayheadToBufferedRange(this.video);
      this.pendingPrerollTargetMs = await this.seekStrategy.executeSessionSeek({
        video: this.video,
        resolvedStartTimeMs,
        manifest: session.manifest,
        signal,
        finalizePausedSeek,
        shouldResume: this.playbackIntent.shouldResume,
        handoff: Boolean(handoff),
        transientMediaState: this.transientMediaState,
        fillBuffer: () => this.deps.loop.fillOnce(),
      });
      this.transientMediaState.releasePrerollHold();
      await waitForNativeSeek(this.video, signal);
      await this.playbackIntent.apply(this.video, signal);
      this.operation.ensureCurrent(this.destroyed, revision);
      this.preserveRecoveryPosition = false;
      this.playbackRecovery.complete(currentTimeMs(this.video));
      this.liveEdgeFollower.initialize(currentTimeMs(this.video), session.manifest.live);
      if (this.playbackLifecycleActive) {
        this.deps.loop.start();
        this.deps.loop.wake();
      }
      emitManifest(this.emitter, session.response, session);
      this.playerState.set(this.video.paused ? "ready" : "playing");
      return session;
    } finally {
      if (attachmentStateActive) this.transientMediaState.restore();
      this.transientMediaState.releasePrerollHold();
      restoreAutoplay?.();
    }
  }

  /** Applies a bounded decode preroll using the player-owned media override. */
  private async runDecodePreroll(
    targetMs: number,
    resumePlayback: boolean,
    signal: AbortSignal,
    requireFrame = false,
  ): Promise<void> {
    await this.deps.loop.fillOnce();
    return runDecodePreroll(
      this.video,
      targetMs,
      resumePlayback,
      signal,
      requireFrame,
      this.transientMediaState,
    );
  }

  /** Recovers terminal playback windows within the bounded fresh-session budget. */
  private handlePlaybackLoopError(
    error: Error,
    context: PlaybackLoopFailureContext,
    recoveryPositionMs?: number,
  ): Promise<boolean> {
    if (this.destroyed || context.signal.aborted) return Promise.resolve(false);
    const current = this.session;
    const sessionId = context.sessionId;
    if (!current || sessionId === null || sessionId !== current.response.sessionId) {
      return Promise.resolve(false);
    }
    if (!isRecoverablePlaybackError(error)) {
      this.reportPlaybackFailure(error);
      return Promise.resolve(true);
    }
    if (recoveryPositionMs !== undefined) {
      this.setPendingRecoveryPosition(recoveryPositionMs);
    } else if (!isRecoverableDecodeError(error) && !this.preserveRecoveryPosition) {
      this.rememberRecoveryPosition(currentTimeMs(this.video));
    }
    const positionMs = this.recoveryPositionMs;
    let takesOver =
      recoveryPositionMs === undefined &&
      !isRecoverableDecodeError(error) &&
      !this.preserveRecoveryPosition &&
      this.deps.media.continues(current.manifest);
    const keptPlaying = takesOver;
    const startMs = () =>
      keptPlaying ? Math.max(positionMs, currentTimeMs(this.video)) : positionMs;
    if (!this.video.paused) this.playbackIntent.play();
    const decision = this.playbackRecovery.begin(sessionId);
    if (decision === "ignore") return Promise.resolve(false);
    if (decision === "exhausted") {
      this.reportPlaybackFailure(error);
      return Promise.resolve(true);
    }
    const revision = this.operation.next();
    const signal = this.operation.signal;
    this.bufferKeepingRevision = isRecoverableDecodeError(error) ? null : revision;
    this.deps.loop.stop();
    if (!takesOver) this.playerState.set("buffering");
    return recoverPlaybackSession({
      recovery: this.playbackRecovery,
      current,
      error,
      videoId: this.config.videoId,
      isLive: this.config.isLive === true,
      startTimeMs: positionMs,
      signal,
      create: (request, recoverySignal) =>
        this.deps.playback.create(
          takesOver
            ? {
                ...request,
                startTimeMs: takeoverStartMs(this.deps.media, this.video, current.manifest),
              }
            : { ...request, startTimeMs: startMs() },
          recoverySignal,
        ),
      ensureCurrent: () => this.operation.ensureCurrent(this.destroyed, revision),
      switchSession: (response, quality) => {
        if (takesOver) {
          takesOver = false;
          return this.continueOn(response, current, revision, signal);
        }
        this.playerState.set("buffering");
        return this.switchSession(
          response,
          startMs(),
          revision,
          signal,
          quality,
          current.audioOnly,
          false,
          false,
        );
      },
    })
      .then((session) => {
        if (this.operation.isCurrent(revision) && session.videoItag !== current.videoItag) {
          emitQuality(this.emitter, session);
        }
      })
      .catch((recoveryError: unknown) => {
        if (isAbortError(recoveryError)) {
          this.playbackRecovery.interrupted(sessionId);
          return;
        }
        if (!this.destroyed && this.operation.isCurrent(revision)) {
          this.reportPlaybackFailure(asError(recoveryError));
        }
      })
      .finally(() => {
        this.playbackRecovery.finish(sessionId);
      })
      .then(() => true);
  }

  /** Moves to a new session while the element goes on playing what it holds. */
  private continueOn(
    response: LoadedSession["response"],
    current: LoadedSession,
    revision: number,
    signal: AbortSignal,
  ): Promise<LoadedSession> {
    return this.enqueueSessionTransition(async () => {
      const session = await takeOverSession({
        deps: this.deps,
        video: this.video,
        current,
        response,
        signal,
      });
      this.operation.ensureCurrent(this.destroyed, revision);
      this.session = session;
      this.playbackRecovery.complete(currentTimeMs(this.video));
      if (this.playbackLifecycleActive) {
        this.deps.loop.start();
        this.deps.loop.wake();
      }
      emitManifest(this.emitter, session.response, session);
      return session;
    });
  }

  /** Starts a new recovery episode for an explicit user operation. */
  private resetPlaybackRecovery(): void {
    this.playbackRecovery.reset();
  }

  /** Stops hidden paused sessions and resumes them without replacing media state. */
  private syncPlaybackLifecycle(active: boolean): void {
    const wasActive = this.playbackLifecycleActive;
    this.playbackLifecycleActive = active;
    if (!active) {
      this.deps.loop.stop();
      return;
    }
    if (
      this.destroyed ||
      !this.session ||
      this.isTransitioning() ||
      this.playerState.value === "error"
    ) {
      return;
    }
    if (!wasActive) this.deps.loop.start();
    this.deps.loop.wake();
    this.resumeLifecyclePlayback();
  }

  /** Restores playback when WebKit pauses media during a page or orientation transition. */
  private resumeLifecyclePlayback(): void {
    if (
      this.lifecycleResumeTask ||
      !this.playbackIntent.shouldResume ||
      !this.video.paused ||
      !this.session
    ) {
      return;
    }
    const session = this.session;
    const recoveryTargetMs = lifecycleRecoveryTarget(
      this.recoveryPositionMs,
      currentTimeMs(this.video),
      this.video.ended,
    );
    const resume =
      recoveryTargetMs === null
        ? tryResumePlayback(this.video)
        : this.seekController
            .seek(
              recoveryTargetMs,
              `lifecycle:${recoveryTargetMs}`,
              (target) => this.performSeek(target, undefined, this.audioOnly, false),
              () => this.operation.abort(),
            )
            .then(() => !this.video.paused);
    const task = resume
      .then((resumed) => {
        if (
          !resumed ||
          this.destroyed ||
          !this.playbackLifecycleActive ||
          !this.playbackIntent.shouldResume ||
          this.session !== session
        ) {
          return;
        }
        this.playerState.set(this.video.paused ? "ready" : "playing");
        if (!this.video.paused) this.deps.loop.wake();
      })
      .catch((error: unknown) => {
        if (
          !isAbortError(error) &&
          !this.destroyed &&
          this.playbackIntent.shouldResume &&
          this.session === session
        ) {
          this.reportPlaybackFailure(asError(error));
        }
      })
      .finally(() => {
        if (this.lifecycleResumeTask === task) this.lifecycleResumeTask = null;
      });
    this.lifecycleResumeTask = task;
  }

  /** Publishes one final playback failure and aborts pending media work. */
  private reportPlaybackFailure(error: Error): void {
    if (this.destroyed) return;
    if (!this.preserveRecoveryPosition) {
      this.rememberRecoveryPosition(currentTimeMs(this.video));
    }
    this.playbackRecovery.reportOnce(error, (failure) => {
      this.operation.abort();
      this.deps.loop.stop();
      this.playerState.fail(failure, this.recoveryPositionMs);
    });
  }

  /** Records an explicit seek/load position until media playback reaches it. */
  private setPendingRecoveryPosition(positionMs: number): void {
    this.recoveryPositionMs = Math.max(0, Math.round(positionMs));
    this.preserveRecoveryPosition = true;
  }

  /** Keeps the last usable media position across source teardown. */
  private rememberRecoveryPosition(positionMs: number): void {
    if (Number.isFinite(positionMs) && positionMs > 0) {
      this.recoveryPositionMs = Math.round(positionMs);
    }
  }

  /** Keeps active live playback within the configured edge latency. */
  private followLiveEdge(positionMs: number): void {
    if (this.destroyed || this.liveEdgeCatchUpTask) return;
    const targetMs = this.liveEdgeFollower.nextTarget({
      positionMs,
      live: this.session?.manifest.live,
      paused: this.video.paused,
      busy: this.isTransitioning(),
      nowMs: Date.now(),
    });
    if (targetMs === null) return;
    this.playbackIntent.capture(this.video.paused, this.isTransitioning());
    const task = this.seekController
      .seek(
        targetMs,
        `live-edge:${targetMs}`,
        (target) => this.performSeek(target, undefined, this.audioOnly, false),
        () => this.operation.abort(),
      )
      .catch((error: unknown) => {
        if (!isAbortError(error)) this.rememberRecoveryPosition(currentTimeMs(this.video));
      })
      .finally(() => {
        if (this.liveEdgeCatchUpTask === task) this.liveEdgeCatchUpTask = null;
      });
    this.liveEdgeCatchUpTask = task;
  }

  /** Serializes MediaSource ownership transitions. */
  private enqueueSessionTransition<T>(work: () => Promise<T>): Promise<T> {
    return this.sessionTransitions.enqueue(work);
  }

  /** Reports whether loading, seeking, a session switch, or recovery owns the media element. */
  private isTransitioning(): boolean {
    return (
      this.loadTask !== null ||
      this.seekController.busy ||
      this.sessionTransitions.active ||
      this.playbackRecovery.active
    );
  }

  /** Applies media element state unless a player transition owns the state. */
  private applyMediaState(state: TypeTypeMseState): void {
    if ((state === "playing" || state === "buffering") && this.isTransitioning()) return;
    this.playerState.set(state);
  }
}

function lifecycleRecoveryTarget(
  recoveryPositionMs: number,
  currentPositionMs: number,
  ended: boolean,
): number | null {
  if (ended || recoveryPositionMs < 2_000) return null;
  return currentPositionMs + 2_000 < recoveryPositionMs ? recoveryPositionMs : null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("SABR playback recovery failed");
}

function isRecoverableDecodeError(error: Error): boolean {
  return error instanceof MediaElementPlaybackError && error.code === 3;
}

const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);

function isRecoverablePlaybackError(error: Error): boolean {
  return (
    error instanceof PlaybackWindowRecoveryError ||
    error instanceof PlaybackWindowTimeoutError ||
    isRecoverableDecodeError(error) ||
    (error instanceof TypeTypeHttpError && TRANSIENT_HTTP_STATUSES.has(error.status))
  );
}

function isRecoverableSeekError(error: unknown): error is Error {
  return error instanceof Error && isRecoverablePlaybackError(error);
}

function isWebKitMediaElement(video: HTMLVideoElement): boolean {
  return (
    typeof (video as HTMLVideoElement & { webkitSupportsFullscreen?: unknown })
      .webkitSupportsFullscreen === "boolean"
  );
}
