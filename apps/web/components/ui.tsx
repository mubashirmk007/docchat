'use client';

import { useEffect, useRef } from 'react';

export function Modal({ open, onClose, title, children, wide }: {
  open: boolean; onClose: () => void; title: string; children: React.ReactNode; wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        className={`max-h-[90vh] w-full overflow-y-auto rounded-xl border border-line bg-panel shadow-xl outline-none ${wide ? 'max-w-2xl' : 'max-w-md'}`}
      >
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-paper hover:text-ink" aria-label="Close">✕</button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

export function Button({ variant = 'primary', className = '', ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'danger-ghost';
}) {
  const styles = {
    primary: 'bg-accent text-white hover:brightness-110',
    secondary: 'border border-line bg-panel hover:bg-paper',
    danger: 'bg-danger text-white hover:brightness-110',
    ghost: 'text-muted hover:bg-paper hover:text-ink',
    'danger-ghost': 'text-danger hover:bg-danger-soft',
  }[variant];
  return <button {...props} className={`rounded-md px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${styles} ${className}`} />;
}

export function StatusPill({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    queued: ['Queued', 'bg-paper text-muted'],
    processing: ['Processing', 'bg-accent-soft text-accent'],
    ready: ['Ready', 'bg-accent-soft text-accent'],
    failed: ['Failed', 'bg-danger-soft text-danger'],
    superseded: ['Replaced', 'bg-paper text-muted'],
  };
  const [label, cls] = map[status] ?? [status, 'bg-paper text-muted'];
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${cls}`}>{label}</span>;
}

export function Spinner({ className = '' }: { className?: string }) {
  return <span className={`inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent ${className}`} aria-hidden />;
}
