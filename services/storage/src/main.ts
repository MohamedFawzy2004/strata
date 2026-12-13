import { buildApp, loadConfig } from './app.ts';

const cfg = loadConfig(process.env);
const node = await buildApp(cfg);
await node.listen(cfg.port);
node.startBackground();
