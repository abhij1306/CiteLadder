import { useEffect } from 'react';

import { startProductAnalytics } from '@/lib/analytics/amplitude';
import { useSessionUser } from '@/lib/auth/session-guard';

export function ProductAnalytics() {
  const { id } = useSessionUser();
  useEffect(() => startProductAnalytics(id), [id]);
  return null;
}
