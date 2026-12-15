import { useState } from 'react';

import { cn } from '@/lib/utils';

const IMAGE_BOX = { tile: 'size-20', row: 'size-8' } as const;

export function ProductImage({
  src,
  size = 'tile',
}: Readonly<{ src: string; size?: keyof typeof IMAGE_BOX }>) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <span
      className={cn(
        'bg-well rounded-control grid shrink-0 place-items-center overflow-hidden',
        IMAGE_BOX[size],
      )}
    >
      <img
        src={src.replace(/^http:\/\//iu, 'https://')}
        alt=""
        loading="lazy"
        data-product-photo=""
        className="image-edge size-full object-contain"
        onError={() => setFailed(true)}
      />
    </span>
  );
}
