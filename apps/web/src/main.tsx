import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  Navigate,
  Link,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  Activity,
  Bot,
  Boxes,
  ChevronRight,
  Command,
  FileClock,
  Folder,
  GitBranch,
  KeyRound,
  Layers,
  Menu,
  Moon,
  Play,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import beret from "../../docs/public/beret.svg";
import "./style.css";
import {
  Directory,
  type Envelope,
  type Resource,
  org,
  rel,
  refresh,
  sessionKey,
  useDirectory,
  useList,
  useOrg,
  useRead,
  useSync,
  ws,
  type Session,
} from "./api";
import {
  ActionDialog,
  type ActionProps,
  Badge,
  Data,
  Empty,
  ErrorBox,
  Modal,
  SearchBox,
} from "./ui";
import { Workspaces, Workspace, lockAction } from "./workspaces";
import { RunList, queueAction } from "./runs";
import { Sets } from "./variables";
import { Audit, driftAction, DriftPage, Gateway, General, GitHub } from "./organization";
import { Permissions, TokenScope, Tokens } from "./access";
import { Agents } from "./agents";

type Entry = [string, string, LucideIcon];
const navigation: Entry[] = [
  ["workspaces", "Workspaces", Boxes],
  ["runs", "Runs", Play],
  ["drift", "Drift & schedules", Activity],
  ["variables", "Variable sets", Layers],
  ["general", "General", Settings],
  ["permissions", "Permissions", Users],
  ["oidc", "OIDC", ShieldCheck],
  ["tokens", "API tokens", KeyRound],
  ["agents", "Agents", Bot],
  ["audit", "Audit log", FileClock],
  ["github", "GitHub", GitBranch],
];
function restriction(path: string, principal: Session["principal"]) {
  if (principal.owner) return;
  if (path === "github" || path === "oidc") return "Only organization owners can view this page.";
  if ((path === "permissions" || path === "audit") && principal.orgRole !== "admin")
    return "Only organization owners and admins can view this page.";
}
function pages(principal: Session["principal"]) {
  return navigation.filter(([path]) => !restriction(path, principal));
}
type CommandEntry = {
  key: string;
  kind: string;
  title: string;
  detail?: string;
  target: string | ActionProps;
};
function Palette({ close }: { close: () => void }) {
  const { session, workspaces, projects, loading, error } = useOrg();
  const location = useLocation({ select: (l) => l.pathname });
  const current = workspaces.find((w) => location.startsWith("/workspaces/" + w.id));
  // The directory already carries the last visible run per workspace.
  // Only page the current workspace. An exact ID uses the authorized RunAlias lookup.
  const recent = useRead<Envelope<Resource[]>>(
    current && rel(current, "current-run") ? ws(current.id) + "/runs?page[size]=10" : "",
  );
  const sets = useList(org(session) + "/varsets");
  const [q, change] = useState("");
  const [selection, select] = useState<string>();
  const [opened, open] = useState<ActionProps>();
  const navigate = useNavigate();
  const query = q.trim();
  const exact = /^run-[a-zA-Z0-9]{16,64}$/.test(query);
  const normalized = query.toLowerCase();
  const terms = normalized.split(/\s+/);
  const results: CommandEntry[] = [];
  function add(
    kind: string,
    title: string,
    target?: string | ActionProps,
    detail?: string,
    aliases = "",
  ) {
    if (!target || (typeof target !== "string" && target.disabled)) return;
    const key = typeof target === "string" ? target : target.title;
    const text = [kind, title, detail, key, aliases].join(" ").toLowerCase();
    if (terms.every((word) => text.includes(word)))
      results.push({ key, kind, title, detail, target });
  }
  if (exact) add("Run", query, "/runs/" + query);
  // Match the command verb as well as the workspace. Searching for "lock"
  // should never highlight "unlock", even when the lock changes mid-search.
  const wants = (...verbs: string[]) =>
    terms.some((word) => verbs.some((verb) => verb.startsWith(word)));
  function actions(item: Resource) {
    const { name, locked } = item.attributes;
    if (wants("queue", "plan"))
      add("Action", "Queue run", queueAction(item, navigate), name, "plan");
    if (wants("check", "drift", "trigger"))
      add("Action", "Check drift", driftAction(item, navigate), name, "trigger");
    if (wants(locked ? "unlock" : "lock"))
      add("Action", locked ? "Unlock workspace" : "Lock workspace", lockAction(item), name);
  }
  if (current) actions(current);
  if (query) {
    for (const w of workspaces) if (w !== current) actions(w);
  }
  for (const [path, title] of pages(session.principal)) add("Go to", title, "/" + path);
  const seen = new Set(exact ? [query] : []);
  for (const r of recent.data?.data ?? []) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    add(
      "Run",
      r.attributes.message || "Terraform run",
      "/workspaces/" + rel(r, "workspace") + "/runs/" + r.id,
      r.id,
    );
  }
  for (const w of workspaces) add("Workspace", w.attributes.name, "/workspaces/" + w.id);
  for (const p of projects) add("Project", p.attributes.name, "/projects/" + p.id);
  for (const s of sets.data ?? []) add("Variable set", s.attributes.name, "/variables/" + s.id);
  for (const w of workspaces) {
    const id = rel(w, "current-run");
    if (id && !seen.has(id))
      add("Run", "Latest · " + w.attributes.name, "/workspaces/" + w.id + "/runs/" + id, id);
  }
  if (query) {
    function score(entry: CommandEntry) {
      const title = entry.title.toLowerCase();
      return title === normalized ? 2 : title.startsWith(normalized) ? 1 : 0;
    }
    results.sort((a, b) => score(b) - score(a));
  }
  // Keep keyboard selection on the same destination as suggestions arrive.
  const selected = Math.max(
    0,
    results.findIndex((entry) => entry.key === selection),
  );
  useEffect(() => {
    document.getElementById("command-" + selected)?.scrollIntoView({ block: "nearest" });
  }, [selected, q]);
  function choose(entry: CommandEntry) {
    if (typeof entry.target !== "string") return open(entry.target);
    void navigate({ to: entry.target });
    close();
  }
  const pending =
    (!error && loading) ||
    (!sets.data && !sets.error) ||
    (recent.path && !recent.data && !recent.error);
  const problem = error || sets.error || recent.error;
  if (opened) return <ActionDialog opened={opened} close={close} />;
  return (
    <Modal title="Jump to…" close={close}>
      <div className="palette pad stack">
        <SearchBox
          label="Search by name, action or run ID"
          role="combobox"
          aria-autocomplete="list"
          aria-controls="commands"
          aria-expanded="true"
          aria-activedescendant={results.length ? "command-" + selected : undefined}
          autoComplete="off"
          value={q}
          change={(value) => {
            change(value);
            select(undefined);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && results.length) {
              e.preventDefault();
              const next = selected + (e.key === "ArrowDown" ? 1 : -1);
              select(results[(next + results.length) % results.length].key);
            }
            if (e.key === "Enter" && results[selected]) {
              e.preventDefault();
              choose(results[selected]);
            }
          }}
        />
        <div role="status">
          {pending
            ? "Loading suggestions…"
            : results.length
              ? results.length + (results.length === 1 ? " result" : " results")
              : "No matches"}
          {!query && " · Try queue, lock or check drift"}
        </div>
        {problem && <ErrorBox error={"Some suggestions are unavailable. " + problem} />}
        <div
          id="commands"
          className="commands"
          role="listbox"
          aria-label="Destinations and actions"
        >
          {results.map((entry, i) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              key={entry.key}
              onClick={() => choose(entry)}
              id={"command-" + i}
              aria-selected={i === selected}
            >
              <span>
                {entry.title}
                {entry.detail && <span>{entry.detail}</span>}
              </span>
              <small>{entry.kind}</small>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
function Page({
  path,
  id,
  tab,
  child,
}: {
  path: string;
  id?: string;
  tab?: string;
  child?: string;
}) {
  switch (path) {
    case "workspaces":
      return id ? <Workspace id={id} tab={tab} run={child} /> : <Workspaces />;
    case "projects":
      return <Workspaces project={id} />;
    case "runs":
      return id ? <RunAlias id={id} /> : <RunList />;
    case "drift":
      return <DriftPage />;
    case "variables":
      return <Sets id={id} />;
    case "general":
      return <General />;
    case "permissions":
      return <Permissions tab={id} />;
    case "tokens":
      return <Tokens />;
    case "agents":
      return <Agents />;
    case "audit":
      return <Audit />;
    case "github":
      return <GitHub />;
    case "oidc":
      return <Gateway />;
    default:
      return <Unavailable />;
  }
}
function Unavailable() {
  return (
    <Empty title="Page unavailable">
      <Link to="/workspaces">Back to workspaces</Link>
    </Empty>
  );
}

function RunAlias({ id }: { id: string }) {
  const target = useRead("/v2/runs/" + id);
  if (target.status === 403 || target.status === 404) return <Unavailable />;
  return (
    <Data result={target}>
      {({ data }) => {
        const workspace = rel(data, "workspace");
        return workspace ? (
          <Navigate replace to={"/workspaces/" + workspace + "/runs/" + id} />
        ) : (
          <Unavailable />
        );
      }}
    </Data>
  );
}

// The provider and CLI use workspace names. The project links in the UI can
// also use IDs. Check the current workspace and project before redirecting.
const workspaceId = /^ws-[a-zA-Z0-9]{16}$/;
function WorkspaceAlias({ pathname }: { pathname: string }) {
  const { session, projects, loading } = useOrg();
  const app = pathname.startsWith("/app/");
  const prefix = "/app/" + encodeURIComponent(session.organization) + "/";
  const project = /^\/projects\/([\w -]+)\/(workspaces\/.+)$/.exec(pathname.replaceAll("%20", " "));
  const suffix = app
    ? pathname.startsWith(prefix)
      ? pathname.slice(prefix.length)
      : ""
    : (project?.[2] ?? pathname.slice(1));
  const match =
    /^workspaces\/([\w-]+)(\/(?:runs(?:\/run-[\w-]+)?|state|variables|settings))?\/?$/.exec(
      suffix,
    ) ??
    (app && /^([\w-]+)(\/runs\/run-[\w-]+)\/?$/.exec(suffix));
  const target = useRead(
    !match
      ? ""
      : !app && workspaceId.test(match[1])
        ? ws(match[1])
        : org(session) + "/workspaces/" + match[1],
  );
  if (!match || target.status === 403 || target.status === 404) return <Unavailable />;
  return (
    <Data result={target}>
      {({ data }) => {
        const projectId = rel(data, "project");
        if (
          project &&
          projectId !== project[1] &&
          !projects.some((p) => p.id === projectId && p.attributes.name === project[1])
        ) {
          return loading ? <p role="status">Loading…</p> : <Unavailable />;
        }
        return <Navigate replace to={"/workspaces/" + data.id + (match[2] ?? "")} />;
      }}
    </Data>
  );
}

type Sync = ReturnType<typeof useSync>;
function Shell({ session, sync }: { session: Session; sync: Sync }) {
  const directory = useDirectory(session);
  const { state, send } = sync;
  const status =
    state.phase === "live" ? "Live" : state.phase === "snapshot" ? "Syncing" : "Reconnecting";
  useEffect(() => {
    if (!directory.loading && state.phase === "snapshot")
      send({ type: "ready", generation: state.generation });
  }, [send, state, directory.loading]);
  const { workspaces, projects } = directory;
  const { principal } = session;
  const [light, toggle] = useState(() => localStorage.getItem("theme") === "light");
  const [menu, open] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuClose = useRef<HTMLButtonElement>(null);
  const [palette, show] = useState(false);
  const pathname = useLocation({ select: (l) => l.pathname });
  const normalized = pathname
    .replace(/^\/settings\/(general|permissions|oidc|tokens|agents|audit|github)(?=\/|$)/, "/$1")
    .replace(/^\/variable-sets(?=\/|$)/, "/variables");
  const [path = "workspaces", id, tab, child] = normalized.split("/").filter(Boolean);
  const workspaceAlias =
    path === "app" ||
    (path === "projects" && tab === "workspaces") ||
    (path === "workspaces" && id && !workspaceId.test(id));
  const page = path === "projects" || path === "app" ? "workspaces" : path;
  const title = navigation.find(([key]) => key === page)?.[1] ?? "Page unavailable";
  const detail =
    path === "workspaces"
      ? workspaces.find((w) => w.id === id)?.attributes.name
      : path === "projects"
        ? projects.find((p) => p.id === id)?.attributes.name
        : undefined;
  const items = pages(principal);
  const denied = restriction(page, principal);
  useEffect(() => {
    open(false);
    show(false);
  }, [pathname]);
  useEffect(() => {
    document.title = (detail ?? title) + " · " + session.organization + " · terroir";
  }, [detail, title, session.organization]);
  useEffect(() => {
    document.documentElement.classList.toggle("light", light);
    localStorage.setItem("theme", light ? "light" : "dark");
  }, [light]);
  useEffect(() => {
    if (!menu) return;
    const mobile = matchMedia("(max-width: 850px)");
    const dismiss = () => open(false);
    menuClose.current?.focus();
    mobile.addEventListener("change", dismiss);
    return () => {
      mobile.removeEventListener("change", dismiss);
      menuButton.current?.focus();
    };
  }, [menu]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) open(false);
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        if (!document.querySelector("dialog[open]")) show(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  function nav([key, label, Icon]: Entry) {
    return (
      <Link
        key={key}
        to={"/" + key}
        onClick={() => open(false)}
        className={path === key ? "selected" : ""}
      >
        <Icon />
        {label}
        {key === "workspaces" && <small>{workspaces.length}</small>}
      </Link>
    );
  }
  return (
    <Directory value={directory}>
      <a href="#main" className="skip" inert={menu}>
        Skip to content
      </a>
      {menu && (
        <button
          className="scrim"
          tabIndex={-1}
          onClick={() => open(false)}
          aria-label="Dismiss navigation"
        />
      )}
      <div
        id="navigation"
        className={menu ? "sidebar open" : "sidebar"}
        role={menu ? "dialog" : "complementary"}
        aria-modal={menu || undefined}
        aria-label="Navigation"
      >
        <div className="brand">
          <Link to="/workspaces" onClick={() => open(false)}>
            <img src={beret} alt="" />
            terroir
          </Link>
          <button
            ref={menuClose}
            className="ghost mobile"
            onClick={() => open(false)}
            aria-label="Close navigation"
          >
            <X />
          </button>
        </div>
        <div className="rail">
          <button className="jump" onClick={() => show(true)}>
            <Search />
            Jump to…
            <kbd>
              <Command />K
            </kbd>
          </button>
          <nav aria-label="Operate">
            <small>Operate</small>
            {items.slice(0, 4).map(nav)}
          </nav>
          {!!projects.length && (
            <nav aria-label="Projects">
              <small>Projects</small>
              {projects.slice(0, 8).map((p) => (
                <Link
                  key={p.id}
                  to={"/projects/" + p.id}
                  onClick={() => open(false)}
                  className={id === p.id ? "selected" : ""}
                >
                  <Folder />
                  {p.attributes.name}
                </Link>
              ))}
            </nav>
          )}
          <nav aria-label="Organization">
            <small>Organization</small>
            {items.slice(4).map(nav)}
          </nav>
        </div>
        <div className="profile row">
          <b aria-hidden="true">{principal.name.slice(0, 2).toUpperCase()}</b>
          <div>
            <strong>{principal.name}</strong>
            <p>
              {principal.owner
                ? "Organization owner"
                : principal.orgRole === "admin"
                  ? "Organization admin"
                  : "Member"}
            </p>
          </div>
        </div>
      </div>
      <div className="layout" inert={menu}>
        <header className="top spread">
          <div className="crumbs">
            <button
              ref={menuButton}
              className="mobile ghost"
              aria-label="Open navigation"
              aria-controls="navigation"
              aria-expanded={menu}
              onClick={() => open(true)}
            >
              <Menu />
            </button>
            <span>{session.organization}</span>
            <ChevronRight />
            {denied ? <span>{title}</span> : <Link to={"/" + page}>{title}</Link>}
            {detail && (
              <>
                <ChevronRight />
                <strong>{detail}</strong>
              </>
            )}
          </div>
          <div className="row">
            <button className="mobile ghost" aria-label="Search" onClick={() => show(true)}>
              <Search />
            </button>
            <span role="status" aria-label="Connection status">
              <Badge status={status} />
            </span>
            <button
              aria-label={light ? "Use dark mode" : "Use light mode"}
              className="ghost"
              onClick={() => toggle(!light)}
            >
              {light ? <Moon /> : <Sun />}
            </button>
          </div>
        </header>
        <main id="main" key={pathname}>
          {denied ? (
            <Empty title="Access required">
              <p>{denied}</p>
              <button onClick={refresh}>Refresh access</button>
            </Empty>
          ) : workspaceAlias ? (
            <WorkspaceAlias pathname={pathname} />
          ) : items.some(([key]) => key === page) &&
            [id, tab, child].every((part) => !part || /^[\w-]+$/.test(part)) ? (
            <Page path={path} id={id} tab={tab} child={child} />
          ) : (
            <Empty title="Page unavailable" />
          )}
        </main>
      </div>
      {palette && <Palette close={() => show(false)} />}
    </Directory>
  );
}
function SessionView({ sync }: { sync: Sync }) {
  const session = useRead<Session>("/session");
  return (
    <Data result={session}>
      {(user) => <Shell session={user} sync={sync} key={sessionKey(user)} />}
    </Data>
  );
}
function App() {
  const sync = useSync();
  if (sync.state.phase === "denied")
    return (
      <Empty title="Access changed">
        <a href="/">Reload and sign in</a>
      </Empty>
    );
  if (sync.state.phase === "connecting")
    return (
      <p className="pad" role="status">
        Connecting…
      </p>
    );
  return (
    <TokenScope connected={sync.state.phase !== "reconnecting"}>
      <SessionView key={sync.state.generation} sync={sync} />
    </TokenScope>
  );
}
const root = createRootRoute();
const router = createRouter({
  routeTree: root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: App }),
    createRoute({ getParentRoute: () => root, path: "$", component: App }),
  ]),
  scrollRestoration: true,
});
createRoot(document.getElementById("root")!).render(<RouterProvider router={router} />);
