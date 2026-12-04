// Browser Worker for the single fused CT117E-M4 parking experiment.
import { createBoard, createDeviceLibrary } from '../../src/runtime.ts';
import { withTimingProbes } from './ct117e-audit.mjs';
import { installGpioRegions } from './ct117e-gpio.mjs';
import { installParkingRegions } from './ct117e-linked.mjs';

function checksum(bytes) {
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return hash >>> 0;
}

globalThis.onmessage = async ({ data: { linked, audit, adaptive } }) => {
  let board;
  try {
    const { model, create } = await import(
      /* @vite-ignore */ new URL('./board.js', globalThis.location).href
    );
    const profile = await (await globalThis.fetch('./profile.json')).json();
    const response = await globalThis.fetch('./parking.bin');
    if (!response.ok) throw Error('Missing parking firmware');
    const image = new Uint8Array(await response.arrayBuffer());
    const edges = [];
    const events = [],
      outputs = [],
      snapshots = [],
      samples = [];
    const sinks = new Proxy(
      {},
      {
        get(_, name) {
          return {
            fire(value) {
              events.push([board.time, name, value]);
            },
            fireTransferred(value) {
              events.push([board.time, name, checksum(value)]);
            },
          };
        },
      },
    );
    const firmware = {
      segments: [
        { addressSpace: profile.flash.addressSpace, address: profile.flash.base, data: image },
      ],
    };
    const library = createDeviceLibrary([
      {
        id: 'ct117e',
        model: audit ? withTimingProbes(model, audit === 'wires', profile) : model,
        create(ctx) {
          const device = create({ ...ctx, props: { ...ctx.props, firmware }, events: sinks });
          return {
            dispose: () => device.dispose(),
            sync(batch) {
              // Frame payload reconstruction belongs to the ordinary board adapter. Keep
              // the original channel timestamps as well as the delivered frame checksums.
              for (const { time, value } of batch.outputs.frameInfo)
                outputs.push([time, 'frame', value]);
              for (const { time, value } of batch.outputs.ledMask)
                outputs.push([time, 'led', value]);
              if (audit)
                for (const { time, value } of batch.outputs.auditEvents)
                  edges.push([time, ['WR', 'PC5', 'IRQ'][value >>> 12], value & 4095]);
              device.sync(batch);
            },
          };
        },
      },
    ]);
    board = createBoard(
      library,
      { instances: [{ id: 'U1', type: 'ct117e', props: { clockFrequency: 80000000 } }], nets: [] },
      { execution: 'throughput' },
    );
    let stats, installMs, firstStepRecordMs;
    const checkpoint = () => {
      const instance = board.jits[0].instance;
      snapshots.push({
        time: board.time,
        states: Object.fromEntries(instance.states),
        memories: Object.fromEntries(
          [...instance.memories].map(([name, bytes]) => [name, checksum(bytes)]),
        ),
      });
    };
    for (let step = 1; step <= (audit ? 40 : 120); step++) {
      const started = globalThis.performance.now();
      board.runUntil(step * 25e9);
      samples.push(globalThis.performance.now() - started);
      if (step === 40 && linked) {
        const installing = globalThis.performance.now();
        stats = installParkingRegions(board, profile);
        if (linked === 'gpio' || linked === 'loop')
          stats.gpio = installGpioRegions(board, {
            loops: linked === 'loop',
            hints: profile.traces,
          });
        installMs = globalThis.performance.now() - installing;
      }
      if (step === 41 && stats?.gpio)
        firstStepRecordMs = stats.gpio.recordMs + (stats.gpio.pixel?.recordMs ?? 0);
      if (step >= 40 && step % 10 === 0) checkpoint();
    }
    if (audit) {
      // Straddle an MCU cycle and the firmware's one-millisecond SysTick interval.
      const cycle = board.jits[0].instance.states.get(profile.traces.timing.cycle);
      for (let ms = 0; ms < 4; ms++) {
        const start = board.time;
        for (const dt of [1, cycle - 1, cycle, cycle + 1, 1e9 - 1, 1e9]) {
          board.runUntil(start + dt);
          checkpoint();
        }
      }
      if (audit === 'irq') {
        board.runUntil(1.1e12);
        checkpoint();
      }
    }
    if (
      board.status !== 'ready' ||
      !events.some((e) => e[1] === 'onDidFramebuffer') ||
      events.some((e) => e[1] === 'onDidFault')
    )
      throw Error('Parking board failed');
    const automatic = board.jits[0].direct?.writeLoops?.stats;
    if (
      adaptive &&
      (!automatic || (audit === 'wires' ? automatic.rounds !== 0 : !automatic.rounds))
    )
      throw Error('Unexpected automatic LCD loop coverage: ' + JSON.stringify(automatic));
    if (!adaptive && automatic) throw Error('Reference worker installed automatic loops');
    if (linked && !stats?.issued) throw Error('No Thumb instruction entered a linked region');
    const gpioHits = stats?.gpio?.hits ?? 0;
    const fallbackPixels = stats?.gpio?.pixel?.hits ?? 0;
    if (linked === 'loop' && audit !== 'wires' && gpioHits <= stats.gpio.entries)
      throw Error('No repeated GPIO loop');
    if (
      (linked === 'gpio' || linked === 'loop') &&
      (audit === 'wires' ? gpioHits + fallbackPixels !== 0 : !gpioHits)
    )
      throw Error(
        'Unexpected GPIO hit count for ' + (audit || 'throughput') + ': ' + stats.gpio.hits,
      );
    if (audit) {
      const vectors = edges.filter((e) => e[1] === 'IRQ').map((e) => e[2]);
      if (!vectors.includes(0) || !vectors.includes(15))
        throw Error('Missing SysTick entry/return: ' + vectors);
      if (
        audit === 'wires' &&
        ['WR', 'PC5'].some(
          (name) => new Set(edges.filter((e) => e[1] === name).map((e) => e[2])).size < 2,
        )
      )
        throw Error('Timing probe missed a GPIO transition');
    }
    globalThis.postMessage({
      linked,
      adaptive,
      automatic,
      samples,
      stats,
      installMs,
      firstStepRecordMs,
      snapshots,
      outputs,
      events,
      ...(audit && { audit, edges }),
    });
  } catch (error) {
    globalThis.postMessage({ error: error.stack });
  } finally {
    board?.dispose();
  }
};
