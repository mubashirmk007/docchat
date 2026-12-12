'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';

export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const signup = mode === 'signup';
  useEffect(() => {
    api<{ notice: string | null }>('/meta').then((m) => setNotice(m.notice)).catch(() => {});
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/auth/${mode}`, { method: 'POST', json: { email, password } });
      router.replace('/');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong');
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-8">
          <div className="text-sm font-semibold tracking-wide text-accent">DocChat</div>
          <h1 className="mt-2 text-2xl font-semibold">{signup ? 'Create your account' : 'Sign in'}</h1>
          <p className="mt-1 text-sm text-muted">
            {signup ? 'Upload your documents and ask questions. Every answer shows its source.' : 'Welcome back.'}
          </p>
        </div>
        {notice && <p role="note" className="mb-4 rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">{notice}</p>}
        <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-panel p-6 shadow-sm">
          <label className="block">
            <span className="text-sm font-medium">Email</span>
            <input
              type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-md border border-line px-3 py-2 outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Password</span>
            <input
              type="password" required minLength={signup ? 8 : 1} autoComplete={signup ? 'new-password' : 'current-password'}
              value={password} onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-md border border-line px-3 py-2 outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
            {signup && <span className="mt-1 block text-xs text-muted">At least 8 characters.</span>}
          </label>
          {error && <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
          <button
            disabled={busy}
            className="w-full rounded-md bg-accent px-3 py-2 font-medium text-white transition hover:brightness-110 disabled:opacity-60"
          >
            {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
          </button>
        </form>
        <p className="mt-4 text-center text-sm text-muted">
          {signup ? 'Already have an account? ' : 'New here? '}
          <Link href={signup ? '/login' : '/signup'} className="font-medium text-accent hover:underline">
            {signup ? 'Sign in' : 'Create an account'}
          </Link>
        </p>
      </div>
    </main>
  );
}
