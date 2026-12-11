#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchPreparation } from '@mica-js/sdk/prepare';
import { loadProjectConfig } from './config';
import { prepareTestbenches, testbenchInputs } from './prepare';
import { startReplayServer } from './replay-server';

export interface CliStreams {
  readonly out: { write(chunk: string): unknown };
  readonly err: { write(chunk: string): unknown };
}

export interface CliArguments {
  readonly command: 'prepare' | 'update-lock' | 'replay';
  readonly help: boolean;
  readonly watch: boolean;
  readonly updateLock: boolean;
  readonly root: string;
  readonly explicitRoot?: boolean;
  readonly config?: string;
  readonly replayFile?: string;
  readonly host?: string;
  readonly port?: number;
  readonly devices?: Readonly<Record<string, string>>;
  readonly open?: boolean;
}

const USAGE = `Usage: mitest <prepare|update-lock|replay> [options]

Generate typed testbench entry points from mitest.config.ts in .mitest/,
or launch the read-only 3D workbench to replay a recorded .replay.json bundle.
Execute test cases with your chosen runner, such as Vitest or node:test.

Options:
  --config <file>     explicit mitest.config.ts, relative to --root
  --root <dir>        discovery directory (default: current directory)
  --watch             watch configuration, circuits, scenes and package manifests (prepare)
  --update-lock       explicitly update dependency locks (prepare without --watch)
  --port <port>       HTTP port for replay server (default: 4173)
  --host <host>       bind host for replay server (default: 127.0.0.1)
  --device <id=dir>   explicit device package directory override (replay, repeatable)
  --no-open           do not attempt to launch a browser (replay)
  -h, --help          show this help`;

export function parseCliArguments(argv: readonly string[]): CliArguments {
  let command: 'prepare' | 'update-lock' | 'replay' = 'prepare';
  let help = argv.length === 0;
  let watch = false;
  let updateLock = false;
  let root = process.cwd();
  let explicitRoot = false;
  let config: string | undefined;
  let replayFile: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  const devices: Record<string, string> = Object.create(null);
  let hasDevices = false;
  let open: boolean | undefined;

  let index = 0;
  const first = argv[0];
  if (first !== undefined && !first.startsWith('-')) {
    if (first === 'update-lock') {
      command = 'update-lock';
      updateLock = true;
    } else if (first === 'replay') {
      command = 'replay';
    } else if (first === 'prepare') {
      command = 'prepare';
    } else {
      throw new Error(`Unknown command '${first}'.`);
    }
    index = 1;
  }

  for (; index < argv.length; index++) {
    const argument = argv[index]!;
    if (!argument.startsWith('-')) {
      if (command === 'replay' && replayFile === undefined) {
        replayFile = argument;
        continue;
      }
      throw new Error(`Unexpected positional argument '${argument}'.`);
    }
    const separator = argument.indexOf('=');
    const flag = separator === -1 ? argument : argument.slice(0, separator);
    const inline = separator === -1 ? undefined : argument.slice(separator + 1);
    const bare = (): void => {
      if (inline !== undefined) throw new Error(`${flag} does not take a value.`);
    };
    const value = (): string => {
      if (inline !== undefined) {
        if (!inline) throw new Error(`Missing value for ${flag}.`);
        return inline;
      }
      const next = argv[++index];
      if (next === undefined || next.startsWith('-')) throw new Error(`Missing value for ${flag}.`);
      return next;
    };
    switch (flag) {
      case '-h':
      case '--help':
        bare();
        help = true;
        break;
      case '--watch':
        bare();
        watch = true;
        break;
      case '--update-lock':
        bare();
        updateLock = true;
        break;
      case '--root':
        root = resolve(value());
        explicitRoot = true;
        break;
      case '--config':
        config = value();
        break;
      case '--port': {
        const rawPort = value();
        const parsed = Number(rawPort);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port '${rawPort}'; expected an integer in 0..65535.`);
        }
        port = parsed;
        break;
      }
      case '--host':
        host = value();
        break;
      case '--device': {
        const spec = value();
        const eq = spec.indexOf('=');
        if (eq <= 0 || eq === spec.length - 1) {
          throw new Error(`Invalid --device '${spec}'; expected <id=dir>.`);
        }
        devices[spec.slice(0, eq)] = spec.slice(eq + 1);
        hasDevices = true;
        break;
      }
      case '--no-open':
        bare();
        open = false;
        break;
      default:
        throw new Error(`Unknown argument '${argument}'.`);
    }
  }

  if (command === 'replay') {
    if (watch) throw new Error("--watch is not supported with 'mitest replay'.");
    if (updateLock) throw new Error("--update-lock is not supported with 'mitest replay'.");
    if (!help && replayFile === undefined) {
      throw new Error('Missing replay bundle file path for mitest replay.');
    }
  } else {
    if (watch && updateLock) {
      throw new Error('--update-lock requires mitest prepare without --watch.');
    }
    if (port !== undefined) throw new Error("--port is only supported with 'mitest replay'.");
    if (host !== undefined) throw new Error("--host is only supported with 'mitest replay'.");
    if (hasDevices) throw new Error("--device is only supported with 'mitest replay'.");
    if (open !== undefined) throw new Error("--no-open is only supported with 'mitest replay'.");
  }

  return {
    command,
    help,
    watch,
    updateLock,
    root: resolve(root),
    ...(explicitRoot ? { explicitRoot: true } : {}),
    ...(config === undefined ? {} : { config }),
    ...(replayFile === undefined ? {} : { replayFile }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(hasDevices ? { devices } : {}),
    ...(open === undefined ? {} : { open }),
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runCli(
  argv: readonly string[],
  streams: CliStreams = {
    out: process.stdout,
    err: process.stderr,
  },
  runOptions: { readonly signal?: AbortSignal } = {},
): Promise<number> {
  let options: CliArguments;
  try {
    options = parseCliArguments(argv);
  } catch (error) {
    streams.err.write(`mitest: ${messageOf(error)}\n\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    streams.out.write(`${USAGE}\n`);
    return 0;
  }
  if (options.command === 'replay') {
    try {
      const handle = await startReplayServer({
        replayFile: options.replayFile!,
        ...(options.explicitRoot ? { root: options.root } : {}),
        ...(options.config === undefined ? {} : { config: options.config }),
        ...(options.host === undefined ? {} : { host: options.host }),
        ...(options.port === undefined ? {} : { port: options.port }),
        ...(options.devices === undefined ? {} : { devices: options.devices }),
      });
      streams.out.write(
        `mitest replay: ${handle.url} (${handle.bundle.meta.outcome}, ${handle.bundle.meta.durationMs.toFixed(1)} ms, ${handle.bundle.markers?.length ?? 0} markers)\n`,
      );
      if (runOptions.signal?.aborted) {
        await handle.close();
        return 0;
      }
      return await new Promise<number>((settle) => {
        let closing = false;
        const stop = (): void => {
          if (closing) return;
          closing = true;
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          runOptions.signal?.removeEventListener('abort', stop);
          void handle.close().then(
            () => settle(0),
            (error: unknown) => {
              streams.err.write(`mitest replay: ${messageOf(error)}\n`);
              settle(1);
            },
          );
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        runOptions.signal?.addEventListener('abort', stop, { once: true });
      });
    } catch (error) {
      streams.err.write(`mitest replay: ${messageOf(error)}\n`);
      return 1;
    }
  }
  try {
    const load = () =>
      loadProjectConfig({
        root: options.root,
        ...(options.config === undefined ? {} : { config: options.config }),
      });
    const project = await load();
    const prepare = (next: Awaited<ReturnType<typeof load>>) =>
      prepareTestbenches({
        ...next,
        ...(options.updateLock ? { updateLock: true } : {}),
      });
    const report = (files: readonly string[]): void => {
      for (const file of files) streams.out.write(`${relative(process.cwd(), file)}\n`);
    };
    if (!options.watch) {
      report(await prepare(project));
      streams.out.write('mitest prepare: circuit testbench types ready\n');
      return 0;
    }
    return await new Promise<number>((settle) => {
      const watcher = watchPreparation({
        load,
        inputs: (next) => [next.configFile, ...testbenchInputs(next)],
        prepare,
        onPrepare: report,
        onError: (error) => streams.err.write(`mitest prepare: ${messageOf(error)}\n`),
      });
      let closing = false;
      const stop = (): void => {
        if (closing) process.exit(0);
        closing = true;
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        void watcher.dispose().then(
          () => settle(0),
          (error: unknown) => {
            streams.err.write(`mitest prepare: ${messageOf(error)}\n`);
            settle(1);
          },
        );
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      void watcher.ready.then(() => {
        if (!closing)
          streams.out.write(`mitest prepare: watching ${project.configFile} for changes\n`);
      });
    });
  } catch (error) {
    streams.err.write(`mitest prepare: ${messageOf(error)}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
