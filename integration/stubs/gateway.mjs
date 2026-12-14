/**
 * The only container with a foot outside the internal network: it forwards TCP from ports compose publishes on
 * 127.0.0.1 to services inside, so the test runner on this machine can reach them while the hub, Postgres and the
 * stubs have no route out. FORWARD lists listen-port:service:port triples, comma-separated. It opens no connection
 * of its own beyond those services.
 */
import { createServer, connect } from 'node:net';

for (const spec of (process.env.FORWARD ?? '').split(',').filter(Boolean)) {
  const [listen, host, port] = spec.split(':');
  createServer((inbound) => {
    const outbound = connect(Number(port), host);
    inbound.pipe(outbound).pipe(inbound);
    const close = () => { inbound.destroy(); outbound.destroy(); };
    inbound.on('error', close);
    outbound.on('error', close);
  }).listen(Number(listen), '0.0.0.0');
}
process.stdout.write('gateway ready\n');
process.on('SIGTERM', () => process.exit(0));
