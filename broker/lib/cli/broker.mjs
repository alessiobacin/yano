import { home } from '../vault.mjs';
import { startBroker } from '../broker/server.mjs';
import { passphrase } from './prompt.mjs';

/** Demone: unico processo che tocca la cassaforte e il browser. */
export async function cmdBroker(flags) {
  const pass = await passphrase();
  const port = Number(flags.port ?? process.env.YSECRET_PORT ?? 3200);
  const broker = await startBroker({
    home: home(),
    passphrase: pass,
    port,
    tcp: !flags['no-tcp'],
    socketPath: flags['no-socket'] ? null : undefined,
  });
  const where = [broker.port ? `127.0.0.1:${broker.port}` : null, broker.socketPath].filter(Boolean).join(' e ');
  process.stdout.write(`broker attivo su ${where}\nmotore browser: ${broker.engine}\nregistro: ${home()}/audit.log\n`);
  await new Promise((resolve) => {
    const stop = async () => {
      await broker.close();
      resolve(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
}
