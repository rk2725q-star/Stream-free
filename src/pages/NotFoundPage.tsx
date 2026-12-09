interface NotFoundPageProps {
  onNavigate: (path: string) => void;
}

export function NotFoundPage({ onNavigate }: NotFoundPageProps) {
  return (
    <main className="min-h-[80vh] flex flex-col items-center justify-center px-6 pt-24 text-center space-y-4">
      <p className="font-mono-tabular text-sm font-semibold text-[#E50914]">404</p>
      <h1 className="font-display text-3xl sm:text-4xl font-bold text-white">Page Not Found</h1>
      <p className="text-sm text-zinc-400 max-w-md">
        The stream or route you requested does not exist in StreamVault.
      </p>
      <button
        type="button"
        onClick={() => onNavigate('/')}
        className="mt-2 px-5 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold cursor-pointer"
      >
        Back to Home
      </button>
    </main>
  );
}
