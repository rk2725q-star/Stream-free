import { useCallback, useEffect, useState } from 'react';
import { Toaster } from 'sonner';
import { AuthModal } from './components/AuthModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Navbar } from './components/Navbar';
import { PlayerChoiceModal } from './components/PlayerChoiceModal';
import { AuthProvider } from './context/AuthContext';
import { CatalogProvider, useCatalog } from './context/CatalogContext';
import { PlaybackProvider } from './context/PlaybackContext';
import { AdminDashboardPage } from './pages/AdminDashboardPage';
import { AdminSecretPage } from './pages/AdminSecretPage';
import { FileSharePage } from './pages/FileSharePage';
import { HomePage } from './pages/HomePage';
import { MyListPage } from './pages/MyListPage';
import { MyStoragePage } from './pages/MyStoragePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { PublicFileViewerPage } from './pages/PublicFileViewerPage';
import { SearchPage } from './pages/SearchPage';
import { TvConnectPage } from './pages/TvConnectPage';
import { WatchPage } from './pages/WatchPage';

function StreamVaultRouter() {
  const { ensureCatalogLoaded } = useCatalog();
  const [locationState, setLocationState] = useState(() => ({
    pathname: window.location.pathname,
    search: window.location.search,
  }));

  useEffect(() => {
    if (!locationState.pathname.startsWith('/f/')) {
      ensureCatalogLoaded();
    }
  }, [ensureCatalogLoaded, locationState.pathname]);

  useEffect(() => {
    const onPopState = () => {
      setLocationState({
        pathname: window.location.pathname,
        search: window.location.search,
      });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: string) => {
    const url = new URL(to, window.location.origin);
    window.history.pushState({}, '', url.pathname + url.search);
    setLocationState({
      pathname: url.pathname,
      search: url.search,
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const { pathname, search } = locationState;
  const isAdminRoute = pathname === '/admin-secret' || pathname.startsWith('/admin/');

  let pageView: React.ReactNode;
  if (pathname === '/') {
    pageView = <HomePage onNavigate={navigate} />;
  } else if (pathname === '/search') {
    pageView = <SearchPage queryString={search} onNavigate={navigate} />;
  } else if (pathname === '/my-list') {
    pageView = <MyListPage onNavigate={navigate} />;
  } else if (pathname === '/my-storage') {
    pageView = <MyStoragePage onNavigate={navigate} />;
  } else if (pathname === '/file-links') {
    pageView = <FileSharePage onNavigate={navigate} />;
  } else if (pathname.startsWith('/f/')) {
    const fileCode = decodeURIComponent(pathname.slice('/f/'.length).split('/')[0] || '');
    pageView = <PublicFileViewerPage code={fileCode} onNavigate={navigate} />;
  } else if (pathname === '/tv') {
    pageView = <TvConnectPage queryString={search} onNavigate={navigate} />;
  } else if (pathname.startsWith('/watch/')) {
    const contentId = decodeURIComponent(pathname.slice('/watch/'.length));
    pageView = <WatchPage contentId={contentId} queryString={search} onNavigate={navigate} />;
  } else if (pathname === '/admin-secret') {
    pageView = <AdminSecretPage onNavigate={navigate} />;
  } else if (pathname === '/admin/dashboard') {
    pageView = <AdminDashboardPage onNavigate={navigate} />;
  } else {
    pageView = <NotFoundPage onNavigate={navigate} />;
  }

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col">
      {!isAdminRoute && <Navbar currentPath={pathname + search} onNavigate={navigate} />}
      <div className="flex-1">{pageView}</div>
      {!isAdminRoute && (
        <footer className="border-t border-zinc-900 py-8 px-4 sm:px-6 lg:px-10 text-xs text-zinc-500">
          <div className="max-w-[1440px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-4">
            <p className="font-display font-semibold text-zinc-300">StreamVault</p>
            <p>Adaptive HLS &amp; Cinema Streaming Platform</p>
          </div>
        </footer>
      )}
      <AuthModal onNavigate={navigate} />
      <PlayerChoiceModal />
      <Toaster theme="dark" position="bottom-right" richColors />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <CatalogProvider>
          <PlaybackProvider>
            <StreamVaultRouter />
          </PlaybackProvider>
        </CatalogProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
