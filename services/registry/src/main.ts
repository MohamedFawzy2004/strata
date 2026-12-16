import pg from 'pg';
import { PgState, pgPoolOptions } from '@strata/kit';
import { buildApp, loadConfig, MIGRATIONS } from './app.ts';

const cfg = loadConfig(process.env);
const pool = new pg.Pool(pgPoolOptions(cfg.databaseUrl, process.env, 10));
pool.on('error', () => undefined);
const state = new PgState(pool, MIGRATIONS, 7104);
const svc = await buildApp(cfg, pool, state);
svc.onClose(() => pool.end());
await svc.listen(cfg.port);
await state.migrateWithRetry(svc.app.log);
svc.startBackground();
