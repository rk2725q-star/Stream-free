import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bell, Cloud, LogOut, Menu, Search, User as UserIcon, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import { usePlayback } from '../context/PlaybackContext';
import { summarizeSeriesDuration } from '../lib/validation';
import type { PlaybackMode } from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

interface NavbarProps {
  currentPath: string;
  onNavigate: (path: string) => void;
}

export function Navbar({ currentPath, onNavigate }: NavbarProps) {
  const { user, profile, openAuthModal, logout } = useAuth();
  const { items, organized } = useCatalog();
  const { playbackMode, setPlaybackMode } = usePlayback();

  const [scrolled, setScrolled] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [profileOpen, setProfileOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const searchHistoryPushedRef = useRef(false);

  const openSearch = useCallback(() => {
    setNotifOpen(false);
    setProfileOpen(false);
    setSearchOpen(true);
    if (!searchHistoryPushedRef.current) {
      try {
        window.history.pushState(
          { ...(window.history.state as Record<string, unknown> | null), svSearchOpen: true },
          '',
          window.location.pathname + window.location.search,
        );
        searchHistoryPushedRef.current = true;
      } catch {
        // Ignore history API restrictions
      }
    }
  }, []);

  const closeSearch = useCallback((viaHistoryPop = false) => {
    setSearchOpen(false);
    setSearchQuery('');
    if (!viaHistoryPop && searchHistoryPushedRef.current) {
      searchHistoryPushedRef.current = false;
      try {
        if ((window.history.state as { svSearchOpen?: boolean } | null)?.svSearchOpen) {
          window.history.back();
        }
      } catch {
        // Ignore
      }
    } else {
      searchHistoryPushedRef.current = false;
    }
  }, []);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Close search when user presses device/browser Back button or Escape key
  useEffect(() => {
    const onPopState = () => {
      if (searchOpen) {
        closeSearch(true);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && searchOpen) {
        closeSearch(false);
      }
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [closeSearch, searchOpen]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setProfileOpen(false);
        setNotifOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (searchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 60);
    }
  }, [searchOpen]);

  const instantResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return items
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.industry.toLowerCase().includes(q) ||
          item.genre.some((g) => g.toLowerCase().includes(q)) ||
          String(item.year).includes(q),
      )
      .slice(0, 6);
  }, [items, searchQuery]);

  const recentUploads = useMemo(() => organized.latestUploads.slice(0, 4), [organized.latestUploads]);

  const navigateFromSearch = (targetPath: string) => {
    setSearchOpen(false);
    setSearchQuery('');
    if (searchHistoryPushedRef.current) {
      searchHistoryPushedRef.current = false;
      try {
        window.history.replaceState({}, '', window.location.pathname + window.location.search);
      } catch {
        // Ignore
      }
    }
    onNavigate(targetPath);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    navigateFromSearch(`/search?q=${encodeURIComponent(trimmed)}`);
  };

  const navLinks = [
    { label: 'Home', path: '/' },
    { label: 'Movies', path: '/search?type=movie' },
    { label: 'Series', path: '/search?type=series' },
    { label: 'Live TV', path: '/search?type=live' },
    { label: 'My List', path: '/my-list' },
    { label: 'My Storage', path: '/my-storage' },
    { label: 'File Links', path: '/file-links' },
    { label: 'TV Code', path: '/tv' },
  ];

  const displayName = profile?.name || user?.displayName || user?.email?.split('@')[0] || 'Account';
  const avatarUrl = profile?.photoUrl || user?.photoURL || '';

  return (
    <header
      className={`fixed top-0 inset-x-0 z-40 transition-colors duration-200 ${
        scrolled
          ? 'bg-[#09090b]/95 backdrop-blur-md border-b border-zinc-800/80'
          : 'bg-linear-to-b from-[#09090b]/90 via-[#09090b]/55 to-transparent'
      }`}
    >
      <div className="max-w-360 mx-auto px-3 sm:px-6 lg:px-10 h-14 sm:h-16 flex items-center justify-between gap-2 sm:gap-4 lg:gap-8">
        {/* Zone 1: Brand Wordmark */}
        <div className="flex items-center gap-1.5 sm:gap-3 shrink-0 min-w-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="md:hidden p-1.5 -ml-1 text-zinc-300 hover:text-white rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
            aria-label="Toggle navigation menu"
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="flex items-center gap-1.5 sm:gap-2 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] rounded-md"
          >
            <span className="inline-block w-2 sm:w-2.5 h-5 sm:h-6 rounded-sm bg-[#E50914] shrink-0" aria-hidden="true" />
            <span className="font-display text-lg sm:text-xl font-bold tracking-tight text-white whitespace-nowrap shrink-0">
              StreamVault
            </span>
          </button>
        </div>

        {/* Zone 2: Primary Nav Links */}
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium" aria-label="Main navigation">
          {navLinks.map((link) => {
            const active =
              link.path === '/'
                ? currentPath === '/'
                : currentPath.startsWith(link.path);
            return (
              <button
                key={link.path}
                type="button"
                onClick={() => onNavigate(link.path)}
                className={`whitespace-nowrap shrink-0 py-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] rounded ${
                  active
                    ? 'text-white font-semibold'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                {link.label}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Search, Notifications, User Profile */}
        <div className="flex items-center gap-1.5 sm:gap-3 shrink-0 relative" ref={dropdownRef}>
          {/* Instant Search */}
          <div className="relative">
            {searchOpen ? (
              <form
                onSubmit={handleSearchSubmit}
                className="fixed inset-x-0 top-0 h-14 px-3 bg-[#09090b] border-b border-zinc-800 z-50 sm:static sm:inset-auto sm:h-auto sm:px-0 sm:bg-transparent sm:border-0 flex items-center gap-2"
              >
                <button
                  type="button"
                  onClick={() => closeSearch(false)}
                  aria-label="Back from search"
                  className="sm:hidden p-2 -ml-1 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-900 shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>

                <div className="relative flex items-center bg-zinc-900 border border-zinc-700 rounded-lg px-2.5 py-1.5 flex-1 sm:w-64 sm:flex-none">
                  <Search className="w-4 h-4 text-zinc-400 shrink-0 mr-2" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    enterKeyHint="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Titles, industry, year..."
                    aria-label="Search catalog"
                    className="bg-transparent text-sm text-zinc-100 placeholder-zinc-500 focus:outline-none w-full min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => closeSearch(false)}
                    aria-label="Close search"
                    className="p-1 ml-1.5 rounded-md text-zinc-300 hover:text-white hover:bg-zinc-800 shrink-0 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {/* Instant Results Dropdown */}
                {searchQuery.trim().length > 0 && (
                  <div className="fixed inset-x-3 top-16 sm:absolute sm:inset-x-auto sm:right-0 sm:top-11 sm:w-80 rounded-xl border border-zinc-800 bg-zinc-950/95 backdrop-blur-xl shadow-2xl overflow-hidden z-50">
                    {instantResults.length === 0 ? (
                      <div className="p-4 text-xs text-zinc-400">No matches found for &ldquo;{searchQuery}&rdquo;</div>
                    ) : (
                      <div className="divide-y divide-zinc-800/80 max-h-[65vh] overflow-y-auto">
                        {instantResults.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => navigateFromSearch(`/watch/${item.id}`)}
                            className="w-full flex items-center gap-3 p-2.5 hover:bg-zinc-900 text-left transition-colors cursor-pointer"
                          >
                            <div className="w-16 aspect-video rounded overflow-hidden shrink-0 bg-zinc-900">
                              <MediaThumbnail
                                src={item.thumbnailUrl}
                                alt={item.title}
                                title={item.title}
                                year={item.year}
                                mediaType={item.type}
                                language={item.language}
                                variant="compact"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium text-zinc-100 truncate">{item.title}</p>
                              <p className="text-xs text-zinc-400 truncate">
                                <span
                                  className={
                                    item.type === 'live'
                                      ? 'text-red-400 font-semibold'
                                      : item.type === 'series'
                                        ? 'text-amber-400 font-semibold'
                                        : 'text-zinc-300 font-medium'
                                  }
                                >
                                  {item.type === 'live' ? 'Live TV' : item.type === 'series' ? 'Series' : 'Movie'}
                                </span>
                                {' · '}
                                {item.type === 'live'
                                  ? item.duration || 'LIVE 24/7'
                                  : item.type === 'series'
                                    ? summarizeSeriesDuration(item.seasons)
                                    : item.year}
                                {item.type !== 'live' ? (
                                  <>
                                    {' · '}
                                    IMDb {item.imdb.toFixed(1)}
                                  </>
                                ) : null}
                              </p>
                            </div>
                          </button>
                        ))}
                        <button
                          type="submit"
                          className="w-full py-2.5 px-3 text-xs font-medium text-[#E50914] hover:bg-zinc-900 text-center cursor-pointer"
                        >
                          See all results for &ldquo;{searchQuery}&rdquo;
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </form>
            ) : (
              <button
                type="button"
                onClick={openSearch}
                aria-label="Open search"
                className="p-2 text-zinc-300 hover:text-white rounded-lg hover:bg-zinc-800/60 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
              >
                <Search className="w-4 h-4 sm:w-5 sm:h-5" />
              </button>
            )}
          </div>

          {/* Notifications (Real latest catalog additions - visible sm+ to prevent mobile clipping) */}
          <div className="relative hidden sm:block">
            <button
              type="button"
              onClick={() => {
                setNotifOpen((v) => !v);
                setProfileOpen(false);
              }}
              aria-label="Latest catalog updates"
              className="p-2 text-zinc-300 hover:text-white rounded-lg hover:bg-zinc-800/60 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
            >
              <Bell className="w-4 h-4 sm:w-5 sm:h-5" />
            </button>

            <AnimatePresence>
              {notifOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={{ duration: 0.15 }}
                  className="absolute right-0 top-11 w-72 sm:w-80 rounded-xl border border-zinc-800 bg-zinc-950/95 backdrop-blur-xl shadow-2xl overflow-hidden z-50"
                >
                  <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
                    <span className="text-xs font-semibold text-zinc-200">New on StreamVault</span>
                    <span className="text-xs text-zinc-500">{recentUploads.length} recent</span>
                  </div>
                  <div className="divide-y divide-zinc-800/70 max-h-72 overflow-y-auto">
                    {recentUploads.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setNotifOpen(false);
                          onNavigate(`/watch/${item.id}`);
                        }}
                        className="w-full flex items-center gap-3 p-3 hover:bg-zinc-900 text-left transition-colors cursor-pointer"
                      >
                        <div className="w-16 aspect-video rounded overflow-hidden shrink-0 bg-zinc-900">
                          <MediaThumbnail
                            src={item.thumbnailUrl}
                            alt={item.title}
                            title={item.title}
                            year={item.year}
                            mediaType={item.type}
                            language={item.language}
                            variant="compact"
                          />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-zinc-100 truncate">{item.title}</p>
                          <p className="text-xs text-zinc-400">
                            {item.year} · {item.genre[0] || 'Cinema'}
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Profile / Sign In */}
          {user ? (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setProfileOpen((v) => !v);
                  setNotifOpen(false);
                }}
                aria-label="Open account menu"
                className="flex items-center gap-2 rounded-lg p-1 pr-2 hover:bg-zinc-800/60 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
              >
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={displayName}
                    referrerPolicy="no-referrer"
                    className="w-7 h-7 sm:w-8 sm:h-8 rounded-md object-cover border border-zinc-700"
                  />
                ) : (
                  <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-md bg-zinc-800 border border-zinc-700 flex items-center justify-center text-xs font-semibold text-zinc-200">
                    {displayName.slice(0, 1).toUpperCase()}
                  </div>
                )}
              </button>

              <AnimatePresence>
                {profileOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 6 }}
                    transition={{ duration: 0.15 }}
                    className="absolute right-0 top-11 w-64 rounded-xl border border-zinc-800 bg-zinc-950/95 backdrop-blur-xl shadow-2xl overflow-hidden z-50"
                  >
                    <div className="px-4 py-3 border-b border-zinc-800">
                      <p className="text-sm font-semibold text-zinc-100 truncate">{displayName}</p>
                      <p className="text-xs text-zinc-400 truncate">{user.email}</p>
                    </div>
                    <div className="p-1.5 space-y-1">
                      <div className="px-3 py-2 space-y-1.5">
                        <span className="block text-[11px] font-medium text-zinc-400">
                          Default Player
                        </span>
                        <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800">
                          {(
                            [
                              { value: 'ask', label: 'Ask' },
                              { value: 'browser', label: 'Browser' },
                              { value: 'vlc', label: 'Player' },
                            ] as Array<{ value: PlaybackMode; label: string }>
                          ).map((mode) => (
                            <button
                              key={mode.value}
                              type="button"
                              onClick={() => setPlaybackMode(mode.value, true)}
                              className={`py-1 rounded text-xs font-medium cursor-pointer ${
                                playbackMode === mode.value
                                  ? 'bg-zinc-100 text-zinc-950 font-semibold'
                                  : 'text-zinc-400 hover:text-white'
                              }`}
                            >
                              {mode.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          onNavigate('/my-storage');
                        }}
                        className="w-full flex items-center justify-between gap-2.5 px-3 py-2 text-sm text-emerald-300 hover:text-white hover:bg-zinc-900 rounded-lg transition-colors cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-2.5">
                          <Cloud className="w-4 h-4" />
                          My 15 PB Storage
                        </span>
                        <span className="text-[10px] font-mono-tabular px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30">
                          15x 1000TB
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          onNavigate('/my-list');
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-zinc-300 hover:text-white hover:bg-zinc-900 rounded-lg transition-colors cursor-pointer"
                      >
                        <UserIcon className="w-4 h-4" />
                        My List &amp; History
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setProfileOpen(false);
                          void logout();
                        }}
                        className="w-full flex items-center gap-2.5 px-3 py-2 text-sm text-zinc-300 hover:text-white hover:bg-zinc-900 rounded-lg transition-colors cursor-pointer"
                      >
                        <LogOut className="w-4 h-4" />
                        Sign Out
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => openAuthModal('user')}
              className="px-2.5 sm:px-3.5 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              Sign In
            </button>
          )}

          <button
            type="button"
            onClick={async () => {
              try {
                const res = await fetch('/api/admin/status', { credentials: 'include' });
                const data = (await res.json()) as { authenticated?: boolean };
                if (data.authenticated) {
                  onNavigate('/admin/dashboard');
                  return;
                }
              } catch {
                // Fall back to modal
              }
              openAuthModal('admin');
            }}
            className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-zinc-700 bg-zinc-900/90 hover:bg-zinc-800 text-zinc-200 text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
          >
            Admin
          </button>
        </div>
      </div>

      {/* Mobile Navigation Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.16 }}
            className="md:hidden bg-[#09090b]/98 border-b border-zinc-800 px-4 py-3 space-y-1"
          >
            {navLinks.map((link) => (
              <button
                key={link.path}
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigate(link.path);
                }}
                className="block w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-zinc-200 hover:bg-zinc-900"
              >
                {link.label}
              </button>
            ))}
            <div className="pt-2 mt-2 border-t border-zinc-800 px-3 py-2 space-y-2">
              <span className="block text-xs font-medium text-zinc-400">Default Video Player</span>
              <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800">
                {(
                  [
                    { value: 'ask', label: 'Always Ask' },
                    { value: 'browser', label: 'Browser' },
                    { value: 'vlc', label: 'Player' },
                  ] as Array<{ value: PlaybackMode; label: string }>
                ).map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    onClick={() => setPlaybackMode(mode.value, true)}
                    className={`min-h-9.5 px-2 py-1.5 rounded-md text-xs font-medium cursor-pointer ${
                      playbackMode === mode.value
                        ? 'bg-zinc-100 text-zinc-950 font-semibold'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}
