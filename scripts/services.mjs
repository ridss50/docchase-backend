// Starts the portable PostgreSQL and Mailpit copies that setup.ps1 can place in .tools/.
// If something already listens on a port (for example a normal PostgreSQL install), it is left alone and used as is.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tools = path.join(root, '.tools');
const exe = process.platform === 'win32' ? '.exe' : '';
const pgBin = (name) => path.join(tools, 'pgsql', 'bin', name + exe);
const pgData = path.join(tools, 'pgdata');
const mailpit = path.join(tools, 'mailpit', 'mailpit' + exe);
const mailpitPid = path.join(tools, 'mailpit.pid');

const listening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(800);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    for (const event of ['error', 'timeout']) socket.once(event, () => { socket.destroy(); resolve(false); });
  });
const waitFor = async (port, name) => {
  for (let i = 0; i < 60; i++) {
    if (await listening(port)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${name} did not start listening on port ${port}`);
};

/**
 * Starts a background program. On Windows it gets its own hidden console, so pressing Ctrl+C in a terminal
 * (for example to stop "pnpm dev") can never reach the database. Returns the process id when it is known.
 */
function launch(file, args) {
  if (process.platform !== 'win32') {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
  }
  const quote = (v) => `'${v.replaceAll("'", "''")}'`;
  const list = args.map((a) => quote(/\s/.test(a) ? `"${a}"` : a)).join(',');
  const command = `(Start-Process -WindowStyle Hidden -PassThru -FilePath ${quote(file)} -ArgumentList ${list}).Id`;
  // The id goes through a file: the background program would keep an output pipe open and block this script.
  const out = path.join(tools, 'launch.pid');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${command} | Out-File -Encoding ascii ${quote(out)}`], { stdio: 'ignore', windowsHide: true });
  const pid = Number(fs.readFileSync(out, 'utf8').trim());
  fs.rmSync(out);
  return pid;
}

async function startPostgres() {
  if (await listening(5432)) return console.log('PostgreSQL  already running on localhost:5432');
  if (!fs.existsSync(pgBin('pg_ctl'))) {
    throw new Error('PostgreSQL is not running on localhost:5432 and no portable copy was found.\n  Fix: start your PostgreSQL service, or run  pnpm setup:local -PortableTools');
  }
  if (!fs.existsSync(path.join(pgData, 'PG_VERSION'))) {
    const pw = path.join(tools, 'pw.txt');
    fs.writeFileSync(pw, 'postgres');
    execFileSync(pgBin('initdb'), ['-D', pgData, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8', '--locale=C'], { stdio: 'ignore' });
    fs.rmSync(pw);
    fs.appendFileSync(path.join(pgData, 'postgresql.conf'), "\nlisten_addresses = 'localhost'\nport = 5432\ntimezone = 'UTC'\nshared_buffers = 128MB\n");
  }
  launch(pgBin('pg_ctl'), ['-D', pgData, '-l', path.join(tools, 'postgres.log'), 'start']);
  await waitFor(5432, 'PostgreSQL');
  console.log('PostgreSQL  started on localhost:5432 (portable)');
}

async function startMailpit() {
  if (await listening(1025)) return console.log('Mailpit     already running on localhost:1025');
  if (!fs.existsSync(mailpit)) {
    throw new Error('Mailpit is not running on localhost:1025 and no portable copy was found.\n  Fix: start mailpit.exe, or run  pnpm setup:local -PortableTools');
  }
  const pid = launch(mailpit, ['--listen', '127.0.0.1:8025', '--smtp', '127.0.0.1:1025', '--database', path.join(tools, 'mailpit.db')]);
  fs.writeFileSync(mailpitPid, String(pid));
  await waitFor(1025, 'Mailpit');
  console.log('Mailpit     started: http://localhost:8025');
}

const command = process.argv[2] ?? 'start';
try {
  if (command === 'start') {
    await startPostgres();
    await startMailpit();
  } else if (command === 'stop') {
    if (fs.existsSync(path.join(pgData, 'postmaster.pid')) && (await listening(5432))) execFileSync(pgBin('pg_ctl'), ['-D', pgData, '-m', 'fast', 'stop'], { stdio: 'inherit' });
    if (fs.existsSync(mailpitPid)) {
      try { process.kill(Number(fs.readFileSync(mailpitPid, 'utf8'))); } catch { /* already gone */ }
      fs.rmSync(mailpitPid);
    }
    console.log('Portable services stopped.');
  } else {
    console.log(`PostgreSQL  localhost:5432  ${(await listening(5432)) ? 'up' : 'down'}`);
    console.log(`Mailpit     localhost:1025  ${(await listening(1025)) ? 'up' : 'down'}`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
