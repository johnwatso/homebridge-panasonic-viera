import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

/** Sends wake-on-LAN packets to every local network, and straight to the TV. */
export async function wake(mac: string, host: string, rounds = 3): Promise<void> {
  const address = Buffer.from(mac.replace(/[^\da-f]/gi, ''), 'hex');
  if (address.length !== 6) {
    throw new Error(`"${mac}" isn't a MAC address`);
  }
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(address)]);
  const targets = [...broadcastAddresses(), '255.255.255.255', host];
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.setBroadcast(true);
        resolve();
      });
    });
    for (let round = 0; round < rounds; round++) {
      // A network that can't be reached mustn't stop the others.
      await Promise.all(targets.map(target => new Promise<void>(resolve => socket.send(packet, 9, target, () => resolve()))));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    socket.close();
  }
}

function broadcastAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal)
    .map(item => {
      const mask = item.netmask.split('.').map(Number);
      return item.address.split('.').map((part, i) => Number(part) | (~mask[i] & 0xff)).join('.');
    });
}
