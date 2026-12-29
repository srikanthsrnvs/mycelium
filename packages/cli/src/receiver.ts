import { MyceliumApiError } from '@mycelium/sdk';

// A desktop host can start before Wi-Fi or DNS is ready. Only retry the
// read-only initial connection. The SDK handles reconnects after startup.
export async function startReceiver<T>(connect: () => Promise<T>, log: (line: string) => void): Promise<T> {
  let delay = 1_000;
  for (;;) {
    try {
      return await connect();
    } catch (error) {
      const temporary = error instanceof MyceliumApiError
        ? error.status === 408 || error.status === 429 || error.status >= 500
        : error instanceof TypeError && error.message === 'fetch failed';
      if (!temporary) throw error;
      if (delay === 1_000) log('Mycelium is unreachable. Retrying in the background.');
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }
}
