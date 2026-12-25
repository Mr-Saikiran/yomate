import { loadConfig } from './config.js';
import { createChatServer } from './server.js';

const config = loadConfig();
const app = await createChatServer(config);

app.server.listen(config.port, config.host, () => {
  console.log(`Yomate chat is listening on http://${config.host}:${config.port}`);
  console.log(`Data folder: ${config.dataDir}`);
  if (config.publicOrigin) console.log(`Public origin: ${config.publicOrigin}`);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  await app.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
