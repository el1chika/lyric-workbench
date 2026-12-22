import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const children = new Set();
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
}

function launch(name, args) {
  const child = spawn(process.execPath, args, { cwd, stdio: 'inherit' });
  children.add(child);
  child.on('exit', (code, signal) => {
    children.delete(child);
    stop(code ?? (128 + (constants.signals[signal] || 0)));
    if (code && !process.exitCode) process.exitCode = code;
  });
  child.on('error', (err) => {
    console.error(`[${name}] ${err.message}`);
    if (!child.pid) children.delete(child);
    stop(1);
    if (!process.exitCode) process.exitCode = 1;
  });
}

launch('server', ['server/index.js']);
launch('vite', ['node_modules/vite/bin/vite.js', '--configLoader', 'runner']);
process.on('SIGINT', () => stop(130));
process.on('SIGTERM', () => stop(143));
