import React, { useEffect, useState } from 'react';
import { KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { getAdminRequestHeaders, setAdminBearerToken } from '../lib/adminSession';

interface AdminSecretPageProps {
  onNavigate: (path: string) => void;
}

interface AdminStatus {
  configured: boolean;
  claimed: boolean;
  authenticated: boolean;
}

export function AdminSecretPage({ onNavigate }: AdminSecretPageProps) {
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const res = await fetch('/api/admin/status', {
          credentials: 'include',
          headers: getAdminRequestHeaders(),
        });
        const data = (await res.json()) as AdminStatus;
        if (!active) return;
        if (data.authenticated) {
          onNavigate('/admin/dashboard');
          return;
        }
        setStatus(data);
      } catch {
        if (active) setError('Unable to reach authentication server.');
      }
    };
    void loadStatus();
    return () => {
      active = false;
    };
  }, [onNavigate]);

  const needsInitialClaim = status !== null && !status.configured && !status.claimed;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsInitialClaim) {
      if (password.trim().length < 8) {
        setError('Admin password must be at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = needsInitialClaim ? '/api/admin/setup' : '/api/admin/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({ email: email.trim(), password }),
      });

      const data = (await res.json()) as { ok?: boolean; token?: string; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || 'Authentication failed.');
        return;
      }

      if (data.token) {
        setAdminBearerToken(data.token);
      }
      toast.success(needsInitialClaim ? 'Admin access configured and unlocked' : 'Admin session unlocked');
      onNavigate('/admin/dashboard');
    } catch {
      setError('Network error while verifying admin credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="min-h-screen bg-[#09090b] flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-7 sm:p-8 shadow-2xl space-y-6">
        <div className="space-y-2">
          <div className="w-11 h-11 rounded-xl bg-[#E50914]/15 border border-[#E50914]/30 flex items-center justify-center text-[#E50914]">
            {needsInitialClaim ? <KeyRound className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
          </div>
          <h1 className="font-display text-2xl font-bold text-white">
            {needsInitialClaim ? 'Set Shared Admin Password' : 'Administrator Sign In'}
          </h1>
          <p className="text-sm text-zinc-400">
            {needsInitialClaim
              ? 'Enter any email and create the shared admin password used by admins to unlock the console.'
              : 'Enter any email address with the shared Admin Password.'}
          </p>
        </div>

        {error && (
          <div className="p-3.5 rounded-lg border border-red-900/70 bg-red-950/40 text-xs text-red-200">
            {error}
          </div>
        )}

        {status === null ? (
          <div className="h-28 rounded-xl bg-zinc-900 animate-pulse" />
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="admin-secret-email" className="block text-xs font-medium text-zinc-300 mb-1.5">
                Your Email
              </label>
              <input
                id="admin-secret-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#E50914]"
              />
            </div>

            <div>
              <label htmlFor="admin-secret-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                {needsInitialClaim ? 'Create Admin Password (min 8 chars)' : 'Admin Password'}
              </label>
              <input
                id="admin-secret-input"
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#E50914]"
              />
            </div>

            {needsInitialClaim && (
              <div>
                <label htmlFor="admin-secret-confirm" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Confirm Admin Password
                </label>
                <input
                  id="admin-secret-confirm"
                  type="password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#E50914]"
                />
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
            >
              <ShieldCheck className="w-4 h-4" />
              {submitting
                ? 'Verifying...'
                : needsInitialClaim
                  ? 'Save Password & Open Dashboard'
                  : 'Sign In as Admin'}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
