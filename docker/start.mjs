// Runs the API and the web server in one container, for single-service hosts (Render free tier).
// The web server is public on $PORT and proxies /api/* to the API on 127.0.0.1:4000.
// If either process exits, the container exits so the platform restarts it.
import { spawn } from 'node:child_process';

const port = process.env.PORT ?? '3000';
const children = [
  spawn('node', ['dist/index.js'], { cwd: new URL('./api', import.meta.url).pathname, stdio: 'inherit', env: { ...process.env, PORT: '4000' } }),
  spawn('node', ['apps/web/server.js'], { cwd: new URL('./web', import.meta.url).pathname, stdio: 'inherit', env: { ...process.env, PORT: port, HOSTNAME: '0.0.0.0' } }),
];

let exiting = false;
const stop = (code) => {
  if (exiting) return;
  exiting = true;
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 8000).unref();
};
for (const c of children) c.on('exit', (code) => stop(code ?? 1));
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
