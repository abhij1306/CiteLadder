import { AsyncLocalStorage } from 'node:async_hooks';

type RequestLife = { closed: () => AbortSignal; startedAt: number | null };

const lives = new AsyncLocalStorage<RequestLife>();

export const withRequestLife = <T>(request: Request, run: () => T) =>
  lives.run({ closed: () => request.signal, startedAt: Date.now() }, run);

export const withLongRun = <T>(closed: AbortSignal, run: () => T) =>
  lives.run({ closed: () => closed, startedAt: null }, run);

export const requestLife = () => lives.getStore();
