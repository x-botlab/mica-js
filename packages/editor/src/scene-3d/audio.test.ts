import { Emitter } from '@mica-js/core/lifecycle';
import { createRpc, defineRpcService } from '@mica-js/core/rpc';
import { describe, expect, it, vi } from 'vitest';
import { createScene3DAudioHost, type Scene3DAudioOptions } from './audio';

class FakeAudioContext {
  readonly sampleRate = 48000;
  readonly destination = { connect() {} };
  state = 'running';
  readonly audioWorklet = { addModule: async () => {} };
  readonly #listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void) {
    if (type === 'statechange') this.#listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void) {
    if (type === 'statechange') this.#listeners.delete(listener);
  }
}

const audioControlService = defineRpcService<{
  openSession(init: { readonly session: string; readonly instanceId: string }): void;
  closeSession(session: string): void;
  setSessionVolume(session: string, volume: number): void;
  setMuted(muted: boolean): void;
  suspend(): void;
  resume(): void;
  attachGuestPort(runtimeId: string, port: MessagePort): void;
  detachGuestPort(runtimeId: string): void;
  onDidDiagnostic: (listener: (diagnostic: unknown) => void) => () => void;
}>('audio-control');

const audioWorkletService = defineRpcService<{
  createTone(session: string, init: { readonly voiceId: string; readonly frequency: number }): void;
  setTone(session: string, voiceId: string, settings: unknown): void;
  stopTone(session: string, voiceId: string, options: unknown): void;
  createStream(
    session: string,
    init: { readonly streamId: string; readonly sampleRate: number },
  ): { readonly accepted: boolean; readonly capacityFrames: number; readonly startFrames: number };
  writeStream(session: string, streamId: string, samples: Int16Array | Float32Array): boolean;
  clearStream(session: string, streamId: string): void;
  endStream(session: string, streamId: string): void;
  closeStream(session: string, streamId: string): void;
  onDidProgress: (listener: (progress: unknown) => void) => () => void;
  onDidEnded: (listener: (ended: unknown) => void) => () => void;
}>('audio-worklet');

function createFakeWorkletFactory() {
  const channel = new MessageChannel();
  const hostRpc = createRpc(channel.port1);
  let guestRpc: ReturnType<typeof createRpc> | undefined;
  let guestPort: MessagePort | undefined;
  const diag = new Emitter<unknown>();
  const progress = new Emitter<unknown>();
  const ended = new Emitter<unknown>();

  const sessions = new Set<string>();
  const closedSessions: string[] = [];
  const mutedCalls: boolean[] = [];
  const volumeCalls: Array<readonly [string, number]> = [];
  const tones: Array<readonly [string, number]> = [];
  const writes: number[] = [];
  let suspended = false;

  hostRpc.register(audioControlService, {
    openSession(init) {
      sessions.add(init.session);
    },
    closeSession(session) {
      sessions.delete(session);
      closedSessions.push(session);
    },
    setSessionVolume(session, volume) {
      volumeCalls.push([session, volume]);
    },
    setMuted(next) {
      mutedCalls.push(next);
    },
    suspend() {
      suspended = true;
    },
    resume() {
      suspended = false;
    },
    attachGuestPort(_runtimeId, port) {
      guestRpc?.dispose();
      guestPort?.close();
      guestPort = port;
      guestRpc = createRpc(port);
      guestRpc.register(audioWorkletService, {
        createTone(session, init) {
          tones.push([session, init.frequency]);
        },
        setTone() {},
        stopTone() {},
        createStream() {
          return { accepted: true, capacityFrames: 4096, startFrames: 512 };
        },
        writeStream(_session, _streamId, samples) {
          writes.push(samples.length);
          return true;
        },
        clearStream() {},
        endStream() {},
        closeStream() {},
        onDidProgress: (listener) => {
          const sub = progress.event(listener);
          return () => sub.dispose();
        },
        onDidEnded: (listener) => {
          const sub = ended.event(listener);
          return () => sub.dispose();
        },
      });
    },
    detachGuestPort() {
      guestRpc?.dispose();
      guestPort?.close();
      guestRpc = undefined;
      guestPort = undefined;
    },
    onDidDiagnostic: (listener) => {
      const sub = diag.event(listener);
      return () => sub.dispose();
    },
  });

  return {
    sessions,
    closedSessions,
    mutedCalls,
    volumeCalls,
    tones,
    writes,
    get suspended() {
      return suspended;
    },
    getAudioWorklet: async () =>
      ({
        port: channel.port2,
        connect() {},
        disconnect() {},
      }) as unknown as AudioWorkletNode,
    dispose() {
      guestRpc?.dispose();
      guestPort?.close();
      hostRpc.dispose();
      channel.port1.close();
      channel.port2.close();
      diag.dispose();
      progress.dispose();
      ended.dispose();
    },
  };
}

async function flush(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('createScene3DAudioHost', () => {
  it('stays cleanly unavailable when options are omitted', async () => {
    const report = vi.fn();
    const host = createScene3DAudioHost(undefined, report);
    try {
      expect(host.state).toBe('unavailable');
      const handle = await host.open('buzzer-1');
      expect(handle.audio.state).toBe('unavailable');
      const voice = handle.audio.tone({ frequency: 1000 });
      voice.stop();
      expect(await voice.ended).toEqual({ reason: 'stopped' });
      const stream = handle.audio.createStream({ sampleRate: 16000 });
      expect(await stream.write(new Float32Array(8))).toBe(false);
      handle.dispose();
      handle.dispose();
      expect(await stream.ended).toEqual({ reason: 'disposed' });
      expect(report).not.toHaveBeenCalled();
    } finally {
      host.dispose();
    }
  });

  it('forwards tone, PCM stream, suspend/resume, mute/volume, and keeps restart generations isolated', async () => {
    const report = vi.fn();
    const worklet = createFakeWorkletFactory();
    const context = new FakeAudioContext();
    const options: Scene3DAudioOptions = {
      context: context as unknown as AudioContext,
      getAudioWorklet: worklet.getAudioWorklet,
    };
    const host = createScene3DAudioHost(options, report);

    try {
      expect(host.state).toBe('suspended');
      const handle1 = await host.open('buzzer-1');
      expect(handle1.audio.state).toBe('suspended');

      host.resume();
      await flush();
      expect(host.state).toBe('running');
      expect(handle1.audio.state).toBe('running');
      expect(worklet.suspended).toBe(false);

      const tone = handle1.audio.tone({ type: 'square', frequency: 880, volume: 0.6 });
      const stream = handle1.audio.createStream({ sampleRate: 48000 });
      expect(await stream.write(new Float32Array(256).fill(0.25))).toBe(true);
      await flush();
      expect(worklet.tones).toHaveLength(1);
      expect(worklet.tones[0]?.[1]).toBe(880);
      expect(worklet.writes).toEqual([256]);

      host.setMuted(true);
      expect(host.muted).toBe(true);
      host.setMuted(false);
      expect(host.muted).toBe(false);
      host.setInstanceVolume('buzzer-1', 0.5);
      await flush();
      expect(worklet.mutedCalls).toEqual([true, false]);
      expect(worklet.volumeCalls).toHaveLength(1);
      expect(worklet.volumeCalls[0]?.[1]).toBe(0.5);

      host.suspend();
      await flush();
      expect(worklet.suspended).toBe(true);
      expect(handle1.audio.state).toBe('suspended');

      // Overlapping restartRun generation: open #2 before disposing #1.
      const handle2 = await host.open('buzzer-1');
      handle1.dispose();
      expect(await tone.ended).toEqual({ reason: 'disposed' });
      expect(await stream.ended).toEqual({ reason: 'disposed' });
      expect(worklet.sessions.size).toBe(1);

      host.resume();
      await flush();
      const tone2 = handle2.audio.tone({ frequency: 440 });
      await flush();
      expect(worklet.tones).toHaveLength(2);
      expect(worklet.tones[1]?.[1]).toBe(440);

      handle2.dispose();
      expect(await tone2.ended).toEqual({ reason: 'disposed' });
      await flush();
      expect(worklet.sessions.size).toBe(0);
      expect(worklet.closedSessions).toHaveLength(2);
      expect(report).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      worklet.dispose();
    }
  });
});
