import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { CHANGED, api } from '@/api';
import { cn } from '@/lib/utils';

const focus = 'rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function Layout() {
  const unknown = useUnknownVoices();
  const links = [
    { to: '/', label: 'Recordings', end: true },
    { to: '/voices', label: 'Voices', count: unknown },
    { to: '/people', label: 'People' },
  ];
  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex h-12 max-w-5xl items-center gap-3 px-4 whitespace-nowrap sm:gap-6">
          <Link to="/" className={cn('flex items-center gap-2.5 text-sm font-semibold', focus)} aria-label="Meeting Recorder">
            <Cassette className="h-[15px] w-auto" />
            <span className="hidden sm:inline">Meeting Recorder</span>
          </Link>
          <nav aria-label="Pages" className="flex gap-1">
            {links.map((link) => (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-1.5 px-2.5 py-1 text-sm text-muted-foreground hover:text-foreground',
                    focus,
                    isActive && 'bg-accent text-foreground',
                  )
                }
              >
                {link.label}
                {!!link.count && (
                  <span
                    className="rounded-full bg-amber-500/15 px-1.5 text-xs font-medium text-amber-700 tabular-nums dark:text-amber-400"
                    title={`${link.count} unknown voice${link.count === 1 ? '' : 's'} to name`}
                  >
                    {link.count}
                  </span>
                )}
              </NavLink>
            ))}
          </nav>
          <a href="/auth/logout" className={cn('ml-auto px-1 text-sm text-muted-foreground hover:text-foreground', focus)}>
            Sign out
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">
        <Outlet />
      </main>
    </div>
  );
}

/** Unknown voices across all recordings, counted again on every page change and after every change. */
function useUnknownVoices(): number {
  const { pathname } = useLocation();
  const [count, setCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .recordings()
        .then((list) => !cancelled && setCount(list.reduce((sum, r) => sum + r.unknownVoices, 0)))
        .catch(() => {});
    void load();
    window.addEventListener(CHANGED, load);
    return () => {
      cancelled = true;
      window.removeEventListener(CHANGED, load);
    };
  }, [pathname]);
  return count;
}

/** The app's menu bar icon (macos/Sources/MeetingRecorder/StatusIcon.swift), also the favicon. */
export function Cassette({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 14" className={className} fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="1.5" y="1.5" width="17" height="11" rx="2.2" strokeWidth="1.4" />
      <circle cx="6.5" cy="6.2" r="2.1" strokeWidth="1.3" />
      <circle cx="13.5" cy="6.2" r="2.1" strokeWidth="1.3" />
      <path d="M6.5 8.3H13.5M5.2 12.5L6.8 10.4H13.2L14.8 12.5" strokeWidth="1.1" />
    </svg>
  );
}
