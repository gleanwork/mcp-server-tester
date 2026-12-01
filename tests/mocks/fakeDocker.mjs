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
  if (
    process.env.FAKE_DOCKER_DROP_RESULTS &&
    /^[^/:]+:.*\/results\/\.$/.test(from)
  ) {
    fs.rmSync(to, { recursive: true, force: true });
    fail('The worker results could not be copied.');
  }
  const resolve = (value) => {
    const match = /^([^/:]+):(.*)$/.exec(value);
    return match ? path.join(containerRoot(match[1]), match[2]) : value;
  };
  const source = resolve(from).replace(/\/\.$/, '');
  if (!fs.existsSync(source)) fail(`no such path: ${from}`);
  fs.cpSync(source, resolve(to), { recursive: true });
} else if (command === 'exec') {
  let index = 0;
  while (rest[index]?.startsWith('-'))
    index += ['-i'].includes(rest[index]) ? 1 : 2;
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
  const startup = process.env.FAKE_DOCKER_COWORK_STARTUP_FAILURE;
  if (
    argv[0] === 'mst' &&
    argv[1] === 'collect' &&
    startup &&
    (!name.endsWith('-retry') || startup === 'always')
  ) {
    const { mst, batches } = JSON.parse(
      fs.readFileSync(
        path.join(
          inside(name, argv[argv.indexOf('--bundle') + 1]),
          'bundle.json'
        ),
        'utf8'
      )
    );
    const key = {
      variant: batches[0].variant.name,
      caseId: batches[0].requests[0].caseId,
      trial: batches[0].requests[0].trial,
    };
    const emit = (message) =>
      process.stdout.write(`${JSON.stringify(message)}\n`);
    emit({
      type: 'hello',
      protocol: 'mst.shard/v1',
      mst,
      platform: 'linux',
      client: { name: 'cowork' },
    });
    if (startup === 'acquired') {
      emit({ type: 'acquire', key });
      for await (const chunk of process.stdin) {
        if (chunk.toString().includes('"type":"granted"')) break;
      }
    }
    if (startup === 'record') {
      const results = inside(name, argv[argv.indexOf('--results') + 1]);
      fs.mkdirSync(path.join(results, '0'), { recursive: true });
      fs.writeFileSync(
        path.join(results, '0', '0.json'),
        JSON.stringify({
          format: 'mst.shard/v1',
          kind: 'client-result',
          key,
          result: {
            finalText: 'answered before the channel closed',
            events: [],
          },
        })
      );
    }
    if (startup === 'transport') process.exit(255);
    fail(`Cowork's VM wasn't ready within 840 s in ${name}`);
  }
  const reset = process.env.FAKE_DOCKER_COWORK_RESET_FAILURE;
  if (argv[0] === 'mst' && argv[1] === 'collect' && reset) {
    const { mst, batches } = JSON.parse(
      fs.readFileSync(
        path.join(
          inside(name, argv[argv.indexOf('--bundle') + 1]),
          'bundle.json'
        ),
        'utf8'
      )
    );
    const keys = batches.flatMap(({ variant, requests }) =>
      requests.map(({ caseId, trial }) => ({
        variant: variant.name,
        caseId,
        trial,
      }))
    );
    const continuation = name.endsWith('-continuation');
    fs.appendFileSync(
      path.join(ROOT, 'collection-bundles.jsonl'),
      JSON.stringify(keys) + '\n'
    );
    const emit = (message) =>
      process.stdout.write(JSON.stringify(message) + '\n');
    emit({
      type: 'hello',
      protocol: 'mst.shard/v1',
      mst,
      platform: 'linux',
      client: { name: 'cowork' },
    });
    const results = inside(name, argv[argv.indexOf('--results') + 1]);
    fs.mkdirSync(path.join(results, '0'), { recursive: true });
    if (continuation && reset === 'replacement-exits') {
      process.stderr.write('Replacement desktop could not start.\n');
      process.exitCode = 1;
    } else {
      let infra = 0;
      let collected = 0;
      for (const [index, key] of keys.entries()) {
        const skipped = continuation ? reset === 'always' : index >= 3;
        const uncertain = !continuation && index === 2;
        if (!continuation && index === 3) {
          if (reset === 'missing') continue;
          if (reset === 'acquired') emit({ type: 'acquire', key });
        }
        const result = skipped
          ? {
              finalText: '',
              events: [],
              error: continuation
                ? 'Replacement reset failed'
                : 'Original reset failed',
              diagnostics: { failureKind: 'not-submitted' },
              ...(reset === 'unmarked'
                ? {}
                : { telemetry: { desktopResetRecoveryFailed: true } }),
            }
          : uncertain
            ? {
                finalText: '',
                events: [],
                error: 'Submission uncertain',
                diagnostics: { failureKind: 'process' },
              }
            : {
                finalText: continuation
                  ? 'answered on replacement'
                  : 'answered on original',
                events: [],
              };
        if (skipped || uncertain) infra++;
        else collected++;
        const relative = `0/${index}.json`;
        fs.writeFileSync(
          path.join(results, relative),
          JSON.stringify({
            format: 'mst.shard/v1',
            kind: 'client-result',
            key,
            result,
          })
        );
        emit({
          type: 'trial',
          key,
          status: skipped || uncertain ? 'infra' : 'collected',
          path: relative,
        });
      }
      if (reset === 'unmarked')
        fs.writeFileSync(path.join(results, '0', '999.json'), '{');
      if (continuation && reset === 'missing') {
        // A stray result from outside this attempt must not replace a prior answer.
        const key = { ...keys[0], caseId: 'case-0' };
        const relative = `0/${keys.length}.json`;
        fs.writeFileSync(
          path.join(results, relative),
          JSON.stringify({
            format: 'mst.shard/v1',
            kind: 'client-result',
            key,
            result: { finalText: 'unexpected duplicate answer', events: [] },
          })
        );
        emit({ type: 'trial', key, status: 'collected', path: relative });
      }
      emit({
        type: 'done',
        collected,
        infra,
        cancelled: false,
        cleanup: 'ok',
      });
    }
  } else if (argv[0] === 'mst' && outOfMemory(name)) {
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
