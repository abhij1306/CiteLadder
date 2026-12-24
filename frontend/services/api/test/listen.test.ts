import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { expect, it, onTestFinished } from 'vitest';

import { listen } from '../src/http/listen.ts';

it('ends a request whose body never finishes arriving, and still answers a complete one', async () => {
  const server = listen(
    async (request) => new Response(await request.text()),
    { hostname: '127.0.0.1', port: 0 },
    { deadlines: { headersTimeout: 50, requestTimeout: 50, connectionsCheckingInterval: 10 } },
  );
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const whole = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'whole' });
  expect(await whole.text()).toBe('whole');

  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let received = '';
  socket.on('data', (chunk) => (received += String(chunk)));
  socket.write('POST / HTTP/1.1\r\nHost: api\r\nContent-Length: 10\r\n\r\npart');
  await once(socket, 'close');
  expect(received).not.toContain('200 OK');
});
