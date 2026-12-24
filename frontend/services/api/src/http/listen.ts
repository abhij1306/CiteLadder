import { serve } from '@hono/node-server';

import { policy } from '../config.ts';

type Listener = Parameters<typeof serve>[0]['fetch'];

export function listen(
  fetch: Listener,
  address: { hostname: string; port: number },
  { deadlines = policy.api.receive_deadlines, ready }: ListenOptions = {},
) {
  return serve({ fetch, ...address, serverOptions: deadlines }, ready);
}

type ListenOptions = {
  deadlines?: typeof policy.api.receive_deadlines;
  ready?: Parameters<typeof serve>[1];
};
