import { useCallback, useState } from 'react';

export function toggledKeys(keys: readonly string[], key: string): readonly string[] {
  return keys.includes(key) ? keys.filter((open) => open !== key) : [...keys, key];
}

export function useOpenRows() {
  const [keys, setKeys] = useState<readonly string[]>([]);
  const isOpen = (key: string) => keys.includes(key);
  const toggle = useCallback((key: string) => setKeys((open) => toggledKeys(open, key)), []);
  return { isOpen, toggle };
}
