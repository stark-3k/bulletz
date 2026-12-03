import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Decision, Event, Note, Task, Channel } from "@bulletz/shared";
import { githubLink, isGitHubMessage } from "@bulletz/shared/github";
import { Api, ApiError, apiServer, auth, bootstrap, type Constraint, type Presence, type Project } from "./api.ts";
import { ensureAgentCredential } from "./agentCredential.ts";
import { ProjectSetup, hasSkippedProject } from "./ProjectSetup.tsx";
import { parseInvite, inviteFromLocation, clearInviteFromLocation, holdInvite } from "./invites.ts";
import { Markdown } from "./Markdown.tsx";
import { Settings } from "./Settings.tsx";
import { Connect, ServerPicker, Startup, Unreachable } from "./ServerPicker.tsx";
import { NotificationBell, type LocalNotification } from "./Notifications.tsx";
import { checkForUpdate, dismissUpdate } from "./updates.ts";
import { clearServer, probeServer, resolveServer, setServer, type Probe } from "./server.ts";
import {
  activeAccount,
  beginAddWorkspace,
  clearLegacyToken,
  endAddWorkspace,
  isAddingWorkspace,
  legacyToken,
  removeAccount,
  upsertAccount,
} from "./accounts.ts";
import { WorkspaceMenu } from "./WorkspaceMenu.tsx";
import { Onboarding, type OnboardingState } from "./Onboarding.tsx";
import {
  TerminalPane,
  bridge,
} from "./Terminal.tsx";
import { Widget, type WidgetRow } from "./Widget.tsx";
import { Apps } from "./Apps.tsx";
import { useVoice } from "./Voice.tsx";
import { VoiceBar } from "./VoiceBar.tsx";
import logoUrl from "../public/logo.svg";
import markUrl from "../public/mark.svg";

const initials = (h: string) => h.replace(/^agent-/, "").slice(0, 2).toUpperCase();
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const chatDateTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function ChatTimestamp({ value, className }: { value: string; className?: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  return (
    <time className={className} dateTime={date.toISOString()}>
      {chatDateTime.format(date)}
    </time>
  );
}

/**
 * Who wrote the message a tombstone replaces, and who took it down.
 *
 * The tombstone's own actor is whoever deleted it, so rendering that handle
 * puts an admin's name where the author's used to be — the channel would read
 * as though the admin had written and then retracted someone else's message.
 * The payload carries the authorship for exactly this.
 */
/** Owners and admins may take any message down. Mirrors the server's
 *  `moderate` capability — the server is the one that enforces it; this only
 *  decides whether to offer the button. */
const CAN_MODERATE = new Set(["owner", "admin"]);
const moderates = (me: { role?: string }) => CAN_MODERATE.has(me.role ?? "");

function tombstone(e: Event): { who: string | undefined; note: string } {
  const p = e.payload as { author_handle?: string; removed_by_handle?: string } | undefined;
  const who = p?.author_handle ?? e.actor_handle;
  return {
    who,
    note: p?.removed_by_handle ? `message removed by ${p.removed_by_handle}` : "message deleted",
  };
}

/** Shown only to the person who asked. These used to be posted into the
 *  channel, so a missing local session on one laptop became a message the
 *  whole team read. */
const AGENT_UNAVAILABLE = {
  "no-session": "No agent session running. Open or start an Agent tab below, then ask again.",
  // Naming the fix matters: the session is right there and looks alive, so
  // "no agent" would read as a lie.
  stale: "The agent session below was started against a different workspace. Restart it from the Agent tab and ask again.",
} as const;

export function App() {
  // Dev-only probe: an error boundary nobody has ever tripped is a liability,
  // and a boundary can only catch a throw that happens DURING a render — so
  // this throws from one. window.__bulletzCrash() in the console.
  const [crash, setCrash] = useState(false);
  if (import.meta.env.DEV) {
    (globalThis as unknown as { __bulletzCrash?: () => void }).__bulletzCrash = () =>
      setCrash(true);
  }
  if (crash) throw new Error("simulated render failure (dev crash probe)");

  // The active workspace supplies the credential. `bulletz.token` is the
  // pre-accounts single sign-in, kept as a fallback so upgrading does not log
  // anyone out — it is converted into an account as soon as we know whose it
  // is. VITE_BULLETZ_TOKEN is a local-development convenience only, stripped
  // from every production build.
  const [token, setToken] = useState(() =>
    // Mid-add there is deliberately no credential: the point is to obtain one
    // for a server the signed-in account knows nothing about.
    isAddingWorkspace()
      ? ""
      : (activeAccount()?.token ??
        legacyToken() ??
        (import.meta.env.VITE_BULLETZ_TOKEN as string | undefined) ??
        ""),
  );
  /** Set while adding a second workspace: the sign-in screen is shown over a
   *  session that is still perfectly valid, so cancelling must return to it. */
  const [addingWorkspace, setAddingWorkspace] = useState(() => isAddingWorkspace());
  const [me, setMe] = useState<{ id: string; handle: string; kind: string; role: string } | null>(null);
  /** This workspace has no folder yet and nobody has waved the question away. */
  const [needsProject, setNeedsProject] = useState(false);
  const [authErr, setAuthErr] = useState("");
  const [probe, setProbe] = useState(0);
  const [connection, setConnection] = useState<Probe | null>(null);
  const [sessionError, setSessionError] = useState("");

  useEffect(() => {
    if (!apiServer) return;
    const controller = new AbortController();
    void probeServer(apiServer, controller.signal).then((result) => {
      if (!controller.signal.aborted) setConnection(result);
    });
    return () => controller.abort();
  }, [probe]);

  const api = useMemo(() => (token ? new Api(token) : null), [token]);
  const ready = connection?.ok === true && !connection.needsSetup;

  useEffect(() => {
    if (!api || !ready) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const { actor } = await api.me(AbortSignal.any([signal, AbortSignal.timeout(6000)]));
        if (signal.aborted) return;
        if (!actor?.id || !actor.workspace_id) throw new Error("Invalid session response.");

        const b = bridge();
        // The terminal must see the selected workspace before it first renders.
        await b?.server?.set(api.baseUrl, actor.workspace_id);
        if (signal.aborted) return;
        const info = await b?.project?.get();
        if (signal.aborted) return;

        const previous = activeAccount();
        const account = upsertAccount({
          serverUrl: api.baseUrl,
          token: api.authToken,
          workspaceId: actor.workspace_id,
          workspaceName: previous?.workspaceId === actor.workspace_id ? previous.workspaceName : "Workspace",
          handle: actor.handle,
          actorId: actor.id,
          role: actor.role,
        });
        clearLegacyToken();
        endAddWorkspace();
        setAddingWorkspace(false);
        setNeedsProject(Boolean(
          info && !info.chosen && b?.project?.pick && b.project.bind && !hasSkippedProject(account.serverUrl),
        ));
        setMe(actor);
        void ensureAgentCredential(api);

        // The workspace switcher can pick up the latest name after the app opens.
        void api.project(AbortSignal.any([signal, AbortSignal.timeout(6000)])).then((project) => {
          const current = activeAccount();
          if (!signal.aborted && current?.id === account.id && current.workspaceName !== project.name) {
            upsertAccount({ ...current, workspaceName: project.name });
          }
        }).catch(() => {});
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          setAuthErr(e.message);
          clearLegacyToken();
          setToken("");
        } else {
          setSessionError("Could not verify your session. Try again.");
        }
      }
    })();
    return () => controller.abort();
  }, [api, ready]);

  const retry = () => {
    setConnection(null);
    setSessionError("");
    setProbe((n) => n + 1);
  };
  const cancelAdd = addingWorkspace ? () => {
    endAddWorkspace();
    clearServer();
    location.reload();
  } : undefined;

  if (!apiServer) {
    return <Connect onConnected={() => location.reload()} onCancel={cancelAdd} />;
  }
  if (sessionError || connection?.ok === false) {
    return (
      <Unreachable
        server={apiServer}
        error={connection?.ok === false ? connection.error : sessionError}
        onRetry={retry}
        onCancel={cancelAdd}
      />
    );
  }
  if (!connection) return <Startup>Connecting to the server…</Startup>;
  if (connection.needsSetup) {
    return (
      <Setup
        onDone={(t) => {
          setConnection({ ...connection, needsSetup: false });
          setToken(t);
        }}
      />
    );
  }

  if (api && !me) return <Startup>Checking your session…</Startup>;
  if (!api || !me || addingWorkspace) {
    return (
      <Auth
        error={authErr}
        onCancel={cancelAdd}
        onSubmit={(t) => {
          setAuthErr("");
          if (t === token) {
            endAddWorkspace();
            setAddingWorkspace(false);
            return;
          }
          setMe(null);
          setToken(t);
        }}
      />
    );
  }
  if (needsProject) {
    return (
      <ProjectSetup
        server={resolveServer()}
        workspaceName={activeAccount()?.workspaceName ?? "this workspace"}
        onDone={() => setNeedsProject(false)}
      />
    );
  }

  /** Sign out of the workspace in view. Other workspaces stay signed in —
   *  leaving one team is not leaving all of them — and the most recent
   *  survivor becomes active. */
  const signOut = () => {
    // Revoke server-side first, but never let a failed call strand someone on
    // a screen they are trying to leave: the local credential goes either way.
    //
    // The agent's credential goes with it. Leaving one behind meant a bearer
    // token on disk outliving the login that authorised it — still posting as
    // the agent long after the person had signed out, which on a shared or
    // handed-over machine is the whole problem. Revoked server-side so a copy
    // taken from the file is dead too, then cleared locally.
    void api
      .revokeAgentToken()
      .catch(() => {})
      .finally(() => void bridge()?.agent?.setToken?.(null));
    void api.logout().catch(() => {});
    const current = activeAccount();
    const next = current ? removeAccount(current.id) : null;
    clearLegacyToken();
    setMe(null);
    setAuthErr("");
    if (next) {
      // Switching servers means a different socket, cache and event stream;
      // reload rather than re-point them.
      location.reload();
      return;
    }
    setToken("");
  };

  return (
    <Workspace
      api={api}
      me={me}
      onSignOut={signOut}
      onAddWorkspace={() => {
        beginAddWorkspace();
        setAddingWorkspace(true);
      }}
    />
  );
}

/** Sign-in. Three ways in, because three different things need to get in: a
 *  person with a password, a person holding an invite, and an agent or dev
 *  holding a long-lived token. */

/** First run. Without this the only way to create a workspace was a seed
 *  script in a terminal, which is fine for whoever wrote it and a dead end
 *  for everyone else. The endpoint closes itself once a workspace exists. */
function Setup({ onDone }: { onDone: (token: string) => void }) {
  const [workspace, setWorkspace] = useState("");
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await bootstrap.create({
        workspace: workspace.trim(),
        handle: handle.trim(),
        password,
      });
      onDone(r.token);
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={(e) => void submit(e)}>
        <h1>
          <img className="logo-mark" src={logoUrl} alt="bulletz.ai" />
        </h1>
        <p>Nobody has set up this server yet. You will be its owner.</p>
        {err && <div className="auth-err">{err}</div>}
        <label htmlFor="ws">Workspace name</label>
        <input id="ws" value={workspace} onChange={(e) => setWorkspace(e.target.value)} placeholder="Acme engineering" autoFocus />
        <label htmlFor="h">Your handle</label>
        <input id="h" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="your-handle" />
        <label htmlFor="p">Password</label>
        <input id="p" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="at least 10 characters" />
        <button className="send" type="submit" disabled={busy || password.length < 10 || !workspace.trim() || !handle.trim()}>
          {busy ? "…" : "Create workspace"}
        </button>
        <div className="auth-note">An agent identity and #general are created with it.</div>
        <ServerPicker onChanged={() => location.reload()} />
      </form>
    </div>
  );
}

function Auth({
  error,
  onSubmit,
  onCancel,
}: {
  error: string;
  onSubmit: (t: string) => void;
  onCancel?: (() => void) | undefined;
}) {
  const [mode, setMode] = useState<"login" | "invite" | "token" | "reset">(() =>
    inviteFromLocation() ? "invite" : "login",
  );
  /** What the link says it is for, so nobody is asked to choose a password
   *  before being told whose workspace they are joining. */
  const [invited, setInvited] = useState<{ workspace: string; role: string } | null>(null);
  const [handle, setHandle] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  /**
   * Take an invite however it arrives: a link, or a bare code.
   *
   * A link names its own server, and following one is a deliberate act of
   * pointing this window somewhere — so it reloads rather than quietly
   * swapping the API base under a half-filled form.
   */
  const takeInvite = useCallback((raw: string) => {
    const parsed = parseInvite(raw);
    if (!parsed) {
      setCode(raw);
      return;
    }
    setCode(parsed.code);
    if (parsed.server && parsed.server !== resolveServer()) {
      // Pointing the window at another server has to happen on a reload — the
      // API base is read once at startup. The code travels in session storage
      // rather than the URL because the packaged renderer runs from file://,
      // where a path is the filesystem and not a route.
      setServer(parsed.server);
      holdInvite(parsed.code);
      location.reload();
      return;
    }
    void auth.peekInvite(parsed.code).then(setInvited);
  }, []);

  // Opened by following a link: read it, then take it out of the address bar
  // so a reload does not re-open an invite that has since been spent.
  useEffect(() => {
    const fromLink = inviteFromLocation();
    if (!fromLink) return;
    setCode(fromLink);
    clearInviteFromLocation();
    void auth.peekInvite(fromLink).then(setInvited);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      if (mode === "token") {
        if (token.trim()) onSubmit(token.trim());
      } else if (mode === "login") {
        const r = await auth.login(handle.trim(), password);
        onSubmit(r.token);
      } else if (mode === "reset") {
        const r = await auth.reset(code.trim(), password);
        onSubmit(r.token);
      } else {
        const r = await auth.accept({
          code: code.trim(),
          handle: handle.trim(),
          password,
          ...(email.trim() ? { email: email.trim() } : {}),
        });
        onSubmit(r.token);
      }
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={(e) => void submit(e)}>
        <h1>
          <img className="logo-mark" src={logoUrl} alt="bulletz.ai" />
        </h1>
        <p>
          {onCancel
            ? "Sign in to another workspace. Set its server below first."
            : "The context layer for local coding agents."}
        </p>

        <div className="auth-tabs">
          {(["login", "invite", "reset", "token"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`auth-tab${mode === m ? " active" : ""}`}
              onClick={() => {
                setMode(m);
                setErr("");
              }}
            >
              {m === "login"
                ? "Sign in"
                : m === "invite"
                  ? "Invite"
                  : m === "reset"
                    ? "Reset"
                    : "Token"}
            </button>
          ))}
        </div>

        {(error || err) && <div className="auth-err">{err || error}</div>}

        {mode === "token" ? (
          <>
            <label htmlFor="tok">Workspace or API token</label>
            <input id="tok" value={token} onChange={(e) => setToken(e.target.value)} placeholder="blz_…" autoFocus />
            <div className="auth-note">For agents, the MCP bridge, and local development.</div>
          </>
        ) : mode === "reset" ? (
          <>
            <label htmlFor="rcode">Reset code</label>
            <input id="rcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="blz_r_…" autoFocus />
            <label htmlFor="rpw">New password</label>
            <input
              id="rpw"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="at least 10 characters"
            />
            <div className="auth-note">
              There is no email on this server, so an admin issues the code. Ask one of them in
              Settings → Members. Codes last 2 hours and work once.
            </div>
          </>
        ) : (
          <>
            {mode === "invite" && (
              <>
                {invited && (
                  <p className="invite-for">
                    You have been invited to <strong>{invited.workspace}</strong> as a{" "}
                    {invited.role}. Pick a handle and a password to join.
                  </p>
                )}
                <label htmlFor="code">Invite link or code</label>
                <input
                  id="code"
                  value={code}
                  onChange={(e) => takeInvite(e.target.value)}
                  onPaste={(e) => {
                    // Handled here as well as on change so a pasted link is
                    // acted on whole, rather than once per intermediate value.
                    const text = e.clipboardData.getData("text");
                    if (/^https?:\/\//i.test(text.trim())) {
                      e.preventDefault();
                      takeInvite(text);
                    }
                  }}
                  placeholder="https://…/invite/blz_i_…  or  blz_i_…"
                  autoFocus
                />
              </>
            )}
            <label htmlFor="handle">Handle</label>
            <input
              id="handle"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="your-handle"
              autoFocus={mode === "login"}
            />
            {mode === "invite" && (
              <>
                <label htmlFor="email">Email (optional)</label>
                <input id="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
              </>
            )}
            <label htmlFor="pw">Password</label>
            <input
              id="pw"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === "invite" ? "at least 10 characters" : ""}
            />
          </>
        )}

        <button className="send" type="submit" disabled={busy}>
          {busy
            ? "Signing in…"
            : mode === "invite"
              ? "Create account"
              : mode === "reset"
                ? "Set password"
                : "Sign in"}
        </button>

        {mode === "login" && (
          // There is no register button and there will not be one: accounts
          // come from invites. Saying so beats letting someone hunt for it.
          <div className="auth-note">
            No account? This workspace is invite-only — ask an admin for a code, then open{" "}
            <button type="button" className="linklike" onClick={() => setMode("invite")}>
              Invite
            </button>
            .
          </div>
        )}

        <ServerPicker onChanged={() => location.reload()} />
        {onCancel && (
          <button type="button" className="linklike auth-cancel" onClick={onCancel}>
            Cancel
          </button>
        )}
      </form>
    </div>
  );
}

function Workspace({
  api,
  me,
  onSignOut,
  onAddWorkspace,
}: {
  api: Api;
  me: { id: string; handle: string; kind: string; role: string };
  onSignOut: () => void;
  /** Show the sign-in screen over this session, to join another workspace. */
  onAddWorkspace: () => void;
}) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [events, setEvents] = useState<Event[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [constraints, setConstraints] = useState<Constraint[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  // Archived notes are fetched too: the Notes app offers a toggle for them, and
  // a second round trip to reveal a handful of rows is not worth it.
  const [notes, setNotes] = useState<Note[]>([]);
  const [presence, setPresence] = useState<Presence[]>([]);
  const [widgets, setWidgets] = useState<WidgetRow[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [memOpen, setMemOpen] = useState(() => localStorage.getItem("bulletz.mem") !== "0");
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The pending name while a channel is being created; null when idle. */
  const [newChannel, setNewChannel] = useState<string | null>(null);
  /** Writes into the live agent session. Null while no agent pane is mounted —
   *  which is also how "send to agent" knows whether it can offer itself.
   *  Stored in a ref box because a function in state would be called as an
   *  updater. */
  const [agentWrite, setAgentWriteRaw] = useState<{ fn: ((d: string) => boolean) | null }>({ fn: null });
  const setAgentWrite = useCallback(
    (fn: ((d: string) => boolean) | null) => setAgentWriteRaw({ fn }),
    [],
  );
  /**
   * Type something into the live agent session.
   *
   * Three outcomes, not two, because "nothing happened" has two very
   * different causes and only one of them is fixed by opening a tab. A pty's
   * environment is fixed at spawn, so a session that was running when this
   * window switched workspace still holds the previous team's credential —
   * handing it this team's message is how the two get crossed, and the only
   * honest answer is to decline and say which it is.
   */
  const sendToAgent = useCallback(
    (text: string): "sent" | "no-session" | "stale" => {
      const w = agentWrite.fn;
      if (!w || !text.trim()) return "no-session";
      // Bracketed paste, not raw text. A newline typed into a terminal UI is
      // Enter, so a multi-line prompt written literally would be submitted
      // one line at a time — seven half-questions instead of one. Wrapping it
      // in the paste markers is how a terminal says "this is one block", and
      // every TUI that accepts pasted input understands them.
      const body = text.trim().replace(/\r\n?/g, "\n");
      if (!w(`\x1b[200~${body}\x1b[201~`)) return "stale";
      // Submit separately, once, after the paste has landed.
      setTimeout(() => w("\r"), 60);
      return "sent";
    },
    [agentWrite],
  );

  /**
   * Tell the agent where it is before asking it anything.
   *
   * The previous runner did this with --append-system-prompt, which only one
   * vendor understands. A live session has no such hook — so the context
   * travels in the message itself, which every agent understands because it
   * is just text. Without it the agent is connected to the workspace over MCP
   * and has no idea it should look.
   */
  const framedAsk = useCallback(
    (ask: string, replyTo?: string) => {
      const channel = channels.find((c) => c.id === activeId);
      return [
        `[bulletz] You are connected to this team's workspace over MCP as \`bulletz\`.`,
        `Channel: ${channel?.title ?? "unknown"} (id ${activeId}).`,
        "Call context_pack first — it returns the project summary, the decisions in",
        "force and the active constraints. Use get_channel or search_context for the",
        "surrounding conversation.",
        replyTo
          ? `Answer by calling post_message with channel_id "${activeId}" and reply_to "${replyTo}".`
          : `Answer by calling post_message with channel_id "${activeId}".`,
        "",
        ask,
      ].join("\n");
    },
    [activeId, channels],
  );
  /** Why the last ask did not reach the agent; local to this window. */
  const [agentNotice, setAgentNotice] = useState<string | null>(null);
  const [liveNotifs, setLiveNotifs] = useState<import("@bulletz/shared").Notification[]>([]);
  const [localNotifs, setLocalNotifs] = useState<LocalNotification[]>([]);
  const [unreadByChannel, setUnreadByChannel] = useState<Record<string, { unread: number; mentions: number }>>({});
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const [onboardDismissed, setOnboardDismissed] = useState(
    () => localStorage.getItem("bulletz.onboardDone") === "1",
  );
  const [showArchived, setShowArchived] = useState(
    () => localStorage.getItem("bulletz.showArchived") === "1",
  );
  const [surface, setSurface] = useState<"chat" | "apps">(
    () => (localStorage.getItem("bulletz.surface") as "chat" | "apps") ?? "chat",
  );
  const [connected, setConnected] = useState(false);
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [peerId, setPeerId] = useState<string | null>(null);
  const threadEvent = useRef<((event: Event) => void) | null>(null);
  const showOnboarding = useRef(!onboardDismissed);
  showOnboarding.current = !onboardDismissed;
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeId;
  const visibleChannel = useRef<string | null>(null);
  visibleChannel.current = surface === "chat" ? activeId : null;

  const refreshData = useMemo(
    () => ({
      decision: () => api.decisions().then((r) => setDecisions(r.decisions)),
      task: () => api.tasks().then((r) => setTasks(r.tasks)),
      presence: () => api.presence().then((r) => setPresence(r.presence)),
      widget: () => api.widgets().then((r) => setWidgets(r.widgets as WidgetRow[])),
      notes: () => api.notes(true).then((r) => setNotes(r.notes)),
      constraints: () => api.constraints().then((r) => setConstraints(r.constraints)),
      project: () => api.project().then(setProject),
    }),
    [api],
  );

  const refreshOnboarding = useCallback(async () => {
    try {
      setOnboarding(await api.onboarding());
    } catch {
      /* an older server without the endpoint should not break the app */
    }
  }, [api]);

  const refreshMemory = useCallback(async () => {
    await Promise.all(Object.values(refreshData).map((refresh) => refresh()));
    await refreshOnboarding();
  }, [refreshData, refreshOnboarding]);

  useEffect(() => {
    void (async () => {
      const { channels } = await api.channels();
      setChannels(channels);
      if (channels[0]) setActiveId(channels[0].id);
      await refreshMemory();
    })();
  }, [api, refreshMemory]);

  useEffect(() => {
    if (!activeId) return;
    void api.channelEvents(activeId).then((r) => setEvents(r.events));
  }, [api, activeId]);

  // Realtime: the log is pushed, so every client and agent sees the same
  // workspace without polling.
  useEffect(() => {
    const ws = api.stream(
      (raw) => {
        const m = raw as Record<string, never>;
        const type = m["type"] as unknown as string;
        if (type === "hello") {
          setPeerId((m["peer_id"] as unknown as string) ?? null);
        } else if (type === "event") {
          const ev = m["event"] as unknown as Event;
          threadEvent.current?.(ev);
          if (ev.channel_id && ev.channel_id === activeRef.current) {
            setEvents((prev) => {
              if (prev.some((p) => p.id === ev.id)) return prev;
              // A revision supersedes the event it points at, in place, so an
              // edit does not jump the message to the bottom of the channel.
              if (ev.revision_of) {
                const idx = prev.findIndex((p) => p.id === ev.revision_of);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = ev;
                  return next;
                }
              }
              return [...prev, ev];
            });
          }
          setChannels((prev) =>
            prev
              .map((t) => (t.id === ev.channel_id ? { ...t, last_event_at: ev.created_at } : t))
              .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at)),
          );
          const channelId = ev.channel_id;
          if (channelId && channelId !== visibleChannel.current && isGitHubMessage(ev)) {
            setUnreadByChannel((prev) => ({
              ...prev,
              [channelId]: { unread: (prev[channelId]?.unread ?? 0) + 1, mentions: prev[channelId]?.mentions ?? 0 },
            }));
          }
        } else if (type === "channel") {
          const th = m["channel"] as unknown as Channel;
          setChannels((prev) => (prev.some((p) => p.id === th.id) ? prev : [th, ...prev]));
        } else if (type === "notification") {
          // Every client in the workspace sees the frame; only the addressee
          // acts on it.
          if ((m["actor_id"] as string) !== me.id) return;
          const n = m["notification"] as unknown as import("@bulletz/shared").Notification;
          setLiveNotifs((prev) => (prev.some((p) => p.id === n.id) ? prev : [n, ...prev]));
          // An OS notification only when the window is not already showing it.
          if (document.hidden || n.channel_id !== visibleChannel.current) {
            void bridge()?.notify?.show({
              title: n.title,
              body: n.body ?? "",
              ...(n.channel_id ? { channelId: n.channel_id } : {}),
            });
          }
          if (n.kind !== "github" && n.channel_id && n.channel_id !== visibleChannel.current) {
            setUnreadByChannel((prev) => {
              const cur = prev[n.channel_id!] ?? { unread: 0, mentions: 0 };
              return {
                ...prev,
                [n.channel_id!]: {
                  unread: cur.unread + 1,
                  mentions: cur.mentions + (n.kind === "mention" ? 1 : 0),
                },
              };
            });
          }
        } else if (type === "note") {
          // Merged in place rather than triggering refreshMemory: notes
          // autosave, so a refetch of everything per keystroke-batch would put
          // the whole workspace behind one person typing. The broadcast already
          // carries the full row.
          const note = m["note"] as unknown as Note;
          setNotes((prev) => {
            const idx = prev.findIndex((p) => p.id === note.id);
            if (idx < 0) return [note, ...prev];
            const next = [...prev];
            next[idx] = note;
            return next;
          });
        } else if (type === "decision" || type === "task" || type === "presence" || type === "widget") {
          void refreshData[type]().catch(() => {});
          if (type === "decision" && showOnboarding.current) void refreshOnboarding();
        }
      },
      () => setConnected(true),
      () => setConnected(false),
    );
    setSocket(ws);
    return () => {
      setSocket(null);
      ws.close();
    };
  }, [api, me.id, refreshData, refreshOnboarding]);

  // Live status of a chat-triggered agent turn. The transcript itself arrives
  // as ordinary events over the WebSocket, because the adapter posts it into
  // the channel — so teammates see the work, not just the person who asked.
  // The title bar only steps aside for traffic lights when there are any:
  // the desktop app draws them over the top-left, a browser tab does not, and
  // macOS hides them in fullscreen.
  /** Per-channel catch-up counts, loaded once and then kept current by the
   *  socket rather than re-fetched. */
  const refreshUnread = useCallback(async () => {
    try {
      const r = await api.unread();
      setUnreadByChannel(
        Object.fromEntries(r.channels.map((c) => [c.channel_id, { unread: c.unread, mentions: c.mentions }])),
      );
    } catch {
      /* the badge is a nicety; a failure here is not worth surfacing */
    }
  }, [api]);

  useEffect(() => {
    void refreshUnread();
  }, [refreshUnread]);

  /** Opening a channel is what marks it caught up. */
  useEffect(() => {
    if (surface !== "chat" || !activeId || events.length === 0) return;
    const head = events[events.length - 1];
    if (!head || head.channel_id !== activeId) return;
    setUnreadByChannel((prev) => {
      if (!prev[activeId]) return prev;
      const next = { ...prev };
      delete next[activeId];
      return next;
    });
    void api.readChannel(activeId, head.seq).catch(() => {});
  }, [api, activeId, events, surface]);

  /** Is there a newer build? Only meaningful in the desktop app — the web UI
   *  is whatever the server is serving. */
  useEffect(() => {
    const b = bridge();
    if (!b?.appVersion) return;
    let live = true;
    void b
      .appVersion()
      .then((v) => checkForUpdate(v))
      .then((n) => {
        if (live && n) setLocalNotifs((prev) => (prev.some((p) => p.id === n.id) ? prev : [n, ...prev]));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  /** Clicking an OS notification should land on the thing it is about. */
  useEffect(
    () =>
      bridge()?.notify?.onOpen?.((channelId) => {
        setSurface("chat");
        setActiveId(channelId);
      }),
    [],
  );

  useEffect(() => {
    const b = bridge();
    document.documentElement.classList.toggle("is-desktop", b !== null);
    return b?.onFullscreen?.((full) => {
      document.documentElement.classList.toggle("is-fullscreen", full);
    });
  }, []);

  /** Hand one message to the agent, with an instruction.
   *
   *  The quoted text goes in the prompt so the agent has it immediately, and
   *  the ids go with it so it can pull the surrounding conversation itself
   *  rather than being handed a wall of context it may not need. */
  /**
   * Send a highlighted message into the live agent session.
   *
   * Typed in as text rather than dispatched as a job: the agent is a
   * conversation now, so this is the same thing you would have typed, and you
   * can carry on talking to it afterwards.
   */
  const askAgent = useCallback(
    async (ev: Event, instruction: string) => {
      if (!activeId) return;
      const prompt = framedAsk(
        [`${ev.actor_handle} wrote:`, "", ev.body ?? "", "", instruction].join("\n"),
        ev.id,
      );

      const outcome = sendToAgent(prompt);
      setAgentNotice(outcome === "sent" ? null : AGENT_UNAVAILABLE[outcome]);
    },
    [activeId, sendToAgent, framedAsk],
  );

  const voice = useVoice(socket, peerId, api.baseUrl, api.authToken);

  const active = channels.find((t) => t.id === activeId) ?? null;

  /**
   * Create a channel from the inline field in the sidebar.
   *
   * This used to call window.prompt(), which Electron does not implement — it
   * throws "prompt() is not supported", the handler died before reaching the
   * API, and the button simply did nothing with no error anywhere. Working in
   * a browser and silently dead in the desktop app is the worst of both.
   */
  const createChannelNamed = async (title: string) => {
    const name = title.trim();
    if (!name) return;
    const { channel } = await api.createChannel(name);
    // The server broadcasts the new channel before it answers the request, so
    // the socket has usually already added it by the time this resolves. An
    // unguarded insert here showed the channel twice until the next reload.
    setChannels((p) => (p.some((c) => c.id === channel.id) ? p : [channel, ...p]));
    setActiveId(channel.id);
    setNewChannel(null);
  };

  /** Slash commands are how the decision log gets written by hand — the cheap
   *  version of extraction, and the thing the thesis test actually needs. */
  const submit = async (text: string) => {
    if (!activeId) return;
    const decide = /^\/decide\s+([\s\S]+)/.exec(text);
    const constrain = /^\/constrain\s+([\s\S]+)/.exec(text);
    const task = /^\/task\s+([\s\S]+)/.exec(text);
    const about = /^\/about\s+([\s\S]+)/.exec(text);
    const link = /^\/link\s+(\S+)\s+(\S+)\s+(https?:\/\/\S+)(?:\s+--\s+([\s\S]+))?/.exec(text);

    if (decide?.[1]) {
      const [statement, ...why] = decide[1].split(/\s*--\s*/);
      await api.createDecision({
        statement: statement!.trim(),
        ...(why.length ? { rationale: why.join(" -- ").trim() } : {}),
        channel_id: activeId,
      });
      if (!connected) {
        await refreshData.decision();
        if (!onboardDismissed) await refreshOnboarding();
      }
    } else if (constrain?.[1]) {
      const [rule, ...why] = constrain[1].split(/\s*--\s*/);
      await api.createConstraint({
        rule: rule!.trim(),
        ...(why.length ? { rationale: why.join(" -- ").trim() } : {}),
      });
      await refreshData.constraints();
      if (!onboardDismissed) await refreshOnboarding();
    } else if (about?.[1]) {
      await api.setProjectSummary(about[1].trim());
      await refreshData.project();
      if (!onboardDismissed) await refreshOnboarding();
    } else if (link) {
      await api.addProjectLink({
        kind: link[1]!,
        label: link[2]!,
        url: link[3]!,
        ...(link[4] ? { notes: link[4].trim() } : {}),
      });
      await refreshData.project();
      if (!onboardDismissed) await refreshOnboarding();
    } else if (/^@agent\s+/.test(text)) {
      // Post the ask first, so the record shows who asked what even if the
      // agent is not running locally.
      await api.postMessage(activeId, text);
      const prompt = text.replace(/^@agent\s+/, "").trim();
      // The agent is a live session now, not a one-shot run: the ask is typed
      // into it the way you would type it yourself, and you can keep talking.
      const outcome = sendToAgent(framedAsk(prompt));
      setAgentNotice(outcome === "sent" ? null : AGENT_UNAVAILABLE[outcome]);
    } else if (task?.[1]) {
      await api.createTask({ title: task[1].trim(), channel_id: activeId });
      if (!connected) await refreshData.task();
    } else {
      await api.postMessage(activeId, text);
    }
  };

  return (
    <div className="app">
      <div className="titlebar">
        {/* The mark alone in the chrome: a 57px-wide wordmark is unreadable at
            this height, and the name worth showing here is the workspace, not
            the product. The full wordmark lives on the sign-in screen. */}
        <div className="logo" title="bulletz.ai">
          <img className="logo-mark" src={markUrl} alt="bulletz.ai" />
        </div>
        <WorkspaceMenu
          current={{
            workspaceName: project?.name ?? "Bulletz",
            handle: me.handle,
            serverUrl: resolveServer(),
          }}
          onAdd={onAddWorkspace}
        />
        <div className="nav">
          {(["chat", "apps"] as const).map((s) => (
            <button
              key={s}
              className={`nav-btn${surface === s ? " active" : ""}`}
              onClick={() => {
                setSurface(s);
                localStorage.setItem("bulletz.surface", s);
              }}
            >
              {s === "chat" ? "Chat" : "Apps"}
            </button>
          ))}
        </div>
        <span className="sep" />
        <NotificationBell
          api={api}
          live={liveNotifs}
          localItems={localNotifs}
          onDismissLocal={(id) => {
            dismissUpdate(id);
            setLocalNotifs((prev) => prev.filter((n) => n.id !== id));
          }}
          onOpenChannel={(channelId) => {
            setSurface("chat");
            setActiveId(channelId);
          }}
        />
        <AccountMenu
          me={me}
          connected={connected}
          onSettings={() => setSettingsOpen(true)}
          onSignOut={onSignOut}
        />
      </div>

      {settingsOpen && (
        <Settings
          api={api}
          me={me}
          onClose={() => setSettingsOpen(false)}
          onSignOut={onSignOut}
        />
      )}

      <div
        className={`${surface === "apps" ? "panes panes-apps" : "panes"}${memOpen ? "" : " mem-collapsed"}`}
      >
        {surface === "apps" ? (
          <Apps
            api={api}
            tasks={tasks}
            notes={notes}
            widgets={widgets}
            me={me}
            channels={channels}
            onChannelCreated={(channel) => {
              setChannels((prev) => prev.some((item) => item.id === channel.id) ? prev : [channel, ...prev]);
            }}
            onOpenChannel={(channelId) => {
              setSurface("chat");
              localStorage.setItem("bulletz.surface", "chat");
              setActiveId(channelId);
              setOpenThread(null);
            }}
            onTasksChange={refreshData.task}
            onNotesChange={refreshData.notes}
            onWidgetsChange={refreshData.widget}
          />
        ) : (
        <>
        <div className="pane">
          <div className="pane-head">
            Channels
            <span style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
              <button
                className={`icon-btn${showArchived ? " on" : ""}`}
                title={showArchived ? "Hide archived" : "Show archived"}
                onClick={() => {
                  const next = !showArchived;
                  setShowArchived(next);
                  localStorage.setItem("bulletz.showArchived", next ? "1" : "0");
                  void api.channels(next).then((r) => setChannels(r.channels));
                }}
              >
                ▤
              </button>
              <button
                className={`icon-btn${newChannel !== null ? " on" : ""}`}
                onClick={() => setNewChannel((v) => (v === null ? "" : null))}
                title="New channel"
              >
                +
              </button>
            </span>
          </div>
          <div className="pane-body">
            {newChannel !== null && (
              <form
                className="new-channel"
                onSubmit={(e) => {
                  e.preventDefault();
                  void createChannelNamed(newChannel);
                }}
              >
                <input
                  value={newChannel}
                  autoFocus
                  maxLength={80}
                  placeholder="channel name"
                  onChange={(e) => setNewChannel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setNewChannel(null);
                  }}
                />
                <button className="send" type="submit" disabled={!newChannel.trim()}>
                  Add
                </button>
              </form>
            )}
            {channels.length === 0 && newChannel === null && (
              <div className="empty" style={{ padding: "8px 13px" }}>No channels yet</div>
            )}
            {channels.map((t) => (
              <ThreadRow
                key={t.id}
                channel={t}
                active={t.id === activeId}
                unread={unreadByChannel[t.id]?.unread ?? 0}
                mentions={unreadByChannel[t.id]?.mentions ?? 0}
                onOpen={() => {
                  setActiveId(t.id);
                  setOpenThread(null);
                }}
                onArchive={async () => {
                  await api.setChannelStatus(t.id, t.status === "archived" ? "open" : "archived");
                  const { channels: next } = await api.channels(showArchived);
                  setChannels(next);
                  if (t.id === activeId) setActiveId(next[0]?.id ?? null);
                }}
              />
            ))}
          </div>
          <div className="presence">
            <div className="mem-label">Workspace</div>
            {presence.length === 0 && <div className="empty">nobody connected</div>}
            {presence.map((p) => (
              <div className="presence-row" key={p.handle}>
                <span className={`presence-dot${p.online ? " on" : ""}`} />
                <span className={`presence-name${p.kind === "agent" ? " agent" : ""}`}>{p.handle}</span>
                <span className="presence-meta">
                  {p.branch ?? "—"}
                  {p.dirty_files ? ` ·${p.dirty_files}△` : ""}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="pane">
          <div className="pane-head">{active?.title ?? "No channel"}</div>
          {activeId && (
            <VoiceBar
              state={voice.state}
              inChannel={activeId}
              onJoin={() => void voice.join(activeId)}
              onLeave={voice.leave}
              onMute={voice.setMuted}
              onShare={() => void voice.startShare()}
              onStopShare={() => void voice.stopShare()}
            />
          )}
          {onboarding && !onboardDismissed && (
            <Onboarding
              api={api}
              state={onboarding}
              onRefresh={refreshMemory}
              onDismiss={() => {
                localStorage.setItem("bulletz.onboardDone", "1");
                setOnboardDismissed(true);
              }}
              onGoTo={(where) => {
                if (where === "members") {
                  setSurface("apps");
                  localStorage.setItem("bulletz.surface", "apps");
                }
              }}
            />
          )}
          <div className="pane-body">
            <Stream
              events={events}
              widgets={widgets}
              api={api}
              me={me}
              onChange={refreshData.widget}
              onOpenThread={setOpenThread}
              onAskAgent={askAgent}
            />
          </div>
          <Composer
            disabled={!activeId}
            onSubmit={submit}
            notice={agentNotice}
            onDismissNotice={() => setAgentNotice(null)}
          />
        </div>
        </>

        )}

        {openThread && (
          <ThreadPanel
            key={openThread}
            rootId={openThread}
            api={api}
            me={me}
            onClose={() => setOpenThread(null)}
            eventListener={threadEvent}
          />
        )}

        <div className="pane mem-pane">
          <div className="pane-head">
            {memOpen && <span className="mem-label-text">Project memory</span>}
            <button
              className="icon-btn"
              title={memOpen ? "Collapse" : "Expand project memory"}
              onClick={() => {
                setMemOpen((v) => {
                  localStorage.setItem("bulletz.mem", v ? "0" : "1");
                  return !v;
                });
              }}
            >
              {memOpen ? "›" : "‹"}
            </button>
          </div>
          <div className="pane-body" hidden={!memOpen}>
            <ProjectCard project={project} />
            <Memory decisions={decisions} constraints={constraints} tasks={tasks} />
            <WidgetPanel widgets={widgets} api={api} onChange={refreshData.widget} visible={memOpen} />
          </div>
        </div>
      </div>

      {/* Workbench-level, outside the surface switch: unmounting the terminal
          kills its pty, so a running job must survive Chat <-> Apps. */}
      <TerminalDock onAgentReady={setAgentWrite} />
    </div>
  );
}


/** The terminal is why this is a desktop app: a real pty cannot exist in a
 *  browser tab. Its shell inherits BULLETZ_TOKEN, so `claude` started here
 *  reaches this workspace through the repo's .mcp.json with no extra setup. */
/** The bottom dock holds what is happening on THIS machine: the terminal, and
 *  the agent's private transcript. Neither is shared — that is the point. */

/** The agent's private workspace: this run, and every run before it.
 *
 *  It lives in the dock rather than the Apps rail on purpose — Apps is shared
 *  ground, and none of this is. Transcripts never leave the machine and the
 *  list is scoped to the person who ran them. */

type DockSession = { id: string; label: string; kind?: "shell" | "agent" };

function TerminalDock({
  onAgentReady,
}: {
  /** Handed the agent session's writer, so a highlighted message can be sent
   *  into it from the chat pane above. */
  onAgentReady: (write: ((data: string) => boolean) | null) => void;
}) {
  const [height, setHeight] = useState(() => Number(localStorage.getItem("bulletz.termH") ?? 260));
  // Both docked panes are desktop-only — a pty and a local agent — so in a
  // browser the dock would spend 260px explaining itself. Collapse it there by
  // default; the header still names what the desktop app adds.
  const desktop = bridge() !== null;
  const [open, setOpen] = useState(() => {
    const stored = localStorage.getItem("bulletz.termOpen");
    return stored === null ? desktop : stored !== "0";
  });
  /**
   * The agent sessions this dock holds.
   *
   * One was never a property of the design, only of the tab row: main keys
   * terminals by id, so several have always been possible. Two sessions is
   * the ordinary case — one working through a change while the other answers
   * questions about it — and they must not share a pty.
   *
   * The first keeps the id "agent" so an existing session reattaches rather
   * than being orphaned by this change.
   */
  const [sessions, setSessions] = useState<DockSession[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("bulletz.dockAgents") ?? "null") as
        | DockSession[]
        | null;
      if (Array.isArray(raw) && raw.length) return raw;
    } catch {
      /* fall through to the default */
    }
    return [{ id: "agent", label: "Agent" }];
  });
  const [tab, setTab] = useState<string>(
    () => localStorage.getItem("bulletz.dockTab") ?? "terminal",
  );
  const [dragging, setDragging] = useState(false);

  useEffect(() => localStorage.setItem("bulletz.termH", String(height)), [height]);
  useEffect(() => localStorage.setItem("bulletz.termOpen", open ? "1" : "0"), [open]);
  useEffect(() => localStorage.setItem("bulletz.dockTab", tab), [tab]);
  useEffect(() => localStorage.setItem("bulletz.dockAgents", JSON.stringify(sessions)), [sessions]);

  // A tab pointing at a session that is no longer here — closed in another
  // window, or removed below — must not leave the dock showing nothing.
  useEffect(() => {
    if (tab !== "terminal" && !sessions.some((session) => session.id === tab)) setTab("terminal");
  }, [sessions, tab]);

  const addTab = (kind: "shell" | "agent") => {
    const n = sessions.reduce(
      (max, session) => Math.max(max, Number(/\d+$/.exec(session.label)?.[0] ?? 1)),
      1,
    ) + 1;
    const next = { id: crypto.randomUUID(), label: `${kind === "shell" ? "Terminal" : "Agent"} ${n}`, kind };
    setSessions((prev) => [...prev, next]);
    setTab(next.id);
    setOpen(true);
  };

  const closeTab = (id: string) => {
    // Closing a tab ends the session. A pane going away does not — that is
    // what keeps a job alive across a reload — so this has to be explicit.
    void bridge()?.term?.kill?.(id);
    setSessions((prev) => {
      const rest = prev.filter((session) => session.id !== id);
      if (tab === id) setTab(rest[0]?.id ?? "terminal");
      // Never leave the row with no agent at all: the empty state would be a
      // dock that cannot do the thing it is for.
      return rest.length ? rest : [{ id: "agent", label: "Agent" }];
    });
  };

  useEffect(() => {
    if (!dragging) return;
    const move = (e: MouseEvent) => {
      const next = window.innerHeight - e.clientY - 4;
      setHeight(Math.max(90, Math.min(next, window.innerHeight - 220)));
    };
    const up = () => setDragging(false);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
  }, [dragging]);

  return (
    <>
      <div
        className={`term-resizer${dragging ? " dragging" : ""}`}
        onMouseDown={() => open && setDragging(true)}
      />
        {/* Collapsed, the panel is exactly its tab row — measured by the
            browser rather than guessed. The hardcoded 28 was ~8px short of
            what the row actually needs, so the labels were clipped. */}
        <div className="term-panel" style={open ? { height } : undefined}>
        <div className="pane-head" style={{ borderBottom: "none", paddingBottom: 6 }}>
          <div className="tab-row">
            <button
              className={`tab${tab === "terminal" ? " active" : ""}`}
              onClick={() => setTab("terminal")}
            >
              Terminal
            </button>
            {sessions.map((session) => (
              <span key={session.id} className={`tab-wrap${tab === session.id ? " active" : ""}`}>
                <button className={`tab${tab === session.id ? " active" : ""}`} onClick={() => setTab(session.id)}>
                  {session.label}
                </button>
                {(sessions.length > 1 || session.kind === "shell") && (
                  <button
                    className="tab-close"
                    title={`End ${session.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(session.id);
                    }}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {desktop && (
              <>
                <button className="tab-add" title="New terminal tab" aria-label="New terminal tab" onClick={() => addTab("shell")}>
                  +
                </button>
                <button className="tab-add tab-add-agent" onClick={() => addTab("agent")}>
                  New agent
                </button>
              </>
            )}
          </div>
          <button className="icon-btn" onClick={() => setOpen((v) => !v)} title={open ? "Hide" : "Show"}>
            {open ? "\u2013" : "+"}
          </button>
        </div>
        {/* Both panes stay mounted: unmounting the terminal kills its pty, and
            hiding the agent pane must not drop the transcript. */}
        <div className="dock-body" hidden={!open || tab !== "terminal"}>
          <TerminalPane id="main" />
        </div>
        {/* Keep the PTY across tab switches. Only a configured agent tab
            exposes a writer for "Send to agent". */}
        {open &&
          sessions.map(
            (session) =>
              tab === session.id && (
                <TerminalPane
                  key={session.id}
                  id={session.id}
                  kind={session.kind ?? "agent"}
                  autoFocus
                  onReady={session.kind === "shell" ? undefined : onAgentReady}
                />
              ),
          )}
      </div>
    </>
  );
}

function Stream({
  events,
  widgets,
  api,
  me,
  onChange,
  onOpenThread,
  onAskAgent,
}: {
  events: Event[];
  widgets: WidgetRow[];
  api: Api;
  me: { id: string; role?: string };
  onChange: () => void;
  onOpenThread: (rootId: string) => void;
  onAskAgent: (e: Event, instruction: string) => Promise<void>;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [events.length]);

  return (
    <div className="stream">
      {events.length === 0 && <div className="empty">Nothing in this channel yet.</div>}
      {events.map((e) => {
        if (e.kind === "message_deleted") {
          const t = tombstone(e);
          return (
            <div className="msg tombstone" key={e.id}>
              <div className="avatar ghost">—</div>
              <div className="msg-main">
                <div className="msg-head">
                  <span className="msg-who">{t.who}</span>
                  <ChatTimestamp className="msg-time" value={e.created_at} />
                </div>
                <div className="msg-deleted">{t.note}</div>
              </div>
            </div>
          );
        }
        if (e.kind === "message") {
          return (
            <Message
              key={e.id}
              e={e}
              mine={e.actor_id === me.id}
              canModerate={moderates(me)}
              api={api}
              onOpenThread={onOpenThread}
              onAskAgent={onAskAgent}
            />
          );
        }
        // Turn markers carry their meaning in the payload, not a body — render
        // them as a thin rule rather than an empty-looking message row.
        if (e.kind === "agent_turn_start" || e.kind === "agent_turn_end") {
          const p = e.payload as { model?: string; cost_usd?: number | null; subtype?: string };
          const label =
            e.kind === "agent_turn_start"
              ? `${e.actor_handle} started a turn${p.model ? ` · ${p.model}` : ""}`
              : `turn ${p.subtype ?? "ended"}${p.cost_usd ? ` · $${p.cost_usd.toFixed(3)}` : ""}`;
          return (
            <div className="turn-rule" key={e.id}>
              <span>{label}</span>
            </div>
          );
        }
        const why = (e.payload as { rationale?: string | null }).rationale;
        return (
          <div className={`sysev ${e.kind}`} key={e.id}>
            <span className="sysev-kind">{e.kind.replace("_", " ")}</span>
            <div className="sysev-body">
              {e.body}
              {why && <div className="sysev-why">why: {why}</div>}
              <div className="sysev-who">
                {e.actor_handle} · <ChatTimestamp value={e.created_at} />
              </div>
            </div>
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}


/** A draft widget shows its activation gate inline: an agent authored it, a
 *  human decides whether it runs. */
function WidgetWithGate({
  widget,
  api,
  onChange,
  visible,
}: {
  widget: WidgetRow;
  api: Api;
  onChange: () => void;
  visible: boolean;
}) {
  const activate = async () => {
    if (widget.tool_id && widget.tool_status !== "active") await api.activateTool(widget.tool_id);
    await api.activateWidget(widget.id);
    onChange();
  };
  return (
    <>
      <Widget widget={widget} api={api} visible={visible} />
      {widget.status === "draft" && (
        <div className="widget-approve">
          <span>
            Authored by {widget.created_by_handle}
            {widget.tool_name ? ` · tool ${widget.tool_name}` : ""}
          </span>
          <button className="widget-activate" onClick={() => void activate()}>
            Activate
          </button>
        </div>
      )}
    </>
  );
}

function WidgetPanel({
  widgets,
  api,
  onChange,
  visible,
}: {
  widgets: WidgetRow[];
  api: Api;
  onChange: () => void;
  visible: boolean;
}) {
  const pinned = widgets.filter((w) => w.pinned || w.status === "active");
  return (
    <Section id="widgets" label="Widgets" count={widgets.length} defaultOpen={false}>
      {widgets.length === 0 && <div className="empty">none — agents publish these</div>}
      {pinned.map((w) => (
        <Widget key={w.id} widget={w} api={api} visible={visible} />
      ))}
      {widgets
        .filter((w) => w.status === "draft")
        .map((w) => (
          <WidgetWithGate key={w.id} widget={w} api={api} onChange={onChange} visible={visible} />
        ))}
    </Section>
  );
}


/** Project identity: what this is and where it lives. First thing in the
 *  memory pane because it is the first thing a new arrival needs, and the
 *  part a checkout cannot tell them. */

/** Collapsible, with the open/closed state kept per section. The memory pane
 *  grows without bound as a project accumulates; being able to fold a section
 *  away is what keeps it readable. */
function Section({
  id,
  label,
  count,
  children,
  defaultOpen = true,
}: {
  id: string;
  label: string;
  count?: number;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const key = `bulletz.sec.${id}`;
  const [open, setOpen] = useState(() => {
    const v = localStorage.getItem(key);
    return v === null ? defaultOpen : v === "1";
  });
  const toggle = () => {
    setOpen((v) => {
      localStorage.setItem(key, v ? "0" : "1");
      return !v;
    });
  };
  return (
    <div className="mem-group">
      <button className="mem-label mem-toggle" onClick={toggle} aria-expanded={open}>
        <span className={`chev${open ? " open" : ""}`}>›</span>
        {label}
        {count !== undefined && <span className="mem-count">{count}</span>}
      </button>
      {open && children}
    </div>
  );
}

function ProjectCard({ project }: { project: Project | null }) {
  if (!project) return null;
  return (
    <Section id="project" label="Project">
      <div className="project-name">{project.name}</div>
      {project.summary ? (
        <div className="project-summary">{project.summary}</div>
      ) : (
        <div className="empty">no summary — try /about</div>
      )}
      {project.links.length > 0 && (
        <div className="project-links">
          {project.links.map((l) => (
            <a
              className="project-link"
              key={l.id}
              href={l.url}
              target="_blank"
              rel="noreferrer noopener"
              title={l.notes ?? l.url}
            >
              <span className="project-link-kind">{l.kind}</span>
              <span className="project-link-label">{l.label}</span>
            </a>
          ))}
        </div>
      )}
    </Section>
  );
}


/** A channel row. Archiving is confirmed the same way deleting a message is —
 *  it removes the channel from the sidebar, from search and from what agents
 *  read, so it deserves the same deliberate second step even though the
 *  events survive and it can be undone. */
function ThreadRow({
  channel,
  active,
  unread,
  mentions,
  onOpen,
  onArchive,
}: {
  channel: Channel;
  active: boolean;
  /** How far behind this channel is. A count, not a list — see channel_reads. */
  unread: number;
  /** Of which this many name you. A mention outranks volume, so it is shown
   *  differently rather than folded into the same number. */
  mentions: number;
  onOpen: () => void;
  onArchive: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const archived = channel.status === "archived";

  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 5000);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setConfirming(false);
    window.addEventListener("keydown", esc);
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", esc);
    };
  }, [confirming]);

  const act = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onArchive();
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`channel-row${active ? " active" : ""}${archived ? " archived" : ""}`}>
      <button className="channel" onClick={onOpen}>
        <div className="channel-title">
          <span className="channel-name">{channel.title}</span>
          {unread > 0 && (
            <span className={`chan-badge${mentions > 0 ? " mention" : ""}`}>
              {mentions > 0 ? `@${mentions}` : unread > 99 ? "99+" : unread}
            </span>
          )}
        </div>
        <div className="channel-meta">
          {archived ? "archived" : time(channel.last_event_at)}
        </div>
      </button>
      {confirming ? (
        <span className="channel-confirm">
          <button className="danger solid" disabled={busy} onClick={() => void act()}>
            {busy ? "…" : "Archive"}
          </button>
          <button onClick={() => setConfirming(false)}>No</button>
        </span>
      ) : (
        <button
          className="channel-action"
          title={archived ? "Restore channel" : "Archive channel"}
          onClick={() => (archived ? void act() : setConfirming(true))}
        >
          {archived ? "↺" : "×"}
        </button>
      )}
    </div>
  );
}

/** A message, with its own revision controls. Edits and deletes are appended
 *  to the log as new events, so "edited" is a fact about the chain, not a
 *  mutation of the original. */

/** A reply thread, opened beside the channel. Slack's shape, and the reason
 *  channels stay readable: a long exchange lives here instead of flooding the
 *  room it started in. */
function ThreadPanel({
  rootId,
  api,
  me,
  onClose,
  eventListener,
}: {
  rootId: string;
  api: Api;
  me: { id: string; role?: string };
  onClose: () => void;
  eventListener: React.MutableRefObject<((event: Event) => void) | null>;
}) {
  const [root, setRoot] = useState<Event | null>(null);
  const [replies, setReplies] = useState<Event[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  // Count what the channel's reply chip counts: tombstones are shown in place
  // so the thread keeps its shape, but they are not replies.
  const live = replies.filter((r) => r.kind !== "message_deleted").length;

  useEffect(() => {
    let live = true;
    let refreshing = false;
    let pending = false;
    let currentRoot = rootId;
    const seen = new Set<string>();

    const refresh = async () => {
      pending = true;
      if (refreshing) return;
      refreshing = true;
      while (live && pending) {
        pending = false;
        const thread = await api.thread(rootId).catch(() => null);
        if (!thread || !live) continue;
        currentRoot = thread.root.id;
        setRoot(thread.root);
        setReplies(thread.replies);
      }
      refreshing = false;
    };

    eventListener.current = (event) => {
      const relevant =
        event.reply_to === rootId || event.reply_to === currentRoot ||
        event.id === rootId || event.root_id === rootId || event.revision_of === currentRoot;
      if (!relevant || seen.has(event.id)) return;
      seen.add(event.id);
      void refresh();
    };
    void refresh();
    return () => {
      live = false;
      eventListener.current = null;
    };
  }, [api, rootId, eventListener]);

  const send = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      const { event } = await api.postReply(rootId, body);
      setDraft("");
      eventListener.current?.(event);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pane thread-pane">
      <div className="pane-head">
        Thread
        <button className="icon-btn" onClick={onClose} title="Close thread">
          ×
        </button>
      </div>
      <div className="pane-body">
        <div className="stream">
          {root && (
            <Message e={root} mine={root.actor_id === me.id} canModerate={moderates(me)} api={api} inThread />
          )}
          <div className="thread-divider">
            <span>
              {live} {live === 1 ? "reply" : "replies"}
            </span>
          </div>
          {replies.map((r) =>
            r.kind === "message_deleted" ? (
              <div className="msg tombstone" key={r.id}>
                <div className="avatar ghost">—</div>
                <div className="msg-main">
                  <div className="msg-head">
                    <span className="msg-who">{tombstone(r).who}</span>
                    <ChatTimestamp className="msg-time" value={r.created_at} />
                  </div>
                  <div className="msg-deleted">{tombstone(r).note}</div>
                </div>
              </div>
            ) : (
              <Message
                key={r.id}
                e={r}
                mine={r.actor_id === me.id}
                canModerate={moderates(me)}
                api={api}
                inThread
              />
            ),
          )}
        </div>
      </div>
      <div className="composer">
        <div className="composer-box">
          <textarea
            rows={1}
            value={draft}
            placeholder="Reply…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button className="send" onClick={() => void send()} disabled={!draft.trim() || busy}>
            Reply
          </button>
        </div>
      </div>
    </div>
  );
}

function Message({
  e,
  mine,
  canModerate = false,
  api,
  onOpenThread,
  onAskAgent,
  inThread = false,
}: {
  e: Event;
  mine: boolean;
  /** Owner or admin: may take anyone's message down, but never rewrite one. */
  canModerate?: boolean;
  api: Api;
  onOpenThread?: (rootId: string) => void;
  onAskAgent?: (e: Event, instruction: string) => Promise<void>;
  inThread?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(e.body ?? "");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [asking, setAsking] = useState(false);
  const [instruction, setInstruction] = useState("");
  const isAgent = e.actor_kind === "agent";
  const isGitHub = isGitHubMessage(e);
  const githubUrl = isGitHub ? githubLink(e.refs.urls?.[0]) : null;
  const sender = isGitHub ? "GitHub" : e.actor_handle;

  // The confirm state reverts on its own: an armed Delete button left hanging
  // in a channel is a trap the next time someone reaches for the row.
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 5000);
    const esc = (ev: KeyboardEvent) => ev.key === "Escape" && setConfirming(false);
    window.addEventListener("keydown", esc);
    return () => {
      clearTimeout(t);
      window.removeEventListener("keydown", esc);
    };
  }, [confirming]);
  const refs = [
    ...((e.refs.paths as string[] | undefined) ?? []),
    ...((e.refs.prs as string[] | undefined) ?? []),
  ];

  const save = async () => {
    const next = draft.trim();
    if (!next || next === e.body || busy) return setEditing(false);
    setBusy(true);
    try {
      await api.editMessage(e.id, next);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.deleteMessage(e.id);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="msg">
      <div className={`avatar${isAgent ? " agent" : ""}`}>{isGitHub ? "GH" : initials(sender ?? "?")}</div>
      <div className="msg-main">
        <div className="msg-head">
          <span className={`msg-who${isAgent ? " agent" : ""}`}>{sender}</span>
          {isAgent && <span className="badge">agent</span>}
          {isGitHub && <span className="badge">bot</span>}
          <ChatTimestamp className="msg-time" value={e.created_at} />
          {e.edited && <span className="msg-edited" title="edited — earlier versions remain in the log">edited</span>}
          {!editing && (
            <span className={`msg-actions${confirming ? " confirming" : ""}`}>
              {confirming ? (
                <>
                  {/* Taking down someone else's message is a different act
                      from deleting your own, and the prompt should not
                      pretend otherwise — it says whose, and that they will
                      see it was you. */}
                  <span className="confirm-ask">
                    {mine
                      ? "Delete this message?"
                      : `Remove ${e.actor_handle ?? "this person"}'s message? They will see it was removed by you.`}
                  </span>
                  <button className="danger solid" autoFocus disabled={busy} onClick={() => void remove()}>
                    {busy ? (mine ? "Deleting…" : "Removing…") : mine ? "Delete" : "Remove"}
                  </button>
                  <button onClick={() => setConfirming(false)}>Cancel</button>
                </>
              ) : (
                <>
                  {onAskAgent && !asking && (
                    <button className="ask" onClick={() => setAsking(true)}>
                      Ask agent
                    </button>
                  )}
                  {mine && (
                    <button onClick={() => { setDraft(e.body ?? ""); setEditing(true); }}>Edit</button>
                  )}
                  {/* Edit is the author's alone; delete is also an admin's.
                      Rewriting someone's words under their name is a
                      different act from taking them down, so the two buttons
                      do not travel together. */}
                  {(mine || canModerate) && (
                    <button className="danger" onClick={() => setConfirming(true)}>
                      {mine ? "Delete" : "Remove"}
                    </button>
                  )}
                </>
              )}
            </span>
          )}
        </div>

        {editing ? (
          <div className="msg-edit">
            <textarea
              autoFocus
              value={draft}
              onChange={(ev) => setDraft(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" && !ev.shiftKey) {
                  ev.preventDefault();
                  void save();
                }
                if (ev.key === "Escape") setEditing(false);
              }}
            />
            <div className="msg-edit-bar">
              <button className="send" onClick={() => void save()} disabled={busy}>Save</button>
              <button onClick={() => setEditing(false)}>Cancel</button>
              <span className="msg-edit-hint">Enter to save · Esc to cancel</span>
            </div>
          </div>
        ) : (
          <div className="msg-body">
            {isGitHub ? (
              <>
                <span>{e.body}</span>
                {githubUrl && <a className="github-message-link" href={githubUrl} target="_blank" rel="noreferrer">View on GitHub</a>}
              </>
            ) : <Markdown text={e.body ?? ""} />}
          </div>
        )}

        {refs.length > 0 && !editing && (
          <div className="msg-refs">
            {refs.map((r) => (
              <span className="ref" key={r}>{r}</span>
            ))}
          </div>
        )}

        {asking && onAskAgent && (
          <div className="ask-box">
            <div className="ask-quote">{(e.body ?? "").slice(0, 160)}</div>
            <div className="composer-box">
              <textarea
                autoFocus
                rows={1}
                value={instruction}
                placeholder="What should the agent do with this?"
                onChange={(ev) => setInstruction(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Escape") {
                    setAsking(false);
                    setInstruction("");
                  }
                  if (ev.key === "Enter" && !ev.shiftKey) {
                    ev.preventDefault();
                    const text = instruction.trim();
                    if (!text) return;
                    setAsking(false);
                    setInstruction("");
                    void onAskAgent(e, text);
                  }
                }}
              />
              <button
                className="send"
                disabled={!instruction.trim()}
                onClick={() => {
                  const text = instruction.trim();
                  if (!text) return;
                  setAsking(false);
                  setInstruction("");
                  void onAskAgent(e, text);
                }}
              >
                Ask
              </button>
            </div>
            <div className="ask-bar">
              <button
                onClick={() => {
                  setAsking(false);
                  setInstruction("");
                }}
              >
                Cancel
              </button>
              <span className="ask-hint">
                The agent gets this message plus your instruction, and replies in its thread · Esc to cancel
              </span>
            </div>
          </div>
        )}

        {!inThread && onOpenThread && (
          (e.reply_count ?? 0) > 0 ? (
            <button className="reply-count" onClick={() => onOpenThread(e.id)}>
              {e.reply_count} {e.reply_count === 1 ? "reply" : "replies"}
              {e.last_reply_at && (
                <span className="reply-when">· last <ChatTimestamp value={e.last_reply_at} /></span>
              )}
            </button>
          ) : (
            <button className="reply-start" onClick={() => onOpenThread(e.id)}>
              Reply in thread
            </button>
          )
        )}
      </div>
    </div>
  );
}

function Memory({
  decisions,
  constraints,
  tasks,
}: {
  decisions: Decision[];
  constraints: Constraint[];
  tasks: Task[];
}) {
  const open = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
  return (
    <>
      <Section id="constraints" label="Constraints" count={constraints.length}>
        {constraints.length === 0 && <div className="empty">none — try /constrain</div>}
        {constraints.map((c) => (
          <div className="card constraint" key={c.id}>
            <div className="card-text">{c.rule}</div>
            {c.rationale && <div className="card-why">{c.rationale}</div>}
          </div>
        ))}
      </Section>

      <Section id="decisions" label="Decisions" count={decisions.length}>
        {decisions.length === 0 && <div className="empty">none — try /decide</div>}
        {decisions.map((d) => (
          <div
            className={`card decision${d.status === "superseded" ? " superseded" : ""}`}
            key={d.id}
          >
            <div className="card-text">{d.statement}</div>
            {d.rationale && <div className="card-why">{d.rationale}</div>}
            <div className="card-foot">
              {d.status === "superseded" && <span className="tag">superseded</span>}
              <span>{d.decided_by_handle ?? "?"}</span>
              <span>·</span>
              <span>{d.decided_at.slice(0, 10)}</span>
            </div>
          </div>
        ))}
      </Section>

      <Section id="work" label="Open work" count={open.length}>
        {open.length === 0 && <div className="empty">nothing open</div>}
        {open.map((t) => (
          <div className="task" key={t.id}>
            <span className={`task-status ${t.status}`}>{t.status.replace("_", " ")}</span>
            <div className="task-title">
              {t.title}
              {t.labels.length > 0 && (
                <div className="task-labels">
                  {t.labels.map((l) => (
                    <span className="label" key={l}>
                      {l}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        ))}
      </Section>
    </>
  );
}

function Composer({
  disabled,
  onSubmit,
  notice,
  onDismissNotice,
}: {
  disabled: boolean;
  onSubmit: (text: string) => Promise<void>;
  /** A message for this person only, such as why their ask went nowhere. */
  notice: string | null;
  onDismissNotice: () => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);

  const send = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      await onSubmit(value);
      setText("");
      if (ta.current) ta.current.style.height = "auto";
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="composer">
      {notice && (
        <div className="composer-notice" role="status">
          <span>{notice}</span>
          <button aria-label="Dismiss" onClick={onDismissNotice}>
            ×
          </button>
        </div>
      )}
      <div className="composer-box">
        <textarea
          ref={ta}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={
            disabled ? "Select a channel" : "Message, @agent to run, or /decide · /constrain · /task"
          }
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button className="send" onClick={() => void send()} disabled={disabled || !text.trim() || busy}>
          Send
        </button>
      </div>
      <div className="composer-hint">
        <code>@agent</code> prompt · <code>/decide</code> stmt -- why ·{" "}
        <code>/constrain</code> rule -- why · <code>/task</code> title ·{" "}
        <code>/about</code> summary · <code>/link</code> kind label url
      </div>
    </div>
  );
}


/** The handle in the chrome was a label; it is the way out of the app now.
 *  Sign out and settings had no entry point at all before this. */
function AccountMenu({
  me,
  connected,
  onSettings,
  onSignOut,
}: {
  me: { handle: string; role: string };
  connected: boolean;
  onSettings: () => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);

  // Click-away and Esc. A menu pinned open behind a modal is a trap.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", key);
    };
  }, [open]);

  return (
    <div className="account" ref={box}>
      <button
        className={`account-btn${open ? " open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title={`${me.handle} · ${me.role}`}
      >
        <span className={`conn-dot${connected ? " on" : ""}`} />
        {me.handle}
        <span className="caret">▾</span>
      </button>

      {open && (
        <div className="menu account-menu">
          <div className="menu-head">
            <strong>{me.handle}</strong>
            <span className="muted">
              {me.role} · {connected ? "connected" : "offline"}
            </span>
          </div>
          <button
            className="menu-item"
            onClick={() => {
              setOpen(false);
              onSettings();
            }}
          >
            Settings
          </button>
          <button
            className="menu-item danger"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
