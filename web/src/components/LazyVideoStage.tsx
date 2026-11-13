import { Component, lazy, memo, Suspense, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { catEmoji } from '../lib/format';
import type { VideoStage as VideoStageType } from './VideoStage';

type Props = ComponentProps<typeof VideoStageType>;

const loadStage = () => import('./VideoStage').then((m) => ({ default: m.VideoStage }));

/**
 * If the video chunk can't load (a deploy replaced it, or the network dropped) or the player
 * crashes, only the video area shows an error: bidding and chat keep working (REALTIME-6).
 */
class VideoBoundary extends Component<{ fallback: (error: unknown) => ReactNode; children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error('Video failed') };
  }
  componentDidCatch(error: unknown) {
    console.warn('[video] stage failed', error);
  }
  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

/**
 * Memoised: its props are a few primitives, and the live room re-renders on every bid, chat line and viewer
 * count; none of that may re-render the video player.
 */
export const LazyVideoStage = memo(function LazyVideoStage(props: Props) {
  const [attempt, setAttempt] = useState(0);
  // React.lazy caches a failed import, so each retry needs a fresh lazy component.
  const Stage = useMemo(() => lazy(loadStage), [attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <VideoBoundary
      key={attempt}
      fallback={() => (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-gradient-to-b from-panel-2 to-ink px-8 text-center">
          <div className="text-5xl" aria-hidden="true">{catEmoji(props.category)}</div>
          <p className="text-sm text-muted">Video couldn’t load. {props.isHost ? 'Your controls still work.' : 'Bidding and chat still work.'}</p>
          {attempt < 2 ? (
            <button type="button" onClick={() => setAttempt((a) => a + 1)} className="rounded-full bg-white px-4 py-2 text-sm font-bold text-black">
              Retry video
            </button>
          ) : (
            <button type="button" onClick={() => window.location.reload()} className="rounded-full bg-white px-4 py-2 text-sm font-bold text-black">
              Reload page
            </button>
          )}
        </div>
      )}
    >
      <Suspense fallback={<div className="absolute inset-0 bg-black" />}>
        <Stage {...props} />
      </Suspense>
    </VideoBoundary>
  );
});
