'use client';

import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { Button, Modal } from './ui';

export function AccountMenu({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function logout() {
    await api('/auth/logout', { method: 'POST' }).catch(() => {});
    window.location.href = '/login';
  }

  async function deleteAccount(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api('/auth/me', { method: 'DELETE', json: { password } });
      window.location.href = '/signup';
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete account');
    }
  }

  return (
    <div className="relative">
      <button onClick={() => setOpen((o) => !o)} className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold uppercase text-accent" aria-label="Account">
        {email[0]}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-20 mt-2 w-64 rounded-lg border border-line bg-panel p-1 text-sm shadow-lg">
            <div className="truncate px-3 py-2 text-xs text-muted">{email}</div>
            <button onClick={logout} className="w-full rounded px-3 py-2 text-left hover:bg-paper">Sign out</button>
            <button onClick={() => { setOpen(false); setDeleting(true); }} className="w-full rounded px-3 py-2 text-left text-danger hover:bg-danger-soft">Delete account…</button>
          </div>
        </>
      )}
      <Modal open={deleting} onClose={() => setDeleting(false)} title="Delete account">
        <form onSubmit={deleteAccount} className="space-y-4 text-sm">
          <p>This permanently deletes your account, every document and file you uploaded, and all your chats. It cannot be undone.</p>
          <label className="block">
            <span className="font-medium">Confirm with your password</span>
            <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded-md border border-line px-3 py-2 outline-none focus:border-danger" />
          </label>
          {error && <p className="text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setDeleting(false)}>Cancel</Button>
            <Button type="submit" variant="danger">Delete everything</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
