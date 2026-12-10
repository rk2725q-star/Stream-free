import React, { useEffect, useState } from 'react';
import { Lock, ShieldCheck, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { useAuth } from '../context/AuthContext';
import { getAdminRequestHeaders, setAdminBearerToken } from '../lib/adminSession';

interface AuthModalProps {
  onNavigate: (path: string) => void;
}

interface AdminStatus {
  configured: boolean;
  claimed: boolean;
  authenticated: boolean;
}

export function AuthModal({ onNavigate }: AuthModalProps) {
  const {
    authModalOpen,
    authModalTab,
    setAuthModalOpen,
    openAuthModal,
    signInWithEmail,
    signUpWithEmail,
  } = useAuth();

  const [userMode, setUserMode] = useState<'login' | 'signup'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminConfirmPassword, setAdminConfirmPassword] = useState('');
  const [adminStatus, setAdminStatus] = useState<AdminStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    if (!authModalOpen || authModalTab !== 'admin') return;

    let active = true;
    const loadAdminStatus = async () => {
      try {
        const res = await fetch('/api/admin/status', {
          credentials: 'include',
          headers: getAdminRequestHeaders(),
        });
        const data = (await res.json()) as AdminStatus;
        if (!active) return;
        if (data.authenticated) {
          setAuthModalOpen(false);
          onNavigate('/admin/dashboard');
          return;
        }
        setAdminStatus(data);
      } catch {
        if (active) setError('Unable to reach server authentication service.');
      }
    };
    void loadAdminStatus();
    return () => {
      active = false;
    };
  }, [authModalOpen, authModalTab, onNavigate, setAuthModalOpen]);

  const needsInitialClaim = adminStatus !== null && !adminStatus.configured && !adminStatus.claimed;

  const handleUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (userMode === 'login') {
        await signInWithEmail(email, password);
      } else {
        await signUpWithEmail(name, email, password);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsInitialClaim) {
      if (adminPassword.trim().length < 8) {
        setError('Admin password must be at least 8 characters.');
        return;
      }
      if (adminPassword !== adminConfirmPassword) {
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
        body: JSON.stringify({
          email: adminEmail.trim(),
          password: adminPassword,
        }),
      });

      const data = (await res.json()) as { ok?: boolean; token?: string; error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error || 'Admin authentication failed.');
        return;
      }

      if (data.token) {
        setAdminBearerToken(data.token);
      }
      setAdminPassword('');
      setAdminConfirmPassword('');
      setAuthModalOpen(false);
      toast.success(needsInitialClaim ? 'Admin access initialized' : 'Welcome to Admin Console');
      onNavigate('/admin/dashboard');
    } catch {
      setError('Network error while verifying admin credentials.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {authModalOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="auth-modal-title"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.18 }}
            className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-6 sm:p-8 shadow-2xl relative"
          >
            <button
              type="button"
              onClick={() => setAuthModalOpen(false)}
              aria-label="Close sign in dialog"
              className="absolute right-4 top-4 p-2 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-900 cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            {/* Primary Switch: User Login vs Admin Login */}
            <div className="mb-5 grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800 mr-8">
              <button
                type="button"
                onClick={() => openAuthModal('user')}
                className={`py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                  authModalTab === 'user' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                User Login
              </button>
              <button
                type="button"
                onClick={() => openAuthModal('admin')}
                className={`py-2 text-xs font-semibold rounded-md transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 ${
                  authModalTab === 'admin' ? 'bg-[#E50914] text-white' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Lock className="w-3.5 h-3.5" />
                Admin Login
              </button>
            </div>

            {authModalTab === 'user' ? (
              <>
                <h2 id="auth-modal-title" className="font-display text-2xl font-bold text-white">
                  {userMode === 'login' ? 'Sign In to StreamVault' : 'Create Your Account'}
                </h2>
                <p className="mt-1 text-sm text-zinc-400">
                  Sync your watchlist and continue watching across sessions.
                </p>

                <div className="mt-4 grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800">
                  <button
                    type="button"
                    onClick={() => {
                      setUserMode('login');
                      setError(null);
                    }}
                    className={`py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      userMode === 'login' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Sign In
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setUserMode('signup');
                      setError(null);
                    }}
                    className={`py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      userMode === 'signup' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    Create Account
                  </button>
                </div>

                {error && (
                  <div className="mt-4 p-3 rounded-lg border border-red-900/60 bg-red-950/40 text-xs text-red-200 leading-relaxed">
                    {error}
                  </div>
                )}

                <form onSubmit={handleUserSubmit} className="mt-5 space-y-3.5">
                  {userMode === 'signup' && (
                    <div>
                      <label htmlFor="auth-name" className="block text-xs font-medium text-zinc-300 mb-1">
                        Full Name
                      </label>
                      <input
                        id="auth-name"
                        type="text"
                        required
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Alex Morgan"
                        className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                      />
                    </div>
                  )}

                  <div>
                    <label htmlFor="auth-email" className="block text-xs font-medium text-zinc-300 mb-1">
                      Email Address
                    </label>
                    <input
                      id="auth-email"
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                    />
                  </div>

                  <div>
                    <label htmlFor="auth-password" className="block text-xs font-medium text-zinc-300 mb-1">
                      Password
                    </label>
                    <input
                      id="auth-password"
                      type="password"
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full py-2.5 px-4 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {submitting ? 'Please wait...' : userMode === 'login' ? 'Sign In' : 'Create Account'}
                  </button>
                </form>
              </>
            ) : (
              <>
                <h2 id="auth-modal-title" className="font-display text-2xl font-bold text-white">
                  {needsInitialClaim ? 'Set Up Shared Admin Password' : 'Administrator Sign In'}
                </h2>
                <p className="mt-1 text-sm text-zinc-400">
                  Enter any email address with the shared Admin Password to access the console.
                </p>

                {error && (
                  <div className="mt-4 p-3 rounded-lg border border-red-900/60 bg-red-950/40 text-xs text-red-200 leading-relaxed">
                    {error}
                  </div>
                )}

                {adminStatus === null ? (
                  <div className="mt-5 h-32 rounded-xl bg-zinc-900 animate-pulse" />
                ) : (
                  <form onSubmit={handleAdminSubmit} className="mt-5 space-y-3.5">
                    <div>
                      <label htmlFor="admin-login-email" className="block text-xs font-medium text-zinc-300 mb-1">
                        Your Email
                      </label>
                      <input
                        id="admin-login-email"
                        type="email"
                        required
                        autoComplete="email"
                        value={adminEmail}
                        onChange={(e) => setAdminEmail(e.target.value)}
                        placeholder="you@example.com"
                        className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#E50914]"
                      />
                    </div>

                    <div>
                      <label htmlFor="admin-login-password" className="block text-xs font-medium text-zinc-300 mb-1">
                        {needsInitialClaim ? 'Create Admin Password (min 8 chars)' : 'Admin Password'}
                      </label>
                      <input
                        id="admin-login-password"
                        type="password"
                        required
                        autoComplete="current-password"
                        value={adminPassword}
                        onChange={(e) => setAdminPassword(e.target.value)}
                        placeholder="••••••••••••"
                        className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-[#E50914]"
                      />
                    </div>

                    {needsInitialClaim && (
                      <div>
                        <label htmlFor="admin-login-confirm" className="block text-xs font-medium text-zinc-300 mb-1">
                          Confirm Admin Password
                        </label>
                        <input
                          id="admin-login-confirm"
                          type="password"
                          required
                          value={adminConfirmPassword}
                          onChange={(e) => setAdminConfirmPassword(e.target.value)}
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
                          ? 'Save Admin Password & Open Dashboard'
                          : 'Sign In as Admin'}
                    </button>
                  </form>
                )}
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
