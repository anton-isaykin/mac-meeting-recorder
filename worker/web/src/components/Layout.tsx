import { LogOut } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { CHANGED, api } from '@/api';
import { droppedFrom, offerDropped } from '@/lib/dropped';
import { cn } from '@/lib/utils';

const focus = 'rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring';

export function Layout() {
  const unknown = useUnknownVoices();
  const dragging = useFileDrop();
  const links = [
    { to: '/', label: 'Recordings', end: true },
    { to: '/voices', label: 'Voices', count: unknown },
    { to: '/people', label: 'People' },
    { to: '/prompts', label: 'Prompts' },
    { to: '/connect', label: 'MCP' },
  ];
  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex h-12 max-w-5xl items-center gap-3 px-4 whitespace-nowrap sm:gap-6">
          <Link to="/" className={cn('flex items-center gap-2.5 text-sm font-semibold', focus)} aria-label="Meeting Recorder">
            <Cassette className="h-[15px] w-auto" />
            <span className="hidden sm:inline">Meeting Recorder</span>
          </Link>
          {/* On a phone the pages do not all fit: they scroll sideways. */}
          <nav aria-label="Pages" className="-my-1 flex min-w-0 gap-1 overflow-x-auto py-1 [scrollbar-width:none] max-sm:gap-0">
            {links.map((link) => (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-1.5 px-2.5 py-1 text-sm text-muted-foreground hover:text-foreground max-sm:px-2',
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
          <a
            href="/auth/logout"
            className={cn('ml-auto shrink-0 px-1 text-sm text-muted-foreground hover:text-foreground max-sm:-mr-1 max-sm:p-1.5', focus)}
            title="Sign out"
          >
            {/* On a phone the pages need the room. */}
            <LogOut className="size-4 sm:hidden" aria-hidden />
            <span className="max-sm:sr-only">Sign out</span>
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">
        <Outlet />
      </main>
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-6" aria-hidden>
          <div className="rounded-lg border-2 border-dashed border-foreground/40 px-10 py-8 text-center">
            <p className="text-base font-medium">Drop the recording to upload it</p>
            <p className="mt-1 text-sm text-muted-foreground">.m4a, .qta, .mp4 or .mov</p>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * A file dropped anywhere on any page, or pasted (⌘V), opens the upload page with it. Returns
 * whether something is being dragged over the window now.
 */
function useFileDrop(): boolean {
  const navigate = useNavigate();
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    // dragenter and dragleave fire for every element the pointer crosses: count them.
    let depth = 0;
    const receive = (data: DataTransfer | null) => {
      const dropped = droppedFrom(data);
      if (!dropped) return false;
      offerDropped(dropped);
      navigate('/upload');
      return true;
    };
    const enter = (e: DragEvent) => {
      // A drag from another app; one that started in this page carries no files.
      const types = e.dataTransfer?.types ?? [];
      if (types.length > 0 && !types.includes('Files')) return;
      depth += 1;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    // Without this the browser refuses the drop (or opens the file instead of the page).
    const over = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      depth = 0;
      setDragging(false);
      receive(e.dataTransfer);
    };
    const paste = (e: ClipboardEvent) => {
      if (!e.clipboardData || e.clipboardData.files.length === 0) return;
      if (receive(e.clipboardData)) e.preventDefault();
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
      window.removeEventListener('paste', paste);
    };
  }, [navigate]);
  return dragging;
}

/** Unknown voices across all recordings, counted again on every page change and after every change. */
function useUnknownVoices(): number {
  const { pathname } = useLocation();
  const [count, setCount] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .attention()
        .then((waiting) => !cancelled && setCount(waiting.unknownVoices))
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
