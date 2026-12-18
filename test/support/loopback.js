import { randomInt } from 'node:crypto';
import { once } from 'node:events';

// Closing and reopening a low-numbered port would trigger app shutdown hooks.
// Pick a high port up front and retry only on a bind conflict.
export async function listen(server) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      server.listen(randomInt(49152, 65536), '127.0.0.1');
      await once(server, 'listening');
    } catch (error) {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') continue;
      throw error;
    }
    return 'http://127.0.0.1:' + server.address().port;
  }
  throw new Error('No free loopback port for test server');
}
