import { useState } from "react";
import { Icon } from "../ui/Icon.jsx";
import { ConfirmDialog } from "../ui/ConfirmDialog.jsx";
import { useSystemStatus } from "../../context/SystemStatusContext.jsx";
import { useToast } from "../../context/ToastContext.jsx";
import { readBootInfo, restartServer, waitForRestart } from "../../api/server.js";

/**
 * Restart the backend process.
 *
 * This is different from Shutdown, which only pauses the gateway: Restart
 * really stops the server process and brings it back up. In-flight requests
 * are dropped and in-memory state (cooldowns, sessions) resets; saved
 * configuration is kept. The button stays busy until the new process answers.
 */
export function RestartControl() {
  const { reload } = useSystemStatus();
  const toast = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const run = async () => {
    setRestarting(true);
    try {
      const before = await readBootInfo().catch(() => null);
      await restartServer();
      toast.info("Restarting the server…");
      const back = await waitForRestart(before);
      if (back) {
        toast.success("Server restarted");
        await reload();
      } else {
        toast.error("Server did not come back within 2 minutes", {
          detail: "Check the host's dashboard or logs. If the process is not supervised, start it again manually."
        });
      }
    } catch (e) {
      toast.error("Could not restart the server", { detail: e?.message || "Request failed" });
    } finally {
      setRestarting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="btn"
        onClick={() => setConfirmOpen(true)}
        disabled={restarting}
        title={restarting ? "Restarting…" : "Restart the backend server process"}
      >
        {restarting ? <span className="spinner" aria-hidden="true" /> : <Icon name="refresh" size={14} />}
        <span className="nowrap">{restarting ? "Restarting…" : "Restart"}</span>
      </button>

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        // Not awaited: the dialog closes at once and the button itself shows the progress.
        onConfirm={() => { run(); }}
        title="Restart the server?"
        confirmLabel="Restart"
        destructive
        body={
          <p>
            The server process will stop and start again. Requests in flight are dropped and in-memory state
            (cooldowns, sessions) is reset. Saved configuration is kept. The Control Panel reconnects by itself
            once the server is back, usually within a minute.
          </p>
        }
      />
    </>
  );
}
