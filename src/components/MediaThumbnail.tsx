import { useState } from 'react';
import { Film } from 'lucide-react';

interface MediaThumbnailProps {
  src: string;
  alt: string;
  title: string;
  className?: string;
}

export function MediaThumbnail({ src, alt, title, className = '' }: MediaThumbnailProps) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div
        className={`w-full h-full bg-gradient-to-br from-zinc-800 via-zinc-900 to-black flex flex-col items-center justify-center p-4 text-center ${className}`}
        aria-label={alt}
      >
        <Film className="w-7 h-7 text-zinc-500 mb-2" />
        <span className="text-xs font-medium text-zinc-300 line-clamp-2">{title}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`w-full h-full object-cover ${className}`}
      loading="lazy"
    />
  );
}
