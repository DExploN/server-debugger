export function gate() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    wait() {
      entered.resolve();
      return release.promise;
    },
  };
}
