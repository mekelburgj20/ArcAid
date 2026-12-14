import { useState } from 'react';
import { Star } from 'lucide-react';

interface StarRatingProps {
  rating: number;
  onRate?: (rating: number) => void;
  size?: 'sm' | 'md';
}

export default function StarRating({ rating, onRate, size = 'sm' }: StarRatingProps) {
  const [hover, setHover] = useState(0);
  const interactive = !!onRate;
  const pixelSize = size === 'sm' ? 14 : 20;

  return (
    <div
      className={`inline-flex gap-0.5 ${interactive ? 'cursor-pointer' : ''}`}
      role={interactive ? 'group' : 'img'}
      aria-label={`Star rating, ${rating > 0 ? `${rating} of 5` : 'none yet'}`}
    >
      {[1, 2, 3, 4, 5].map(star => {
        const filled = star <= (hover || rating);
        const look = `inline-flex transition-colors ${filled ? 'text-neon-amber' : 'text-border'}`;
        const icon = <Star size={pixelSize} fill={filled ? 'currentColor' : 'none'} />;
        if (!interactive) return <span key={star} className={look}>{icon}</span>;
        return (
          <button
            key={star}
            type="button"
            className={`${look} cursor-pointer hover:scale-110`}
            onClick={() => onRate(star)}
            onMouseEnter={() => setHover(star)}
            onMouseLeave={() => setHover(0)}
            aria-label={`Rate ${star} star${star === 1 ? '' : 's'}`}
          >
            {icon}
          </button>
        );
      })}
    </div>
  );
}
