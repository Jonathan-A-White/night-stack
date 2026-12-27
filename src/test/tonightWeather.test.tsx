import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { db, seedDatabase } from '../db';
import { TonightPlan } from '../pages/tonight/TonightPlan';

describe('Tonight Plan when the weather server stays silent (mw-besdfil)', () => {
  beforeEach(async () => {
    cleanup();
    localStorage.clear();
    await db.delete();
    await db.open();
    await seedDatabase();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("says 'Could not load weather data' after 30 s", async () => {
    let asked = false;
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      asked = true;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    render(
      <MemoryRouter>
        <TonightPlan />
      </MemoryRouter>,
    );
    // Each check flushes React; the waits between them let the database answer.
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(asked).toBe(true);
      expect(screen.getByText('Loading weather...')).toBeInTheDocument();
    });

    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(screen.getByText('Could not load weather data')).toBeInTheDocument();
    expect(screen.queryByText('Loading weather...')).not.toBeInTheDocument();
  });
});
