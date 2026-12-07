export function createCircuitBreaker({ failures = 3, openMs = 30_000, clock = Date.now } = {}) {
  let state = "CLOSED";
  let consecutiveFailures = 0;
  let openedAt = 0;
  let probing = false;

  function currentState() {
    if (state === "OPEN" && clock() - openedAt >= openMs) {
      state = "HALF_OPEN";
      probing = false;
    }
    return state;
  }

  return {
    state: currentState,
    beforeRequest() {
      const current = currentState();
      if (current === "OPEN") return false;
      if (current === "HALF_OPEN") {
        if (probing) return false;
        probing = true;
      }
      return true;
    },
    success() {
      state = "CLOSED";
      consecutiveFailures = 0;
      probing = false;
    },
    failure() {
      consecutiveFailures += 1;
      probing = false;
      if (state === "HALF_OPEN" || consecutiveFailures >= failures) {
        state = "OPEN";
        openedAt = clock();
      }
    },
  };
}
