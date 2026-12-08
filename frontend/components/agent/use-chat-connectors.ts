import { useState } from 'react';

export function useChatConnectors(key: string, initial: readonly string[]) {
  const [picked, setPicked] = useState<{ key: string; off: readonly string[] } | null>(null);
  const off = picked?.key === key ? picked.off : initial;
  return {
    off: [...off],
    picked: picked?.key === key,
    toggle: (id: string, on: boolean) => {
      const rest = off.filter((item) => item !== id);
      setPicked({ key, off: on ? rest : [...rest, id] });
    },
  };
}

export type ChatConnectors = ReturnType<typeof useChatConnectors>;
