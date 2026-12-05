export function create(ctx) {
  let led = 0;
  return {
    methods: {
      getLedState: () => led,
      setLedState(value) {
        led = value;
        ctx.events.onDidLed.fire(led);
        return null;
      },
    },
    sync() {},
    dispose() {},
  };
}
