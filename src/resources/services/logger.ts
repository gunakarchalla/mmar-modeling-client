import { useLogStore, type SnackbarSeverity } from "@/resources/store/logStore";

/**
 * Logging entry point for framework-agnostic code (the engine and the services), so
 * they never import a store directly. It forwards to `logStore`, which has two separate
 * outlets: the log window and the snackbar.
 *
 * - `log` writes a line to the log window only.
 * - `notify` shows the snackbar only.
 * - `error` is for a failure the user should hear about: an "error" line in the log
 *   window AND the error snackbar.
 */
export const logger = {
  log: (value: string, status: string): void => useLogStore.getState().log(value, status),
  notify: (message: string, severity: SnackbarSeverity): void => useLogStore.getState().notify(message, severity),
  error: (message: string): void => {
    const store = useLogStore.getState();
    store.log(message, "error");
    store.notify(message, "error");
  },
};

export type Logger = typeof logger;
