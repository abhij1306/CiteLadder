import { useEffect } from 'react';

import { useSessionUser } from '@/lib/auth/session-guard';

export function ProductAnalytics() {
  const { id } = useSessionUser();
  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_AMPLITUDE_API_KEY) return;
    void import('@/lib/analytics/amplitude')
      .then(({ startProductAnalytics }) => startProductAnalytics(id))
      .catch(() => {});
  }, [id]);
  return null;
}
