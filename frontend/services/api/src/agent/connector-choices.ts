import { z } from 'zod';
import type { Chat } from './contracts.ts';

type ConnectorsOff = Pick<Chat, 'connectors_off'>;
const EVERYONE = '';

function memberChoices(chat: ConnectorsOff): Map<string, Set<string>> {
  const choices = new Map([[EVERYONE, new Set<string>()]]);
  const unmarked: string[] = [];
  for (const entry of z.array(z.string()).parse(chat.connectors_off)) {
    const at = entry.indexOf(':');
    if (at < 0) unmarked.push(entry);
    else {
      const member = entry.slice(0, at);
      const off = choices.get(member) ?? new Set<string>();
      if (at + 1 < entry.length) off.add(entry.slice(at + 1));
      choices.set(member, off);
    }
  }
  const attributed = new Set([...choices.values()].flatMap((off) => [...off]));
  for (const id of unmarked)
    if (!attributed.has(id)) for (const off of choices.values()) off.add(id);
  return choices;
}

export function chatConnectorsOff(chat: ConnectorsOff, userId: string): string[] {
  const choices = memberChoices(chat);
  return [...(choices.get(userId) ?? choices.get(EVERYONE) ?? [])];
}

export function memberConnectorsOff(
  chat: ConnectorsOff,
  { userId, off }: { userId: string; off: string[] },
): string {
  const choices = memberChoices(chat).set(userId, new Set(off));
  const offForAnyone = new Set([...choices.values()].flatMap((ids) => [...ids]));
  const marked = [...choices].flatMap(([member, ids]) => [
    ...(ids.size > 0 || member === EVERYONE ? [] : [`${member}:`]),
    ...[...ids].map((id) => `${member}:${id}`),
  ]);
  return JSON.stringify([...offForAnyone, ...marked]);
}
