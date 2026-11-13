// Review round 2 (web): the live room's heavy children don't re-render on every bid tick.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

let stageRenders = 0;
vi.mock('../src/components/VideoStage', () => ({
  VideoStage: (props: { showId: string }) => {
    stageRenders += 1;
    return <div data-testid="stage">video {props.showId}</div>;
  },
}));

const { LazyVideoStage } = await import('../src/components/LazyVideoStage');
const { ChatFeed } = await import('../src/components/live/ChatFeed');

afterEach(cleanup);

describe('live room re-render cost', () => {
  it('a bid tick (parent re-render with the same props) does not re-render the video player', async () => {
    function Room({ price }: { price: number }) {
      return (
        <div>
          <span>₹{price}</span>
          <LazyVideoStage showId="show-1" isHost={false} category="diecast" />
        </div>
      );
    }
    const { rerender } = render(<Room price={100} />);
    expect(await screen.findByTestId('stage')).toBeTruthy();
    const before = stageRenders;
    rerender(<Room price={110} />);
    rerender(<Room price={120} />);
    expect(screen.getByText('₹120')).toBeTruthy();
    expect(stageRenders).toBe(before);
  });

  it('the chat feed is memoised (same messages array, no re-render)', () => {
    expect((ChatFeed as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });
});
