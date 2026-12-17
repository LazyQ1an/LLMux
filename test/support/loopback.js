import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// On hosts with a low ephemeral range, port 0 can pick a port blocked by fetch.
export async function listen(server) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      server.listen(attempt ? randomInt(49152, 65536) : 0, '127.0.0.1');
      await once(server, 'listening');
    } catch (error) {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') continue;
      throw error;
    }
    const { port } = server.address();
    if (port > 10080) return 'http://127.0.0.1:' + port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error('No free loopback port for test server');
}
