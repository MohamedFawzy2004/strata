import pg from 'pg';
import { PgState } from '@strata/kit';
import { buildApp, loadConfig, MIGRATIONS } from './app.ts';

const cfg = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 20, connectionTimeoutMillis: 2000 });
pool.on('error', () => undefined);
const state = new PgState(pool, MIGRATIONS, 7102);
const svc = await buildApp(cfg, pool, state);
svc.onClose(() => pool.end());
await svc.listen(cfg.port);
await state.migrateWithRetry(svc.app.log);
svc.startBackground();
