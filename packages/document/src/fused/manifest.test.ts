import { describe, expect, it } from 'vitest';
import { parseUnifiedManifest } from './manifest';
import { catchError, codesOf, pointersOf, rfcExample } from './test-helpers';

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    publisher: 'example',
    name: 'button',
    version: '1.2.3-rc.1+build.5',
    engines: { mica: '^1.0.0' },
    displayName: '轻触开关',
    ...overrides,
  };
}

function parseError(value: unknown): ReturnType<typeof catchError> {
  return catchError(() => parseUnifiedManifest(value));
}

describe('parseUnifiedManifest', () => {
  it('parses the full RFC 0020 example', () => {
    const value = parseUnifiedManifest(rfcExample('0020-device-package.json'));

    expect(value.publisher).toBe('example');
    expect(value.name).toBe('button');
    expect(value.version).toBe('1.0.0');
    expect(value.displayName).toBe('轻触开关');
    expect(value.icon).toBe('assets/device-icon.svg');
    expect(value.designatorPrefix).toBe('S');
    expect(value.entries).toEqual({ view3d: 'views/3d/index.js' });
    expect(Object.keys(value.properties ?? {})).toEqual([
      'label',
      'debounceSamples',
      'actuationForce',
      'travel',
      'normallyClosed',
      'capColor',
      'mode',
      'icon',
      'profile',
      'program',
      'scripts',
      'storage',
    ]);
    expect(value.properties?.['storage']).toMatchObject({
      type: 'disk',
      format: 'raw',
      nullable: true,
      default: null,
      maxBytes: 65536,
    });
    const firmware = value.properties?.['program'];
    expect(firmware?.type).toBe('program');
    expect(firmware?.addressSpaces).toEqual({
      code: { title: '程序存储器', start: 0, size: 8192 },
    });
    expect(firmware?.defaults).toEqual({ addressSpace: 'code', loadAddress: 0 });
    expect(value.properties?.['scripts']?.loader).toBe('filesystem');
    expect(value.properties?.['profile']?.extensions).toEqual(['.bin', '.hex']);
    expect(Object.keys(value.pins ?? {})).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect(value.model?.entry).toBe('model.js');
    expect(Object.keys(value.model?.methods ?? {})).toEqual(['press', 'getStatus']);
    expect(Object.keys(value.model?.events ?? {})).toEqual(['onDidStateChange']);
    expect(value.model?.types?.['ButtonState']).toEqual({
      type: 'object',
      properties: {
        pressed: { type: 'boolean' },
        samples: { type: 'array', items: { type: 'number' } },
      },
      optional: ['samples'],
      additionalProperties: { type: 'string' },
    });
    expect(value.view2d).toEqual({
      geometry: 'views/2d/geometry.json',
      entry: 'views/2d/index.js',
    });
    expect(value.view?.['monitor']).toEqual({
      title: '按键状态',
      entry: 'views/index.html',
      defaultLocation: 'sidebar',
      icon: 'dashboard',
    });
  });

  it('parses JSON text and returns an immutable snapshot', () => {
    const value = parseUnifiedManifest(JSON.stringify(manifest()));

    expect(value.publisher).toBe('example');
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.engines)).toBe(true);
  });

  it('accepts ELF-only programs without defaults and independent filesystem templates', () => {
    const value = parseUnifiedManifest(
      manifest({
        properties: {
          program: {
            type: 'program',
            loader: 'memory',
            formats: ['elf'],
            addressSpaces: { code: { start: 0, size: 8192 } },
            nullable: true,
            default: null,
          },
          scripts: {
            type: 'program',
            loader: 'filesystem',
            templates: ['example:openmv'],
            default: { mode: 'package', src: 'assets/program' },
          },
        },
      }),
    );
    expect(value.properties?.['program']?.defaults).toBeUndefined();
    expect(value.properties?.['scripts']?.templates).toEqual(['example:openmv']);
  });

  it.each([
    { loader: 'filesystem', addressSpaces: { code: { start: 0, size: 8 } } },
    { loader: 'filesystem', templates: ['duplicate', 'duplicate'] },
    {
      loader: 'memory',
      formats: ['bin', 'bin'],
      addressSpaces: { code: { start: 0, size: 8 } },
      defaults: { addressSpace: 'code', loadAddress: 0 },
    },
    {
      loader: 'memory',
      formats: ['bin'],
      addressSpaces: { code: { start: 0, size: 8 } },
      defaults: { addressSpace: 'code', loadAddress: 8 },
    },
  ])('rejects invalid program declarations %j', (fields) => {
    expect(() =>
      parseUnifiedManifest(manifest({ properties: { program: { type: 'program', ...fields } } })),
    ).toThrow();
  });

  it('accepts disk declarations with optional format and nullable null default', () => {
    const properties = {
      rom: { type: 'disk', maxBytes: 8192 },
      rawDisk: { type: 'disk', format: 'raw', nullable: true, default: null },
      sdCard: {
        type: 'disk',
        format: 'fat32',
        maxBytes: 37_748_736,
        nullable: true,
        default: null,
      },
    };
    expect(parseUnifiedManifest(manifest({ properties })).properties).toEqual(properties);
  });

  it.each([
    { format: 'ntfs' },
    { format: 'fat32' },
    { format: 'fat32', maxBytes: 37_748_736 - 512 },
    { format: 'fat32', maxBytes: 37_748_737 },
    { maxBytes: 0 },
    { default: null },
    { default: { mode: 'package', src: 'rom.img' } },
    { format: 'raw', default: { mode: 'package', src: 'rom.img' } },
    { nullable: true, default: { mode: 'asset', assetId: 'rom', name: 'rom.img' } },
  ])('rejects invalid disk declarations %j', (fields) => {
    expect(() =>
      parseUnifiedManifest(manifest({ properties: { rom: { type: 'disk', ...fields } } })),
    ).toThrow();
  });

  it('tolerates package-manager fields without interpreting them', () => {
    const value = parseUnifiedManifest(
      manifest({ scripts: { test: 'vitest' }, files: ['dist'], author: 'someone', private: true }),
    );

    expect(value.displayName).toBe('轻触开关');
  });

  it('rejects an invalid publisher identity', () => {
    const error = parseError(manifest({ publisher: 'Example' }));

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/publisher']);
  });

  it('rejects a version that is not full SemVer', () => {
    const error = parseError(manifest({ version: '1.0' }));

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/version']);
  });

  it('ignores and omits unknown fields across manifest sections', () => {
    const value = parseUnifiedManifest(
      manifest({
        geometry: { future: true },
        entries: { view3d: 'views/3d/index.js', view2d: 'x.js' },
        pins: { a1: { label: '1', footprint: '4' } },
        model: {
          entry: 'model.js',
          props: {},
          types: {
            Payload: {
              type: 'object',
              properties: { flag: { type: 'boolean', note: 'ignored' } },
              extraMeta: 1,
            },
          },
          methods: { read: { params: { type: 'null' }, returns: { ref: 'Payload' }, doc: 'x' } },
        },
        view2d: {
          geometry: 'views/2d/geometry.json',
          futureFlag: true,
        },
        view: {
          monitor: { title: 'M', entry: 'views/index.html', badge: 'beta' },
        },
        properties: {
          eepromImage: {
            type: 'binary',
            access: 'read-write',
            nullable: true,
            default: { mode: 'package', src: 'assets/eeprom.bin', extraRef: 1 },
          },
          romDisk: {
            type: 'disk',
            access: 'read-write',
            format: 'raw',
            maxBytes: 4096,
          },
          text: { type: 'string', maxBytes: 16 },
          mode: {
            type: 'enum',
            options: [{ value: 'a', label: 'A', hint: 'first' }],
          },
          program: {
            type: 'program',
            loader: 'memory',
            formats: ['bin'],
            addressSpaces: { code: { start: 0, size: 64, bank: 0 } },
            defaults: { addressSpace: 'code', loadAddress: 0, extraDefault: true },
          },
        },
      }),
    );

    expect('geometry' in value).toBe(false);
    expect(value.entries).toEqual({ view3d: 'views/3d/index.js' });
    expect(value.pins?.['a1']).toEqual({ label: '1' });
    expect(value.model?.methods?.['read']).toEqual({
      params: { type: 'null' },
      returns: { ref: 'Payload' },
    });
    expect(value.model?.types?.['Payload']).toEqual({
      type: 'object',
      properties: { flag: { type: 'boolean' } },
    });
    expect(value.view2d).toEqual({ geometry: 'views/2d/geometry.json' });
    expect(value.view?.['monitor']).toEqual({ title: 'M', entry: 'views/index.html' });
    expect(value.properties?.['eepromImage']).toEqual({
      type: 'binary',
      nullable: true,
      default: { mode: 'package', src: 'assets/eeprom.bin' },
    });
    expect('access' in (value.properties?.['eepromImage'] ?? {})).toBe(false);
    expect(value.properties?.['romDisk']).toEqual({
      type: 'disk',
      format: 'raw',
      maxBytes: 4096,
    });
    expect('access' in (value.properties?.['romDisk'] ?? {})).toBe(false);
    expect(value.properties?.['text']).toEqual({ type: 'string' });
    expect(value.properties?.['mode']).toEqual({
      type: 'enum',
      options: [{ value: 'a', label: 'A' }],
    });
    expect(value.properties?.['program']).toEqual({
      type: 'program',
      loader: 'memory',
      formats: ['bin'],
      addressSpaces: { code: { start: 0, size: 64 } },
      defaults: { addressSpace: 'code', loadAddress: 0 },
    });
  });

  it('rejects an entry outside the package root', () => {
    const error = parseError(manifest({ model: { entry: '../model.js' } }));

    expect(codesOf(error)).toEqual(['package/invalid-path']);
    expect(pointersOf(error)).toEqual(['/model/entry']);
  });

  it('rejects a model entry that is not a script', () => {
    const error = parseError(manifest({ model: { entry: 'model.mjs' } }));

    expect(codesOf(error)).toEqual(['package/invalid-path']);
    expect(pointersOf(error)).toEqual(['/model/entry']);
  });

  it('rejects an icon that is not a PNG or SVG', () => {
    const error = parseError(manifest({ icon: 'assets/device-icon.gif' }));

    expect(codesOf(error)).toEqual(['package/invalid-icon']);
    expect(pointersOf(error)).toEqual(['/icon']);
  });

  it('requires a model for a device that declares pins', () => {
    const error = parseError(manifest({ pins: { a1: { label: '1' } } }));

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/model']);
  });

  it('rejects a pin id that is not a legal model pin name', () => {
    const error = parseError(
      manifest({ pins: { 'a-1': { label: '1' } }, model: { entry: 'model.js' } }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/pins/a-1']);
  });

  it('rejects an unknown public type reference', () => {
    const error = parseError(
      manifest({
        model: {
          entry: 'model.js',
          methods: { read: { params: { type: 'null' }, returns: { ref: 'Missing' } } },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['type/unknown']);
    expect(pointersOf(error)).toEqual(['/model/methods/read/returns/ref']);
  });

  it('rejects a cycle of "ref" declarations', () => {
    const error = parseError(
      manifest({
        model: {
          entry: 'model.js',
          types: { Loop: { ref: 'Loop' } },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['model/invalid-interface']);
    expect(pointersOf(error)).toEqual(['/model/types/Loop']);
  });

  it('rejects an optional property that is not declared', () => {
    const error = parseError(
      manifest({
        model: {
          entry: 'model.js',
          types: {
            State: { type: 'object', properties: {}, optional: ['pressed'] },
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['model/invalid-interface']);
    expect(pointersOf(error)).toEqual(['/model/types/State/optional/0']);
  });

  it('rejects an event key that is not an onDidXxx name', () => {
    const error = parseError(
      manifest({
        model: { entry: 'model.js', events: { brightnessChange: { type: 'number' } } },
      }),
    );

    expect(codesOf(error)).toEqual(['model/invalid-interface']);
    expect(pointersOf(error)).toEqual(['/model/events/brightnessChange']);
  });

  it('rejects a property default that violates its own description', () => {
    const error = parseError(
      manifest({
        properties: {
          debounceSamples: {
            type: 'integer',
            default: 0,
            min: 1,
            max: 32,
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/debounceSamples/default']);
  });

  it('rejects a declared file default that is not a package resource', () => {
    const error = parseError(
      manifest({
        properties: {
          icon: {
            type: 'image',
            nullable: true,
            default: { src: 'assets/icon.png', mode: 'file' },
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/icon/default/mode']);
  });

  it('rejects a null default on a non-nullable property', () => {
    const error = parseError(
      manifest({
        properties: {
          mode: { type: 'enum', options: [{ value: 'a', label: 'A' }], default: null },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/mode/default']);
  });

  it('rejects a firmware description without an address space', () => {
    const error = parseError(
      manifest({
        properties: {
          firmware: {
            type: 'firmware',
            nullable: true,
            addressSpaces: { code: { start: 0, size: 1024 } },
            addressSpace: 'data',
            loadAddress: 0,
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/firmware/addressSpace']);
  });

  it('rejects a load address outside the declared range', () => {
    const error = parseError(
      manifest({
        properties: {
          firmware: {
            type: 'firmware',
            nullable: true,
            addressSpaces: { code: { start: 0, size: 256 } },
            addressSpace: 'code',
            loadAddress: 256,
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/firmware/loadAddress']);
  });

  it('rejects duplicate extension filters after ASCII case folding', () => {
    const error = parseError(
      manifest({
        properties: { profile: { type: 'binary', extensions: ['.bin', '.BIN'] } },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/properties/profile/extensions/1']);
  });

  it('validates inline geometry pins against the manifest pins', () => {
    const error = parseError(
      manifest({
        pins: { a1: {}, b1: {} },
        model: { entry: 'model.js' },
        view2d: {
          geometry: {
            sizing: 'physical',
            bounds: { x: 0, y: 0, width: 4, height: 4 },
            bodyBounds: { x: 0, y: 0, width: 4, height: 4 },
            pins: { a1: { position: { x: 0, y: 1 }, outward: { x: -1, y: 0 } } },
          },
        },
      }),
    );

    expect(codesOf(error)).toEqual(['view2d/pin-mismatch']);
    expect(pointersOf(error)).toEqual(['/view2d/geometry/pins']);
  });

  it('accepts inline geometry whose pins match', () => {
    const value = parseUnifiedManifest(
      manifest({
        pins: { a1: {} },
        model: { entry: 'model.js' },
        view2d: {
          geometry: {
            sizing: 'flexible',
            bounds: { x: 0, y: 0, width: 4, height: 4 },
            bodyBounds: { x: 1, y: 1, width: 2, height: 2 },
            pins: { a1: { position: { x: 0, y: 1 }, outward: { x: -1, y: 0 } } },
          },
        },
      }),
    );

    expect(value.view2d?.geometry).toMatchObject({ sizing: 'flexible' });
  });

  it('rejects an HTML view without a title', () => {
    const error = parseError(manifest({ view: { monitor: { entry: 'views/index.html' } } }));

    expect(codesOf(error)).toEqual(['schema/missing-field']);
    expect(pointersOf(error)).toEqual(['/view/monitor/title']);
  });

  it('rejects an HTML view icon that is not a Codicons name', () => {
    const error = parseError(
      manifest({
        view: { monitor: { title: 'M', entry: 'views/index.html', icon: 'Not An Icon' } },
      }),
    );

    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/view/monitor/icon']);
  });

  it('accepts model.kind "device" and "composite" and rejects unknown kinds', () => {
    const device = parseUnifiedManifest(manifest({ model: { entry: 'model.js', kind: 'device' } }));
    expect(device.model?.kind).toBe('device');

    const composite = parseUnifiedManifest(
      manifest({ model: { entry: 'model.js', kind: 'composite' } }),
    );
    expect(composite.model?.kind).toBe('composite');

    const error = parseError(manifest({ model: { entry: 'model.js', kind: 'unknown' } }));
    expect(codesOf(error)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(error)).toEqual(['/model/kind']);
  });

  it('rejects a non-object manifest', () => {
    const error = parseError([]);

    expect(codesOf(error)).toEqual(['json/not-object']);
  });

  it('parses RFC 0033 arm-cortex-m4 and mcs51 debug manifest examples', () => {
    const arm = rfcExample('0033-debug-manifest-arm.json') as Record<string, unknown>;
    const armManifest = parseUnifiedManifest(
      manifest({
        properties: {
          firmware: {
            type: 'program',
            loader: 'memory',
            formats: ['elf', 'bin', 'hex'],
            addressSpaces: { code: { start: 0x08000000, size: 131072 } },
            defaults: { addressSpace: 'code', loadAddress: 0x08000000 },
            nullable: true,
            default: null,
          },
        },
        model: { entry: 'model.js', debug: arm },
      }),
    );
    expect(armManifest.model?.debug).toEqual(arm);
    expect(Object.isFrozen(armManifest.model?.debug)).toBe(true);

    const mcs51 = rfcExample('0033-debug-manifest-mcs51.json') as Record<string, unknown>;
    const mcs51Manifest = parseUnifiedManifest(
      manifest({
        properties: {
          firmware: {
            type: 'program',
            loader: 'memory',
            formats: ['hex', 'bin'],
            addressSpaces: { code: { start: 0, size: 65536 } },
            defaults: { addressSpace: 'code', loadAddress: 0 },
            nullable: true,
            default: null,
          },
        },
        model: { entry: 'model.js', kind: 'composite', debug: mcs51 },
      }),
    );
    expect(mcs51Manifest.model?.debug).toEqual(mcs51);
  });

  it('rejects invalid model.debug fields and cross-field constraints', () => {
    const validDebug = rfcExample('0033-debug-manifest-arm.json') as Record<string, unknown>;
    const withFirmware = {
      firmware: {
        type: 'program',
        loader: 'memory',
        formats: ['elf'],
        addressSpaces: { code: { start: 0, size: 1024 } },
        nullable: true,
        default: null,
      },
      note: { type: 'string', default: '' },
    };

    const badKind = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, kind: 'source' } },
      }),
    );
    expect(codesOf(badKind)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(badKind)).toEqual(['/model/debug/kind']);

    const badArch = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, architecture: 'ARM_M4' } },
      }),
    );
    expect(codesOf(badArch)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(badArch)).toEqual(['/model/debug/architecture']);

    const badChip = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, chip: 'STM32_G4' } },
      }),
    );
    expect(codesOf(badChip)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(badChip)).toEqual(['/model/debug/chip']);

    const missingProgramProp = parseError(
      manifest({
        properties: { note: withFirmware.note },
        model: { entry: 'model.js', debug: validDebug },
      }),
    );
    expect(codesOf(missingProgramProp)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(missingProgramProp)).toEqual(['/model/debug/programProperty']);

    const wrongPropType = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, programProperty: 'note' } },
      }),
    );
    expect(codesOf(wrongPropType)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(wrongPropType)).toEqual(['/model/debug/programProperty']);

    const badEndian = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, endianness: 'mixed' } },
      }),
    );
    expect(codesOf(badEndian)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(badEndian)).toEqual(['/model/debug/endianness']);

    const badBits = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, addressBits: 24 } },
      }),
    );
    expect(codesOf(badBits)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(badBits)).toEqual(['/model/debug/addressBits']);

    const emptySpaces = parseError(
      manifest({
        properties: withFirmware,
        model: { entry: 'model.js', debug: { ...validDebug, addressSpaces: [] } },
      }),
    );
    expect(codesOf(emptySpaces)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(emptySpaces)).toEqual(['/model/debug/addressSpaces']);

    const dupSpacesAndMultiDefault = parseError(
      manifest({
        properties: withFirmware,
        model: {
          entry: 'model.js',
          debug: {
            ...validDebug,
            addressSpaces: [
              { id: 'ram', start: -1, size: 0, default: true },
              { id: 'ram', start: Number.MAX_SAFE_INTEGER, size: 2, default: true },
            ],
          },
        },
      }),
    );
    expect(codesOf(dupSpacesAndMultiDefault)).toEqual([
      'package/invalid-manifest',
      'package/invalid-manifest',
      'package/invalid-manifest',
      'package/invalid-manifest',
      'package/invalid-manifest',
    ]);
    expect(pointersOf(dupSpacesAndMultiDefault)).toEqual([
      '/model/debug/addressSpaces/0/start',
      '/model/debug/addressSpaces/0/size',
      '/model/debug/addressSpaces/1/id',
      '/model/debug/addressSpaces/1/size',
      '/model/debug/addressSpaces/1/default',
    ]);

    const filtersWhenDisabled = parseError(
      manifest({
        properties: withFirmware,
        model: {
          entry: 'model.js',
          debug: {
            ...validDebug,
            capabilities: {
              breakpoints: true,
              stepInstruction: true,
              exceptionBreakpoints: false,
              disassembly: true,
            },
          },
        },
      }),
    );
    expect(codesOf(filtersWhenDisabled)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(filtersWhenDisabled)).toEqual(['/model/debug/exceptionFilters']);

    const dupFilters = parseError(
      manifest({
        properties: withFirmware,
        model: {
          entry: 'model.js',
          debug: {
            ...validDebug,
            exceptionFilters: [
              { id: 'bkpt', title: 'A' },
              { id: 'bkpt', title: 'B' },
            ],
          },
        },
      }),
    );
    expect(codesOf(dupFilters)).toEqual(['package/invalid-manifest']);
    expect(pointersOf(dupFilters)).toEqual(['/model/debug/exceptionFilters/1/id']);

    const missingCap = parseError(
      manifest({
        properties: withFirmware,
        model: {
          entry: 'model.js',
          debug: {
            ...validDebug,
            unknown: 1,
            capabilities: { breakpoints: true, stepInstruction: true, exceptionBreakpoints: true },
          },
        },
      }),
    );
    expect(codesOf(missingCap)).toEqual(['schema/missing-field']);
    expect(pointersOf(missingCap)).toEqual(['/model/debug/capabilities/disassembly']);
  });
});
