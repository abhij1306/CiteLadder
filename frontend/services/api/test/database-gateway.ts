import net from 'node:net';

export async function databaseGateway() {
  const target = new URL(process.env.API_TEST_DATABASE_URL!);
  const sockets = new Set<net.Socket>();
  let dropping: string | null = null;
  let drops = 0;
  let droppedTotal = 0;
  const server = net.createServer((client) => {
    const backend = net.connect(Number(target.port || 5432), target.hostname);
    for (const socket of [client, backend]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        client.destroy();
        backend.destroy();
      });
    }
    client.on('data', (chunk) => {
      const dropped = dropping !== null && chunk.toString('latin1').includes(dropping);
      if (!dropped) {
        backend.write(chunk);
        return;
      }
      drops--;
      droppedTotal++;
      if (!drops) dropping = null;
      client.destroy();
    });
    backend.on('data', (chunk) => client.write(chunk));
  });
  const listen = (port = 0) =>
    new Promise<number>((resolve) => {
      server.listen(port, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
    });
  const port = await listen();
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  const stop = async () => {
    const closed = new Promise((resolve) => {
      server.close(resolve);
    });
    for (const socket of sockets) socket.destroy();
    await closed;
  };
  return {
    url: url.href,
    reset: () => {
      for (const socket of sockets) socket.resetAndDestroy();
    },
    drop: (text: string, times: number) => {
      dropping = text;
      drops = times;
      droppedTotal = 0;
    },
    dropped: () => droppedTotal,
    stop,
    start: () => listen(port),
  };
}
