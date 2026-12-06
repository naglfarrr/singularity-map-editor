// 发布包里的线上带团入口（打包成单个 online.cjs，不依赖仓库里的 node_modules）。
// 一个进程干两件事：发编辑器页面 + 转发 WebSocket。
import { networkInterfaces } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { startServer } from '../server/index';
import { mountAIGateway } from './ai-gateway.mjs';

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

async function main() {
  const here = dirname(resolve(process.argv[1]));
  const port = Number(argOf('port', process.env.PORT ?? 8787));
  const html = resolve(argOf('html', join(here, '奇点之后地图编辑器.html')));
  const assets = resolve(argOf('assets', here));
  const skipOpen = process.argv.includes('--no-open');

  // AI 网关只在本机地址上生效（网关自己会拒绝非 localhost 的 Host）。
  // 主持人页面用 127.0.0.1 打开，直连 AI 可用；玩家链接写死局域网地址，玩家照样能进。
  const aiHandlers = [];
  mountAIGateway({ use(fn) { aiHandlers.push(fn); } }, { token: randomBytes(32).toString('hex') });
  const beforeRequest = (req, res) => {
    const route = req.url?.split('?')[0] ?? '';
    if (route !== '/__ai' && route !== '/__ai-session' && route !== '/__ai-intent' && route !== '/__ai-index') return false;
    let i = 0;
    const next = () => {
      const fn = aiHandlers[i++];
      if (fn) fn(req, res, next);
      else { res.statusCode = 404; res.end(); }
    };
    next();
    return true;
  };
  const lan = Object.values(networkInterfaces()).flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);
  const lanOrigin = lan[0] ? `http://${lan[0]}:${port}` : null;
  // 主持人页在本机 127.0.0.1，玩家链接必须写局域网地址玩家才打得开。
  // 公网部署时用 PLAYER_ORIGIN=https://域名 覆盖，玩家链接才会带域名。
  const playerOrigin = process.env.PLAYER_ORIGIN || lanOrigin;
  const server = await startServer({
    port, host: '0.0.0.0', appHtmlPath: html, assetsDir: assets, beforeRequest,
    ...(playerOrigin ? { playerOrigin } : {}),
  });
  const host = `http://127.0.0.1:${server.port}`;

  console.log('');
  console.log(`  线上带团已启动。主持人用这个本机地址：${host}`);
  console.log('  主持人：浏览器打开本机地址 → 「线上房间」→ 开一个线上房间（这个页面直连 AI 可用）');
  if (lanOrigin) console.log(`  玩家  ：同一局域网的地址是 ${lanOrigin}；主持人在「线上房间」里发房间码或玩家链接`);
  console.log('  玩家凭房间码加入：打开玩家链接后选角色，或点「成为观众」。');
  console.log('  关掉：Ctrl+C');
  console.log('');

  if (!skipOpen) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', host] : [host];
    try { spawn(opener, args, { detached: true, stdio: 'ignore' }).unref(); } catch { /* 自己点链接也行 */ }
  }

  const stop = async () => { await server.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(`起不来：${e instanceof Error ? e.message : String(e)}`);
  console.error('端口被占用就换一个：node online.cjs --port 8788');
  process.exit(1);
});
