import { NavLink, Outlet } from 'react-router';
import { cn } from '@/lib/utils';

const links = [
  { to: '/', label: 'Recordings', end: true },
  { to: '/voices', label: 'Voices' },
  { to: '/people', label: 'People' },
];

export function Layout() {
  return (
    <div className="min-h-screen">
      <header className="border-b">
        <div className="mx-auto flex max-w-5xl items-center gap-6 px-4 py-3">
          <span className="font-semibold">Meeting Recorder</span>
          <nav className="flex gap-1">
            {links.map((link) => (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={({ isActive }) =>
                  cn('rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground', isActive && 'bg-accent text-foreground')
                }
              >
                {link.label}
              </NavLink>
            ))}
          </nav>
          <a href="/auth/logout" className="ml-auto text-sm text-muted-foreground hover:text-foreground">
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

export function PageTitle({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-2">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {children}
    </div>
  );
}

export function ErrorNote({ error }: { error: string | null }) {
  return error ? <p className="mb-4 rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">{error}</p> : null;
}
