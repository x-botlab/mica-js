// CT117E 2.0.7 timing probes for the browser comparison. The ordinary reaction
// mechanism subscribes to the same resources a device observing the board would.
import { createDeviceBuilder, types } from '../../dist/model.js';

export function withTimingProbes(model, wires, { wires: { wr, pc5 }, exception }) {
  const b = createDeviceBuilder({ name: 'ParkingTimingProbes' });
  const imported = [wr, pc5, exception.memory];
  for (const name of imported)
    if (!model.declarations.some((d) => d.name === name))
      throw Error('Probe resource missing from model: ' + name);
  for (const name of [wr, pc5]) b.state({ name, type: types.number, initial: 0 });
  // The builder needs a symbolic memory reference. The final model retains its own allocation.
  b.memory({ name: exception.memory, length: 1 });
  b.channel({ name: 'auditEvents', direction: 'output', type: types.number, capacity: 16384 });
  // Index depth - 1 is the same slot the firmware reads through ICSR.VECTACTIVE.
  function activeException(body) {
    const depth = body.load32le(exception.memory, body.constant(types.number, exception.depth));
    return body.select(
      types.number,
      body.greaterThan(depth, body.constant(types.number, 0)),
      (yes) =>
        yes.load32le(
          exception.memory,
          yes.add(
            yes.constant(types.number, exception.stack),
            yes.multiply(
              yes.subtract(depth, yes.constant(types.number, 1)),
              yes.constant(types.number, 4),
            ),
          ),
        ),
      (no) => no.constant(types.number, 0),
    );
  }
  b.derived({ name: 'auditVector', type: types.number }, (body) =>
    body.returnValue(activeException(body)),
  );
  const probes = [['auditVector', 2]];
  if (wires) probes.push([wr, 0], [pc5, 1]);
  for (const [name, id] of probes) {
    b.reaction(
      {
        name: name + 'Change',
        sourcePath: [name],
        sourceType: types.number,
        previous: 'previous',
        current: 'current',
        captures: [],
      },
      {},
      (body, { current }) => {
        body.if(body.greaterThanOrEqual(body.now(), body.constant(types.number, 1e12)), (edge) => {
          edge.send('auditEvents', edge.add(current, edge.constant(types.number, id * 4096)));
        });
      },
    );
  }
  const declarations = b.finish().declarations.filter((d) => !imported.includes(d.name));
  return { ...model, declarations: [...model.declarations, ...declarations] };
}
