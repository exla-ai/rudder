// Cloud sends the project list before the first workspace RPC on a control
// connection. Keep that order across the asynchronous vault refresh, including
// when a second list arrives and its refresh is throttled.
export function createProjectControl({ refresh, reconcile, handleRpc }) {
  let applied = Promise.resolve();
  return {
    update(repos) {
      const apply = async () => {
        await refresh();
        reconcile(repos);
      };
      // Each list is a full snapshot. A failed update rejects its own callers
      // but the next list can still establish the current projects.
      applied = applied.then(apply, apply);
      return applied;
    },
    rpc(method, params, signal) {
      const dispatch = () => handleRpc(method, params, signal);
      // Machine-wide calls and independent RPCs need not wait on one another.
      return params.workspaceId == null ? dispatch() : applied.then(dispatch);
    },
  };
}
