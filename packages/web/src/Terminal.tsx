import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as Xterm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

/** Injected by the Electron preload. Absent in a browser, which is the whole
 *  feature detect: the terminal needs a real pty, so it is desktop-only. */
type Bridge = {
  isDesktop: true;
  term: {
    spawn: (
      id: string,
      cols: number,
      rows: number,
      kind?: "shell" | "agent",
    ) => Promise<{
      cwd: string;
      shell: string;
      replay: string;
      reattached: boolean;
      /** True when this process was started against a different workspace or
       *  before a credential existed, so it will answer 401 until restarted. */
      stale?: boolean;
      /** Set when the terminal could not start. */
      error?: string;
      needsAgent?: boolean;
      /** True when nothing started because no project folder has been chosen.
       *  A different fix from a missing agent, so a different button. */
      needsProject?: boolean;
    }>;
    write: (id: string, data: string) => void;
    resize: (id: string, cols: number, rows: number) => void;
    kill: (id: string) => Promise<boolean>;
    /** Whether this pty predates the workspace the window is now in. Asked
     *  again whenever main says the ground moved, because a pane cannot
     *  decide this once at mount and be right afterwards. */
    isStale: (id: string) => Promise<boolean>;
    onEnvChanged: (cb: () => void) => () => void;
    onData: (cb: (id: string, data: string) => void) => () => void;
    onExit: (cb: (id: string, code: number) => void) => () => void;
  };
  server?: {
    get: () => Promise<string | null>;
    /** The workspace id matters as much as the address: one server can answer
     *  to several names, and a credential belongs to the workspace. */
    set: (url: string | null, workspaceId?: string) => Promise<string | null>;
  };
  notify?: {
    show: (n: { title: string; body?: string; channelId?: string }) => Promise<boolean>;
    badge: (count: number) => Promise<boolean>;
    onOpen: (cb: (channelId: string) => void) => () => void;
  };
  appVersion?: () => Promise<string>;
  project?: {
    get: () => Promise<{
      dir: string;
      chosen: boolean;
      packaged: boolean;
      server?: string | null;
      /** The pointer the folder itself carries, if any. A claim by whoever
       *  wrote it — never acted on without a person saying so. */
      config?: ProjectConfig | null;
      isRepo?: boolean;
    }>;
    choose: () => Promise<{ dir: string; changed: boolean; config?: ProjectConfig | null; isRepo?: boolean }>;
    pick?: () => Promise<{
      dir: string | null;
      cancelled: boolean;
      config?: ProjectConfig | null;
      isRepo?: boolean;
    }>;
    bind?: (opts: { dir: string; write?: boolean; workspace?: string }) => Promise<{
      ok: boolean;
      dir?: string;
      wrote?: boolean;
      error?: string;
    }>;
  };
  agent?: {
    command?: (patch?: { command: string; args: string[] } | null) => Promise<{
      configured: { command: string; args: string[] } | null;
      resolved: { command: string; args: string[] } | null;
      presets: { id: string; label: string; cmd: { command: string; args: string[] }; installed: boolean }[];
    }>;
    setToken?: (token: string | null, expiresAt?: string) => Promise<boolean>;
    hasToken?: () => Promise<boolean>;
    /** Held, and whether it is near enough to expiry to replace now. */
    tokenStatus?: () => Promise<{ has: boolean; expiresAt: string | null; renew: boolean }>;
    mcp?: (action?: "connect") => Promise<{
      dir: string;
      file: string;
      exists: boolean;
      connected: boolean;
      needsProject?: boolean;
      server: string;
      command: string;
      bundle: string;
      bundleExists: boolean;
    }>;
  };
  onFullscreen?: (cb: (full: boolean) => void) => () => void;
  screen?: {
    sources: () => Promise<{
      sources?: { id: string; name: string; thumbnail: string; isScreen: boolean }[];
      error?: string;
      status?: string;
    }>;
    pick: (id: string) => Promise<boolean>;
    openSettings: () => Promise<boolean>;
  };
};

/** What a project folder may say about itself: which workspace it belongs
 *  to. Never a credential — see the writer in the main process. */
export type ProjectConfig = { server: string; workspace?: string };

export const bridge = (): Bridge | null =>
  (globalThis as unknown as { bulletz?: Bridge }).bulletz ?? null;

const THEME = {
  background: "#0d1017",
  foreground: "#e4e8f1",
  cursor: "#5b9cff",
  selectionBackground: "#243044",
  black: "#1a1f2e",
  red: "#ff6b6b",
  green: "#4fd1a5",
  yellow: "#ffb454",
  blue: "#5b9cff",
  magenta: "#b78cff",
  cyan: "#56c8d8",
  white: "#c7cedd",
  brightBlack: "#5b6478",
  brightRed: "#ff8787",
  brightGreen: "#6ee7b7",
  brightYellow: "#ffc777",
  brightBlue: "#82b1ff",
  brightMagenta: "#c9a9ff",
  brightCyan: "#7ddce8",
  brightWhite: "#f0f3f8",
};

export function TerminalPane({
  id,
  kind = "shell",
  autoFocus = false,
  onReady,
}: {
  id: string;
  /** "agent" runs the configured coding agent instead of a login shell. The
   *  pane is identical either way — a pty is a pty — which is the point: the
   *  agent gets its own interface rather than one we invented for it. */
  kind?: "shell" | "agent";
  autoFocus?: boolean;
  /** Hands back a writer so other parts of the app can type into this
   *  session — sending a highlighted message to the agent, for instance. */
  /** The writer refuses while the session is stale, so a caller must look at
   *  what it returns rather than assume the text landed. */
  onReady?: (write: ((data: string) => boolean) | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [cwd, setCwd] = useState<string>("");
  const [exited, setExited] = useState<number | null>(null);
  const [reattached, setReattached] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [needsProject, setNeedsProject] = useState(false);
  const [needsAgent, setNeedsAgent] = useState(false);
  const [stale, setStale] = useState(false);
  // The writer handed out below is made once, at spawn, so it cannot close
  // over the state — it reads the ref instead.
  const staleRef = useRef(false);
  // Bumping this tears the view down and builds a fresh one, which is what a
  // restart is: the old pty is already gone, so spawn makes a new shell.
  const [generation, setGeneration] = useState(0);
  const api = bridge();
  // onData closes over the first render, so read the live value from a ref.
  const exitedRef = useRef<number | null>(null);
  exitedRef.current = exited;

  useEffect(() => {
    if (!api || !host.current) return;
    setCwd("");
    exitedRef.current = null;
    setExited(null);
    setReattached(false);
    setStartError(null);
    setNeedsProject(false);
    setNeedsAgent(false);

    const term = new Xterm({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: true,
      disableStdin: true,
      allowProposedApi: true,
      theme: THEME,
      scrollback: 10_000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    if (autoFocus) term.focus();

    let disposed = false;
    const offData = api.term.onData((tid, data) => {
      if (tid === id) term.write(data);
    });
    const offExit = api.term.onExit((tid, code) => {
      if (tid !== id) return;
      exitedRef.current = code;
      setExited(code);
      onReady?.(null);
      // Say so in the terminal, the way a terminal would.
      term.write(`\r\n\x1b[90m[process exited with code ${code} — press Enter to start a new shell]\x1b[0m\r\n`);
    });

    const showStartError = (message: string) => {
      setStartError(message);
      term.write(`\r\n\x1b[33m${message}\x1b[0m\r\n`);
    };

    void api.term.spawn(id, term.cols, term.rows, kind).then((info) => {
      if (disposed) return;
      if (info.error) {
        setNeedsProject(Boolean(info.needsProject));
        setNeedsAgent(Boolean(info.needsAgent));
        showStartError(info.error);
        return;
      }
      term.options.disableStdin = false;
      setCwd(info.cwd);
      // Hand back the output this view missed, so a reload resumes the session
      // instead of staring at a blank screen with a live job behind it.
      if (info.replay) term.write(info.replay);
      setReattached(info.reattached);
      setStale(Boolean(info.stale));
      staleRef.current = Boolean(info.stale);
      // Expose a writer so a highlighted message can be sent straight in — and
      // one that refuses while this session belongs to another workspace.
      // Feeding one team's message to an agent holding another team's
      // credential is the mistake the stale badge exists to prevent, and a
      // badge alone only prevents it for someone who happens to look.
      onReady?.((data: string) => {
        if (staleRef.current || exitedRef.current !== null) return false;
        api.term.write(id, data);
        return true;
      });
    }).catch((error: unknown) => {
      if (!disposed) {
        const detail = error instanceof Error ? error.message : String(error);
        showStartError(`Could not start the terminal. ${detail}`);
      }
    });

    term.onData((d) => {
      if (exitedRef.current !== null) {
        // The shell is gone; keystrokes would go nowhere. Enter restarts.
        if (d === "\r") setGeneration((g) => g + 1);
        return;
      }
      api.term.write(id, d);
    });

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        api.term.resize(id, term.cols, term.rows);
      } catch {
        /* element detached mid-resize */
      }
    });
    ro.observe(host.current);

    return () => {
      disposed = true;
      onReady?.(null);
      ro.disconnect();
      offData();
      offExit();
      // Deliberately NOT killing the pty: this view is going away, the shell
      // is not. It is torn down only on an explicit kill or window close.
      term.dispose();
    };
  }, [api, id, kind, autoFocus, onReady, generation]);

  // Re-ask whenever main says the workspace, credential or folder moved. The
  // answer cannot be settled at mount: switching workspace reloads the window,
  // the pane reattaches straight away, and the switch itself only lands once
  // the new workspace has answered /me.
  useEffect(() => {
    const b = bridge();
    if (!b?.term?.onEnvChanged || !b.term.isStale) return;
    const recheck = () =>
      void b.term.isStale(id).then((v) => {
        setStale(v);
        staleRef.current = v;
      });
    recheck();
    return b.term.onEnvChanged(recheck);
  }, [id, generation]);

  if (!api) {
    return (
      <div className="term-unavailable">
        <div className="term-unavailable-title">Terminal requires the desktop app</div>
        <div className="term-unavailable-body">
          A real pty cannot run in a browser tab. Run <code>npm run dev:desktop</code> to get the
          terminal, with <code>BULLETZ_TOKEN</code> already in its environment so{" "}
          <code>claude</code> reaches this workspace.
        </div>
      </div>
    );
  }

  return (
    <div className="term-wrap">
      <div className="term-bar">
        <span className={`term-dot${startError ? " off" : ""}`} />
        <span className="term-cwd" role="status">
          {needsProject
            ? "no project folder"
            : needsAgent
              ? "no agent configured"
              : startError
                ? "terminal failed to start"
                : cwd || "starting…"}
        </span>
        {reattached && exited === null && <span className="term-reattached">reattached</span>}
        {stale && exited === null && (
          // A running process cannot be handed a new environment, so the only
          // honest options are to say so and offer the restart.
          <>
            <span className="term-exit">started before the current workspace</span>
            <button
              className="term-restart"
              onClick={() => {
                // Remounting alone would reattach to the same stale process,
                // so it has to actually end first — and be *known* to have
                // ended before the remount asks for a pty by the same id.
                void api?.term.kill(id).then(() => {
                  setStale(false);
                  staleRef.current = false;
                  setGeneration((g) => g + 1);
                });
              }}
            >
              Restart
            </button>
          </>
        )}
        {startError && needsProject && (
          // One click fixes this one, so offer the click rather than a
          // sentence about where the setting lives.
          <>
            <span className="term-exit">no folder chosen</span>
            <button
              className="term-restart"
              onClick={() => {
                void bridge()
                  ?.project?.choose?.()
                  .then((r) => {
                    if (r?.changed) setGeneration((g) => g + 1);
                  });
              }}
            >
              Choose a folder…
            </button>
          </>
        )}
        {startError && needsAgent && (
          // Restarting cannot help until a command exists, so point at the
          // thing that can.
          <span className="term-exit">Settings → Agent</span>
        )}
        {startError && !needsProject && !needsAgent && (
          <button className="term-restart" onClick={() => setGeneration((g) => g + 1)}>
            Retry
          </button>
        )}
        {exited !== null && (
          <>
            <span className="term-exit">exited {exited}</span>
            <button className="term-restart" onClick={() => setGeneration((g) => g + 1)}>
              Restart
            </button>
          </>
        )}
      </div>
      <div className="term-host" ref={host} />
    </div>
  );
}
