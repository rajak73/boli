// Live video. Viewers subscribe to the host's camera through LiveKit. The host publishes only while
// `publish` is true (the Studio passes publish={status === 'live' && cameraHere}); before that the host
// gets a camera preview on this device that nobody else can join. Without a video server (dev) the
// host still gets the local preview. A Studio in "controls only" mode watches like a viewer, without
// sound (`listen={false}`), so the phone that is the camera isn't echoed back into the room.
//
// More than one host camera can be live at once (a phone and a laptop). Viewers show the newest
// track, and when one goes away they switch to another that is still there instead of going blank.
import {
  createLocalAudioTrack,
  createLocalVideoTrack,
  DisconnectReason,
  MediaDeviceFailure,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  type LocalTrack,
  type LocalVideoTrack,
  type RemoteTrack,
} from 'livekit-client';
import { useEffect, useRef, useState } from 'react';
import { get } from '../lib/api';
import { catEmoji } from '../lib/format';
import { useToast } from './toast';

type Mode = 'loading' | 'live' | 'preview' | 'waiting' | 'disabled' | 'error' | 'disconnected' | 'elsewhere';
type Facing = 'user' | 'environment';

const RETRY_MS = [2_000, 5_000, 15_000];
const RESOLUTION = VideoPresets.h720.resolution;

/** What to tell a person whose camera or microphone didn't start. */
export function mediaErrorText(err: unknown, device: 'camera' | 'microphone'): string {
  if (typeof navigator !== 'undefined' && !navigator.mediaDevices?.getUserMedia) {
    return `The ${device} only works on a secure (https) connection.`;
  }
  switch (MediaDeviceFailure.getFailure(err)) {
    case MediaDeviceFailure.PermissionDenied:
      return `Allow ${device} access for this site in your browser settings, then tap Retry.`;
    case MediaDeviceFailure.NotFound:
      return `No ${device} found on this device.`;
    case MediaDeviceFailure.DeviceInUse:
      return `Your ${device} is being used by another app. Close it, then tap Retry.`;
    default:
      return `Couldn’t start the ${device}. Tap Retry.`;
  }
}

const previewConstraints = (facingMode: Facing): MediaStreamConstraints => ({
  video: { facingMode, width: { ideal: RESOLUTION.width }, height: { ideal: RESOLUTION.height } },
  audio: false,
});

const stopStream = (s: MediaStream | null) => s?.getTracks().forEach((t) => t.stop());

export function VideoStage({
  showId,
  isHost,
  category,
  publish = false,
  listen = true,
}: {
  showId: string;
  isHost: boolean;
  category?: string;
  publish?: boolean;
  /** false: never play the room's audio (a host console watching its own show). */
  listen?: boolean;
}) {
  const publishing = isHost && publish === true;
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const roomRef = useRef<Room | null>(null);
  const previewRef = useRef<MediaStream | null>(null);
  const retries = useRef(0);
  const toast = useToast();
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<Mode>('loading');
  const [retrying, setRetrying] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [needsAudioTap, setNeedsAudioTap] = useState(false);
  const [needsVideoTap, setNeedsVideoTap] = useState(false);
  const [camError, setCamError] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [videoServerOff, setVideoServerOff] = useState(false);
  const [facing, setFacing] = useState<Facing>('environment');
  const [mirror, setMirror] = useState(false);
  const [micOn, setMicOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let room: Room | null = null;
    const localTracks: LocalTrack[] = [];
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    setMode('loading');
    setRetrying(false);
    setReconnecting(false);
    setNeedsAudioTap(false);
    setNeedsVideoTap(false);
    setCamError(null);
    setMicError(null);
    setVideoServerOff(false);
    setFacing('environment');

    const scheduleRetry = () => {
      const delay = RETRY_MS[retries.current];
      if (cancelled || delay === undefined) return;
      retries.current += 1;
      setRetrying(true);
      retryTimer = setTimeout(() => {
        if (!cancelled) setAttempt((a) => a + 1);
      }, delay);
    };

    // Camera on this device only (no audio, nothing published).
    const startPreview = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCamError(mediaErrorText(null, 'camera'));
        setMode('error');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia(previewConstraints('environment'));
        // Left the page while the permission prompt was up: don't leave the camera running.
        if (cancelled) return stopStream(stream);
        previewRef.current = stream;
        setMirror(stream.getVideoTracks()[0]?.getSettings().facingMode === 'user');
        if (videoRef.current) videoRef.current.srcObject = stream;
        setMode('preview');
      } catch (err) {
        if (cancelled) return;
        setCamError(mediaErrorText(err, 'camera'));
        setMode('error');
      }
    };

    const publishCamera = async (r: Room) => {
      try {
        const video = await createLocalVideoTrack({ facingMode: 'environment', resolution: RESOLUTION });
        if (cancelled) return video.stop();
        localTracks.push(video);
        await r.localParticipant.publishTrack(video);
        if (cancelled) return;
        if (videoRef.current) video.attach(videoRef.current);
        setMirror(video.mediaStreamTrack.getSettings().facingMode === 'user');
        setMode('live');
      } catch (err) {
        if (cancelled) return;
        setCamError(mediaErrorText(err, 'camera'));
        setMode('error');
      }
    };

    const publishMic = async (r: Room) => {
      try {
        const audio = await createLocalAudioTrack();
        if (cancelled) return audio.stop();
        localTracks.push(audio);
        await r.localParticipant.publishTrack(audio);
        if (!cancelled) setMicOn(true);
      } catch (err) {
        if (cancelled) return;
        setMicError(mediaErrorText(err, 'microphone'));
        setMicOn(false);
      }
    };

    (async () => {
      if (isHost && !publishing) return startPreview();
      try {
        const t = await get<{ enabled: boolean; url?: string; token?: string }>(
          `/shows/${showId}/video-token${publishing ? '?publish=1' : ''}`,
        );
        if (cancelled) return;
        if (!t.enabled || !t.url || !t.token) {
          setVideoServerOff(true);
          if (publishing) return startPreview();
          setMode('disabled');
          return;
        }
        const r = new Room({
          adaptiveStream: true,
          dynacast: true,
          videoCaptureDefaults: { facingMode: 'environment', resolution: RESOLUTION },
        });
        room = r;
        roomRef.current = r;
        const attach = (track: RemoteTrack) => {
          if (track.kind === Track.Kind.Video && videoRef.current) {
            track.attach(videoRef.current);
            setMode('live');
            setNeedsVideoTap(!r.canPlaybackVideo);
          } else if (track.kind === Track.Kind.Audio && audioRef.current && listen) {
            track.attach(audioRef.current);
            setNeedsAudioTap(!r.canPlaybackAudio);
          }
        };
        /** Another subscribed remote track of this kind (a second host camera or mic), if any. */
        const otherTrack = (kind: Track.Kind, gone: RemoteTrack): RemoteTrack | null => {
          for (const p of r.remoteParticipants.values()) {
            for (const pub of p.trackPublications.values()) {
              const t = pub.track as RemoteTrack | undefined;
              if (t && t !== gone && t.kind === kind && pub.isSubscribed) return t;
            }
          }
          return null;
        };
        r.on(RoomEvent.TrackSubscribed, (track) => attach(track));
        r.on(RoomEvent.TrackUnsubscribed, (track) => {
          track.detach();
          const other = otherTrack(track.kind, track);
          if (other) attach(other);
          else if (track.kind === Track.Kind.Video) setMode('waiting');
        });
        r.on(RoomEvent.AudioPlaybackStatusChanged, () => setNeedsAudioTap(!r.canPlaybackAudio));
        r.on(RoomEvent.VideoPlaybackStatusChanged, () => setNeedsVideoTap(!r.canPlaybackVideo));
        r.on(RoomEvent.Reconnecting, () => setReconnecting(true));
        r.on(RoomEvent.Reconnected, () => setReconnecting(false));
        r.on(RoomEvent.MediaDevicesError, (e: Error) => setCamError(mediaErrorText(e, 'camera')));
        r.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
          if (cancelled || reason === DisconnectReason.CLIENT_INITIATED) return;
          setReconnecting(false);
          if (reason === DisconnectReason.DUPLICATE_IDENTITY) {
            setMode('elsewhere');
            return;
          }
          setMode('disconnected');
          scheduleRetry();
        });
        await r.connect(t.url, t.token);
        if (cancelled) return;
        retries.current = 0;
        if (publishing) {
          await publishCamera(r);
          if (!cancelled) await publishMic(r);
        } else {
          setMode('waiting');
          r.remoteParticipants.forEach((p) =>
            p.trackPublications.forEach((pub) => {
              if (pub.track) attach(pub.track as RemoteTrack);
            }),
          );
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('[video]', err);
        setMode('error');
        scheduleRetry();
      }
    })();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      stopStream(previewRef.current);
      previewRef.current = null;
      localTracks.forEach((t) => t.stop());
      if (room) void room.disconnect();
      if (roomRef.current === room) roomRef.current = null;
    };
  }, [showId, isHost, publishing, listen, attempt]);

  const retryNow = () => {
    retries.current = 0;
    setAttempt((a) => a + 1);
  };

  const flip = async () => {
    const next: Facing = facing === 'user' ? 'environment' : 'user';
    try {
      const track = roomRef.current?.localParticipant.getTrackPublication(Track.Source.Camera)?.track as LocalVideoTrack | undefined;
      if (track) {
        // Resolution must be passed again or the camera falls back to the browser default (often 480p).
        await track.restartTrack({ facingMode: next, resolution: RESOLUTION });
      } else if (previewRef.current) {
        const stream = await navigator.mediaDevices.getUserMedia(previewConstraints(next));
        stopStream(previewRef.current);
        previewRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
      } else {
        return;
      }
      setFacing(next);
      setMirror(next === 'user');
    } catch (err) {
      toast({ text: mediaErrorText(err, 'camera'), tone: 'bad' });
    }
  };

  const toggleMic = async () => {
    const lp = roomRef.current?.localParticipant;
    if (!lp) return;
    try {
      await lp.setMicrophoneEnabled(!lp.isMicrophoneEnabled);
      setMicError(null);
    } catch (err) {
      setMicError(mediaErrorText(err, 'microphone'));
    }
    setMicOn(lp.isMicrophoneEnabled);
  };

  const startAudio = () => {
    const r = roomRef.current;
    r?.startAudio()
      .then(() => setNeedsAudioTap(!r.canPlaybackAudio))
      .catch(() => undefined);
  };
  const startVideo = () => {
    const r = roomRef.current;
    r?.startVideo()
      .then(() => setNeedsVideoTap(!r.canPlaybackVideo))
      .catch(() => undefined);
  };

  const showsCamera = mode === 'live' || mode === 'preview';
  const pill = 'pointer-events-auto rounded-full px-4 py-2 text-sm font-bold shadow-lg';

  return (
    <div className="absolute inset-0 bg-black">
      <video ref={videoRef} autoPlay playsInline muted={isHost || !listen} className={`size-full object-cover ${isHost && mirror ? '-scale-x-100' : ''}`} />
      <audio ref={audioRef} autoPlay muted={!listen} />

      {!showsCamera && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-gradient-to-b from-panel-2 to-ink px-8 text-center">
          <div className="text-6xl" aria-hidden="true">{catEmoji(category)}</div>
          <p className="max-w-xs text-sm text-muted" role={mode === 'error' || mode === 'disconnected' ? 'alert' : undefined}>
            {mode === 'loading' && (isHost ? 'Starting your camera…' : 'Connecting to live video…')}
            {mode === 'waiting' && (isHost ? 'Starting your camera…' : 'Waiting for the host’s camera…')}
            {mode === 'disabled' && 'Live video isn’t set up on this server. Bidding and chat work normally.'}
            {mode === 'error' &&
              (isHost
                ? (camError ?? 'Couldn’t connect to the video server. Viewers can’t see you yet.')
                : retrying
                  ? 'Couldn’t connect to video. Retrying… Bidding still works.'
                  : 'Couldn’t connect to video. Bidding still works.')}
            {mode === 'disconnected' &&
              (isHost ? 'Video disconnected: viewers can’t see you.' : retrying ? 'Video disconnected. Reconnecting…' : 'Video disconnected.')}
            {mode === 'elsewhere' &&
              (isHost ? 'You’re live from another device. Viewers see that camera.' : 'This video is playing on another device or tab.')}
          </p>
          {(mode === 'error' || mode === 'disconnected') && (
            <button type="button" onClick={retryNow} className="rounded-full bg-white px-4 py-2 text-sm font-bold text-black">
              {mode === 'disconnected' ? 'Reconnect video' : 'Retry'}
            </button>
          )}
          {mode === 'elsewhere' && (
            <button type="button" onClick={retryNow} className="rounded-full bg-white px-4 py-2 text-sm font-bold text-black">
              {isHost ? 'Use this device’s camera' : 'Watch here'}
            </button>
          )}
        </div>
      )}

      <div className="pointer-events-none absolute inset-x-3 top-[38%] flex flex-col items-center gap-2">
        {reconnecting && <div className="rounded-full bg-black/70 px-3 py-1.5 text-xs font-semibold text-white">Reconnecting video…</div>}
        {needsVideoTap && !isHost && showsCamera && (
          <button type="button" onClick={startVideo} className={`${pill} bg-white text-black`}>
            ▶ Tap to play video
          </button>
        )}
        {needsAudioTap && !isHost && listen && (
          <button type="button" onClick={startAudio} className={`${pill} bg-white text-black`}>
            🔊 Tap to unmute
          </button>
        )}
      </div>

      {isHost && showsCamera && (camError || micError || (publishing && videoServerOff)) && (
        <div className="absolute inset-x-3 bottom-14 flex flex-col items-start gap-1.5" role="alert">
          {camError && <div className="rounded-xl bg-bad-strong px-3 py-1.5 text-xs font-semibold text-white">Camera: {camError}</div>}
          {micError && (
            <button type="button" onClick={toggleMic} className="rounded-xl bg-bad-strong px-3 py-1.5 text-left text-xs font-semibold text-white">
              Mic off: {micError}
            </button>
          )}
          {publishing && videoServerOff && (
            <div className="rounded-xl bg-black/70 px-3 py-1.5 text-xs font-semibold text-white">Video server not configured: viewers can’t see this camera.</div>
          )}
        </div>
      )}

      {isHost && showsCamera && (
        <div className="absolute right-3 top-16 flex flex-col gap-2">
          <button type="button" onClick={flip} className="size-10 rounded-full bg-black/50 text-lg backdrop-blur" aria-label="Flip camera">
            🔄
          </button>
          {mode === 'live' && roomRef.current && (
            <button
              type="button"
              onClick={toggleMic}
              className="size-10 rounded-full bg-black/50 text-lg backdrop-blur"
              aria-label={micOn ? 'Mute microphone' : 'Unmute microphone'}
              aria-pressed={!micOn}
            >
              {micOn ? '🎙️' : '🔇'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
