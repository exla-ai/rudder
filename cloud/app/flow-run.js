// The Agent Flow canvas's Run flow button (flow-screen.js).
//
// Stop always works while a run is active. Run needs the saved canvas loaded
// and at least one agent on it: before the load the canvas is empty, and
// running would first save that empty canvas over the user's flow; with no
// agents the home refuses the run.
export function runButton({ loaded, active, agents, busy }) {
  if (active) return { label: "Stop", accent: false, disabled: busy, title: "" };
  const title = loaded && agents === 0 ? "Add an agent to the canvas first" : "";
  return { label: "Run flow", accent: true, disabled: busy || !loaded || agents === 0, title };
}
