// CT117E 2.0.7 timing probes for the browser comparison. The ordinary reaction
// mechanism subscribes to the same resources a device observing the board would.
import { createDeviceBuilder, types } from '../../dist/model.js';

export function withTimingProbes(model, wires) {
  const b = createDeviceBuilder({ name: 'ParkingTimingProbes' });
  for (const name of ['fusedWire16', 'fusedWire5'])
    b.state({ name, type: types.number, initial: 0 });
  b.memory({ name: 'sys', length: 0x1000 });
  b.channel({ name: 'auditEvents', direction: 'output', type: types.number, capacity: 16384 });
  // The G431 model uses SCB_STATE + 0xb4 for depth and +0xb8 for the exception stack.
  // Index depth - 1 is the same slot the firmware reads through ICSR.VECTACTIVE.
  function activeException(body) {
    const depth = body.load32le('sys', body.constant(types.number, 0x1b4));
    return body.select(
      types.number,
      body.greaterThan(depth, body.constant(types.number, 0)),
      (yes) =>
        yes.load32le(
          'sys',
          yes.add(
            yes.constant(types.number, 0x1b8),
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
  if (wires) probes.push(['fusedWire16', 0], ['fusedWire5', 1]);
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
  const declarations = b
    .finish()
    .declarations.filter((d) => !['sys', 'fusedWire16', 'fusedWire5'].includes(d.name));
  return { ...model, declarations: [...model.declarations, ...declarations] };
}
