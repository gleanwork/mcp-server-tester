#!/usr/bin/env node
/**
 * A Docker CLI for tests of the `docker` environment (MST_DOCKER). Each
 * container is a directory under FAKE_DOCKER_ROOT, with the image's paths
 * (/run/mst, /home/mst) inside it; `exec mst collect` runs MST's CLI from
 * source. Every call is appended to FAKE_DOCKER_ROOT/calls.jsonl.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.FAKE_DOCKER_ROOT;
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CLI = path.join(REPO, 'src/cli/index.ts');
let args = process.argv.slice(2);
let context;
if (args[0] === '--context') {
  context = args[1];
  args = args.slice(2);
}
fs.appendFileSync(
  path.join(ROOT, 'calls.jsonl'),
  `${JSON.stringify({ context, args })}\n`
);
// FAKE_DOCKER_UNREACHABLE=1: a daemon out of reach, as when the socket
// forwarded to it is gone.
if (process.env.FAKE_DOCKER_UNREACHABLE)
  fail(
    'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'
  );

const containerRoot = (name) => path.join(ROOT, 'containers', name);
/** A container path, on this machine. */
const inside = (name, value) =>
  value.replace(
    /(^|[\s'"=])(\/run\/mst|\/home\/mst)/g,
    `$1${containerRoot(name)}$2`
  );

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Any absolute container path, on this machine. */
const at = (name, value) => path.join(containerRoot(name), value);

/**
 * `find <dir> -mindepth 1 -cnewer <marker> ( -type f ! -name *.tmp -o -type d
 * -empty ) -print -exec cp -pr --parents -t <stage> {} +`, run in `workDir`:
 * the docker channel staging what changed since its last copy.
 * FAKE_DOCKER_STAGE_FAIL=1: the staging fails.
 */
function stageChanged(name, workDir, argv) {
  if (process.env.FAKE_DOCKER_STAGE_FAIL) fail('find: staging failed');
  const base = argv[1];
  const since = fs.statSync(
    at(name, argv[argv.indexOf('-cnewer') + 1])
  ).mtimeMs;
  const stage = at(name, argv[argv.indexOf('-t') + 1]);
  const from = path.join(at(name, workDir), base);
  if (!fs.existsSync(from)) fail(`find: '${base}': No such file or directory`);
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(from, relative))) {
      const inner = path.join(relative, entry);
      const source = path.join(from, inner);
      const stat = fs.lstatSync(source);
      const changed = stat.ctimeMs > since;
      const target = path.join(stage, base, inner);
      if (stat.isDirectory()) {
        if (changed && fs.readdirSync(source).length === 0) {
          fs.mkdirSync(target, { recursive: true });
          process.stdout.write(`${path.join(base, inner)}\n`);
        }
        walk(inner);
      } else if (stat.isFile() && changed && !entry.endsWith('.tmp')) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.cpSync(source, target, { preserveTimestamps: true });
        process.stdout.write(`${path.join(base, inner)}\n`);
      }
    }
  };
  walk('');
}

/** FAKE_DOCKER_OOM: containers out of memory, comma-separated, or `*`. */
const outOfMemory = (name) => {
  const names = (process.env.FAKE_DOCKER_OOM ?? '').split(',');
  return names.includes('*') || names.includes(name);
};

const [command, ...rest] = args;
if (command === 'image') {
  process.stdout.write('sha256:fake-image\n');
} else if (command === 'info') {
  // `info --format '{{.MemTotal}} {{.NCPU}}'`: the context's size, as the
  // test sets it (FAKE_DOCKER_INFO, `<bytes> <cpus>`), or 8 GiB and 4 CPUs.
  // FAKE_DOCKER_INFO=fail: a daemon that doesn't answer.
  const info = process.env.FAKE_DOCKER_INFO ?? `${8 * 1024 ** 3} 4`;
  if (info === 'fail') fail('Cannot connect to the Docker daemon');
  process.stdout.write(`${info}\n`);
} else if (command === 'inspect') {
  // `inspect --format '{{.State.OOMKilled}}' <name>`.
  const name = rest.at(-1);
  if (!fs.existsSync(containerRoot(name))) fail(`No such container: ${name}`);
  process.stdout.write(`${outOfMemory(name)}\n`);
} else if (command === 'build') {
  // Let packaging tests inspect the actual tarballs before setup cleans up.
  if (process.env.FAKE_DOCKER_BUILD_CAPTURE)
    fs.cpSync(rest.at(-1), process.env.FAKE_DOCKER_BUILD_CAPTURE, {
      recursive: true,
    });
  if (process.env.FAKE_DOCKER_BUILD_ERROR) {
    process.stderr.write(
      `#12 [5/9] RUN npm install\n${process.env.FAKE_DOCKER_BUILD_ERROR}\n`
    );
    process.exit(1);
  }
  // What the image would install: the plugin packages in the context.
  const plugins = path.join(rest.at(-1), 'plugins');
  fs.appendFileSync(
    path.join(ROOT, 'builds.jsonl'),
    `${JSON.stringify({
      context,
      tag: rest[rest.indexOf('--tag') + 1],
      plugins: fs.existsSync(plugins) ? fs.readdirSync(plugins).sort() : null,
      // Which of MST's images: only ChatGPT's is recorded, so Cowork's builds read as before.
      ...(/ChatGPT/.test(
        fs.readFileSync(path.join(rest.at(-1), 'Dockerfile'), 'utf8')
      )
        ? { desktop: 'chatgpt' }
        : {}),
    })}\n`
  );
} else if (command === 'run') {
  const name = rest[rest.indexOf('--name') + 1];
  const root = containerRoot(name);
  for (const dir of ['run/mst/session', 'run/mst/tokens', 'home/mst'])
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'run-args.json'), JSON.stringify(rest));
  // The desktop comes up at once, unless the test says otherwise.
  fs.writeFileSync(
    path.join(
      root,
      'run/mst/session',
      process.env.FAKE_DOCKER_DESKTOP ?? 'ready'
    ),
    ''
  );
  fs.writeFileSync(
    path.join(root, 'run/mst/session/restart.log'),
    'the desktop failed\n'
  );
  process.stdout.write(`${name}-id\n`);
} else if (command === 'ps') {
  // `ps --all --filter label=mst.run --format '{{.Names}}\t<owner host>\t<owner pid>'`
  const label = (labels, name) =>
    labels
      .find((value) => value.startsWith(`${name}=`))
      ?.slice(name.length + 1) ?? '';
  const dir = path.join(ROOT, 'containers');
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const runArgs = JSON.parse(
      fs.readFileSync(path.join(containerRoot(name), 'run-args.json'), 'utf8')
    );
    const labels = runArgs.flatMap((value, i) =>
      runArgs[i - 1] === '--label' ? [value] : []
    );
    if (!label(labels, 'mst.run')) continue;
    process.stdout.write(
      `${name}\t${label(labels, 'mst.owner.host')}\t${label(labels, 'mst.owner.pid')}\n`
    );
  }
} else if (command === 'rename') {
  const [from, to] = rest;
  if (!fs.existsSync(containerRoot(from))) fail(`No such container: ${from}`);
  fs.renameSync(containerRoot(from), containerRoot(to));
} else if (command === 'stop') {
  if (process.env.FAKE_DOCKER_STOP_ERROR)
    fail('Docker could not stop the container');
  const root = containerRoot(rest.at(-1));
  fs.writeFileSync(path.join(root, 'stopped'), '');
} else if (command === 'rm') {
  if (process.env.FAKE_DOCKER_REMOVE_ERROR)
    fail('Docker could not remove the container');
  fs.rmSync(containerRoot(rest.at(-1)), { recursive: true, force: true });
} else if (command === 'logs') {
  // Nothing logged.
} else if (command === 'cp') {
  const [from, to] = rest;
  // FAKE_DOCKER_CP_HANG: a copy out of a container never returns, as over a
  // tunnel whose far side died but which still accepts connections.
  if (process.env.FAKE_DOCKER_CP_HANG && /^[^/:]+:/.test(from)) {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  const inContainer = (value) => /^([^/:]+):(.*)$/.exec(value);
  for (const value of [from, to]) {
    const match = inContainer(value);
    if (match && !fs.existsSync(containerRoot(match[1])))
      fail(`Error response from daemon: No such container: ${match[1]}`);
  }
  const resolve = (value) => {
    const match = inContainer(value);
    return match ? path.join(containerRoot(match[1]), match[2]) : value;
  };
  const source = resolve(from).replace(/\/\.$/, '');
  // FAKE_DOCKER_GET_FAIL=1: copies out of a container fail.
  if (process.env.FAKE_DOCKER_GET_FAIL && from.includes(':'))
    fail('Error response from daemon: the connection dropped');
  // Docker's own messages: a path the container doesn't have, or a local one.
  if (!fs.existsSync(source)) {
    const match = inContainer(from);
    fail(
      match
        ? `Error response from daemon: Could not find the file ${match[2].replace(/\/\.$/, '')} in container ${match[1]}`
        : `lstat ${source}: no such file or directory`
    );
  }
  fs.cpSync(source, resolve(to), { recursive: true });
} else if (command === 'exec') {
  // FAKE_DOCKER_EXEC_HANG: a command in a container never returns, as over a
  // tunnel whose far side died but which still accepts connections.
  if (process.env.FAKE_DOCKER_EXEC_HANG) {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  let index = 0;
  let workDir = '/';
  while (rest[index]?.startsWith('-')) {
    if (rest[index] === '-w') workDir = rest[index + 1];
    index += ['-i'].includes(rest[index]) ? 1 : 2;
  }
  const name = rest[index];
  const argv = rest.slice(index + 1);
  if (!fs.existsSync(containerRoot(name))) fail(`No such container: ${name}`);
  // FAKE_DOCKER_TOKEN_DENIALS=N: the first N token writes are denied, as on a
  // container whose entrypoint hasn't yet given /run/mst to the desktop user.
  const denials = Number(process.env.FAKE_DOCKER_TOKEN_DENIALS ?? 0);
  if (denials && argv.join(' ').includes('/run/mst/inference-token')) {
    const counter = path.join(containerRoot(name), 'token-denials');
    const denied = fs.existsSync(counter)
      ? Number(fs.readFileSync(counter, 'utf8'))
      : 0;
    if (denied < denials) {
      fs.writeFileSync(counter, String(denied + 1));
      process.stderr.write(
        'sh: 1: cannot create /run/mst/inference-token.new: Permission denied\n'
      );
      process.exit(2);
    }
  }
  if (argv[0] === 'mst' && outOfMemory(name)) {
    // The kernel killed the worker: out of the container's memory.
    process.stderr.write('Killed\n');
    process.exit(137);
  } else if (argv[0] === 'mst') {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        CLI,
        ...argv.slice(1).map((value) => inside(name, value)),
      ],
      {
        cwd: REPO,
        stdio: 'inherit',
        env: {
          ...process.env,
          MST_TOKENS_DIR: path.join(containerRoot(name), 'run/mst/tokens'),
          // What the worker leaves in the container goes with it.
          HOME: path.join(containerRoot(name), 'home/mst'),
          // The image's plugin packages (MST_PLUGIN_DIR in the image).
          ...(process.env.FAKE_DOCKER_PLUGIN_DIR
            ? { MST_PLUGIN_DIR: process.env.FAKE_DOCKER_PLUGIN_DIR }
            : {}),
        },
      }
    );
    child.on('close', (code) => process.exit(code ?? 1));
  } else if (
    ['chown', 'pkill', '/opt/mst/bin/desktop-session'].includes(argv[0])
  ) {
    // Ownership and processes aren't modelled.
  } else if (argv[0] === 'mkdir' && argv[1] === '-p') {
    fs.mkdirSync(at(name, argv[2]), { recursive: true });
  } else if (argv[0] === 'touch' && argv[1] === '-d') {
    // `touch -d '1 second ago' <marker>`, the only date the channel uses.
    if (argv[2] !== '1 second ago') fail(`touch: invalid date '${argv[2]}'`);
    const marker = at(name, argv[3]);
    fs.writeFileSync(marker, '');
    const time = (Date.now() - 1000) / 1000;
    fs.utimesSync(marker, time, time);
  } else if (argv[0] === 'find' && argv.includes('-delete')) {
    // `find <dir> -mindepth 1 -delete`: what's in it, not the directory.
    const dir = at(name, argv[1]);
    if (!fs.existsSync(dir)) fail(`find: '${argv[1]}': No such file`);
    for (const entry of fs.readdirSync(dir))
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  } else if (argv[0] === 'find' && argv.includes('-cnewer')) {
    stageChanged(name, workDir, argv);
  } else if (argv[0] === 'install' && argv[1] === '-d') {
    // `install -d [-o u -g g -m mode] dir`: the directory, without ownership.
    fs.mkdirSync(inside(name, argv.at(-1)), { recursive: true });
  } else {
    const result = spawnSync(
      argv[0],
      argv.slice(1).map((value) => inside(name, value)),
      { stdio: ['inherit', 'inherit', 'inherit'] }
    );
    process.exit(result.status ?? 1);
  }
} else {
  fail(`fake docker: unsupported command ${command}`);
}
