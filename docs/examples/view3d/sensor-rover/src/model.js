function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function create(ctx) {
  let gripOn = false;
  let gainNorm = 0.5;
  let lastGripApplied = false;
  let stepCount = 0;

  let telemetry = {
    gripOn: false,
    weldAttached: false,
    gainNorm: 0.5,
    frontRangeMm: 2000,
    uwbNearestMm: 0,
    thermalVal: 0,
    magUt: 0,
    satellites: 12,
    ftForceN: 0,
    camPreviewRgb: [20, 26, 36],
  };

  return {
    methods: {
      getTelemetry: () => telemetry,
    },
    sync(batch) {
      const msgs = batch.outputs['signals'];
      if (msgs && msgs.length > 0) {
        const latest = msgs[msgs.length - 1].value;
        gripOn = Boolean(latest.gripOn);
        gainNorm = Number.isFinite(latest.gainNorm) ? latest.gainNorm : 0.5;
      }
    },
    syncPhysics() {
      const phys = ctx.physics;
      if (phys === undefined) return;
      stepCount += 1;

      if (
        gripOn !== lastGripApplied ||
        (gripOn && !telemetry.weldAttached && stepCount % 25 === 0)
      ) {
        lastGripApplied = gripOn;
        const weld = phys.setWeld?.('magnet', gripOn);
        if (weld !== undefined) {
          telemetry = { ...telemetry, gripOn, weldAttached: weld.attached };
        }
      }

      // Deadzone around 0.5 knob center so rover holds steady over cargo by default
      const delta = gainNorm - 0.5;
      const targetVel = Math.abs(delta) < 0.06 ? 0 : clamp(delta * 4.0, -2.0, 2.0);
      phys.setActuator('left-motor', targetVel);
      phys.setActuator('right-motor', targetVel);

      if (stepCount % 100 === 0) {
        const lidar = phys.readRayArray?.('lidar');
        const cam = phys.readCamera?.('frontCam');
        const mag = phys.readMagneticField?.('coil');
        const gnss = phys.readGnss?.('gnss');
        const ft = phys.readForceTorque?.('armFt');
        const therm = phys.readScalarField?.('therm');
        const uwb = phys.readBeacon?.('uwb');
        const weld = phys.readWeld?.('magnet');

        const frontIdx = lidar !== undefined ? Math.floor(lidar.azimuthCount / 2) : 0;
        const frontRangeMm =
          lidar !== undefined ? Math.round(lidar.distancesMm[frontIdx] ?? 2000) : 2000;
        const camCenter =
          cam !== undefined
            ? (Math.floor(cam.height / 2) * cam.width + Math.floor(cam.width / 2)) * 3
            : 0;
        const camPreviewRgb =
          cam !== undefined && cam.data.length >= camCenter + 3
            ? [cam.data[camCenter], cam.data[camCenter + 1], cam.data[camCenter + 2]]
            : [20, 26, 36];

        telemetry = {
          gripOn,
          weldAttached: weld?.attached ?? false,
          gainNorm: Number(gainNorm.toFixed(2)),
          frontRangeMm,
          uwbNearestMm: Math.round(uwb?.detections[0]?.distanceMm ?? 0),
          thermalVal: Number((therm?.value ?? 0).toFixed(1)),
          magUt: Number((mag?.magnitudeUt ?? 0).toFixed(1)),
          satellites: gnss?.satellites ?? 0,
          ftForceN: Number((ft ? Math.hypot(...ft.forceN) : 0).toFixed(2)),
          camPreviewRgb,
        };
        ctx.events.onDidTelemetry.fire(telemetry);
      }
    },
    dispose() {},
  };
}
