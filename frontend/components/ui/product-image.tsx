import { useState } from 'react';

import { cn } from '@/lib/utils';

export const IMAGE_BOX = {
  tile: 'size-20',
  row: 'size-8',
  record: 'size-20 rail:size-36',
} as const;

export function ProductImage({
  src,
  size = 'tile',
}: Readonly<{ src: string; size?: keyof typeof IMAGE_BOX }>) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <span className={cn('bg-well rounded-control block shrink-0 overflow-hidden', IMAGE_BOX[size])}>
      <img
        src={src.replace(/^http:\/\//iu, 'https://')}
        alt=""
        loading="lazy"
        data-product-photo=""
        className="image-edge block size-full object-contain"
        onError={() => setFailed(true)}
      />
    </span>
  );
}
