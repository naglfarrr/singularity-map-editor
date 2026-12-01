// 生产入口：只负责读环境变量、启动 relay、处理优雅退出。
// 开发时仍由 scripts/serve.mjs 打包并调用 startServer()。
import { startServer } from './index';

const int = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

async function main(): Promise<void> {
  const port = int(process.env.PORT, 8787);
  const host = process.env.HOST ?? '0.0.0.0';
  const playerOrigin = process.env.PLAYER_ORIGIN ?? '';
  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!playerOrigin || allowedOrigins.length === 0) {
    throw new Error('FATAL: PLAYER_ORIGIN / ALLOWED_ORIGINS required in production');
  }

  const server = await startServer({
    port,
    host,
    playerOrigin,
    allowedOrigins,
    maxConnections: int(process.env.MAX_CONNECTIONS, 200),
    maxRooms: int(process.env.MAX_ROOMS, 200),
    maxMessageBytes: int(process.env.MAX_MESSAGE_BYTES, 8 * 1024 * 1024),
  });

  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    const fallback = setTimeout(() => process.exit(1), 10_000);
    fallback.unref();
    try {
      await server.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
