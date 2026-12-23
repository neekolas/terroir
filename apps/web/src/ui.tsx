import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type InputHTMLAttributes,
} from "react";
import { Link } from "@tanstack/react-router";
import { Check, Copy, Search, X, Inbox, RefreshCw } from "lucide-react";
import { api, message, refresh, type Resource } from "./api";

export function Head({
  title,
  badges,
  description,
  children,
}: {
  title: ReactNode;
  badges?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="spread">
      <div>
        <div className="row">
          <h1>{title}</h1>
          {badges}
        </div>
        {description && <p>{description}</p>}
      </div>
      <div className="row">{children}</div>
    </header>
  );
}
export function Panel({
  title,
  tools,
  children,
}: {
  title?: ReactNode;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      {(title || tools) && (
        <div className="panelHead spread">
          <h2>{title}</h2>
          <div className="row">{tools}</div>
        </div>
      )}
      {children}
    </section>
  );
}
export function Table({ headers, children }: { headers: string[]; children: ReactNode }) {
  const labels = Object.fromEntries(
    headers.map((name, i) => ["--label" + (i + 1), JSON.stringify(name)]),
  );
  return (
    <div className="table">
      <table style={labels}>
        <thead>
          <tr>
            {headers.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Inbox size={23} />
      <strong>{title}</strong>
      {children}
    </div>
  );
}
export function ErrorBox({ error }: { error?: string }) {
  return error ? (
    <div role="alert" className="warning spread">
      {error}
      <button onClick={refresh}>
        <RefreshCw />
        Retry
      </button>
    </div>
  ) : null;
}
export function Data<T>({
  result,
  children,
  empty,
}: {
  result: { data?: T; error?: string };
  children: (data: T) => ReactNode;
  empty?: string | false;
}) {
  if (result.error) return <ErrorBox error={result.error} />;
  if (result.data === undefined)
    return (
      <p className="pad" role="status">
        Loading…
      </p>
    );
  if (empty !== false && Array.isArray(result.data) && !result.data.length)
    return <Empty title={empty ?? "No records yet"} />;
  return children(result.data);
}
export function SearchBox({
  value,
  change,
  label,
  placeholder = label,
  ...input
}: {
  value: string;
  change: (value: string) => void;
  label: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="search">
      <Search />
      <input
        {...input}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}
export function Tabs({
  base,
  items,
  current,
}: {
  base: string;
  items: Record<string, string>;
  current: string;
}) {
  return (
    <nav className="tabs" aria-label="Sections">
      {Object.entries(items).map(([path, label]) => (
        <Link
          key={path}
          className={current === path ? "selected" : ""}
          to={base + (path ? "/" + path : "")}
          activeOptions={{ exact: !path }}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
export function Badge({ status }: { status?: string }) {
  if (!status) return <>—</>;
  const tone = /^(applied|healthy|planned_and_finished|enabled|active|finished|live)$/i.test(status)
    ? "good"
    : /error|fail|destroy|uncertain/i.test(status)
      ? "bad"
      : /planned|locked|paused|drift|pending|reconnecting/i.test(status)
        ? "warn"
        : /ing$|queued/.test(status)
          ? "info"
          : "";
  return <span className={"badge " + tone}>{status.replaceAll("_", " ")}</span>;
}
export function Managed({
  item,
  managed = item?.attributes["iac-managed"],
  editing,
}: {
  item?: Resource;
  managed?: boolean;
  editing?: boolean;
}) {
  if (!managed) return null;
  return editing ? (
    <p className="line">
      <strong>Managed by Terraform.</strong> These settings are read-only here. Make changes in
      Terraform.
    </p>
  ) : (
    <span className="chip" title="Read-only here. Make changes in Terraform.">
      Managed by Terraform
    </span>
  );
}
export function CopyButton({ value }: { value: string }) {
  const [status, set] = useState("");
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          set("Copied");
        } catch {
          set("Copy failed");
        }
        setTimeout(() => set(""), 2000);
      }}
    >
      {status === "Copied" ? <Check /> : <Copy />}
      {status || "Copy"}
    </button>
  );
}
export function Field({
  label,
  name,
  optional,
  ...props
}: { label: string; name: string; optional?: boolean } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label>
      {label}
      <input name={name} required={!optional} {...props} />
    </label>
  );
}
export function CheckBox({
  label,
  name,
  checked,
  required,
}: {
  label: string;
  name: string;
  checked?: boolean;
  required?: boolean;
}) {
  return (
    <label className="check">
      <input type="checkbox" name={name} defaultChecked={checked} required={required} />
      {label}
    </label>
  );
}
// Saves a control at once. It keeps the new value until `source`, the data
// that the stored value comes from, has been read again.
export function useSaved<T>(source: unknown, stored: T, save: (value: T) => Promise<unknown>) {
  const [chosen, choose] = useState<{ value: T; saved?: boolean }>();
  const [error, setError] = useState("");
  useEffect(() => choose((now) => (now?.saved ? undefined : now)), [source]);
  async function change(value: T) {
    if (chosen) return;
    choose({ value });
    setError("");
    try {
      await save(value);
      choose({ value, saved: true });
    } catch (e) {
      choose(undefined);
      setError(message(e));
    }
    refresh();
  }
  return { value: chosen ? chosen.value : stored, busy: !!chosen, error, change };
}
// Disabling a busy control would take the keyboard focus away from it.
export function Switch({
  label,
  source,
  on,
  disabled,
  save,
}: {
  label: string;
  source: unknown;
  on: boolean;
  disabled?: boolean;
  save: (on: boolean) => Promise<unknown>;
}) {
  const { value, busy, error, change } = useSaved(source, on, save);
  return (
    <>
      {error && (
        <p className="bad" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        role="switch"
        className="switch"
        aria-label={label}
        aria-checked={value}
        aria-disabled={busy}
        disabled={disabled}
        onClick={() => change(!value)}
      />
    </>
  );
}
export function Select({
  label,
  name,
  value,
  options,
  optional,
}: {
  label: string;
  name: string;
  value?: string;
  options: readonly (string | [string, string])[];
  optional?: boolean;
}) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={value} required={!optional}>
        {options.map((option) => {
          const [id, title] = typeof option === "string" ? [option, option] : option;
          return (
            <option key={id} value={id}>
              {title}
            </option>
          );
        })}
      </select>
    </label>
  );
}
export const choices = (items: Resource[]): [string, string][] =>
  items.map((item) => [item.id, item.attributes.name]);
export const Reason = () => <Field label="Reason" name="reason" pattern=".*\S.*" maxLength={500} />;
export function Modal({
  title,
  close,
  children,
  busy,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // Close before React removes the dialog so the browser restores focus to its opener.
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    node.querySelector<HTMLElement>("input:not([type=checkbox]), textarea, select")?.focus();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="spread panelHead">
        <h2>{title}</h2>
        <button type="button" className="ghost" disabled={busy} aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export type ActionProps = {
  label: ReactNode;
  title: string;
  submit: (form: FormData) => Promise<unknown>;
  children?: ReactNode;
  primary?: boolean;
  danger?: boolean;
  confirm?: string;
  save?: string;
  disabled?: boolean;
};
export function Action({
  onOpen,
  ...props
}: ActionProps & { onOpen?: (action: ActionProps) => void }) {
  // Freeze reviewed values, including the expected state head, until the dialog closes.
  const [opened, open] = useState<ActionProps>();
  return (
    <>
      <button
        type="button"
        disabled={props.disabled}
        className={props.primary ? "primary" : props.danger ? "danger" : ""}
        onClick={() => (onOpen ?? open)(props)}
      >
        {props.label}
      </button>
      {opened && <ActionDialog opened={opened} close={() => open(undefined)} />}
    </>
  );
}
export function ActionDialog({ opened, close }: { opened: ActionProps; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  return (
    <Modal title={opened.title} busy={busy} close={close}>
      <form
        aria-busy={busy}
        autoComplete="off"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending.current) return;
          const form = new FormData(event.currentTarget);
          if (opened.confirm && form.get("confirm") !== opened.confirm) {
            setError("Confirmation does not match.");
            return;
          }
          pending.current = true;
          setBusy(true);
          setError("");
          try {
            await opened.submit(form);
            close();
            refresh();
          } catch (e) {
            setError(message(e));
          } finally {
            pending.current = false;
            setBusy(false);
          }
        }}
      >
        <div className="form-body">
          <fieldset disabled={busy} className="stack pad">
            {opened.children}
            {opened.confirm && (
              <Field
                label={"Type " + opened.confirm + " to confirm"}
                name="confirm"
                spellCheck={false}
              />
            )}
          </fieldset>
        </div>
        <footer className="row">
          {error && (
            <p className="bad" role="alert">
              {error}
            </p>
          )}
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className={opened.danger ? "destructive" : "primary"}
            disabled={busy}
          >
            {busy ? "Submitting…" : (opened.save ?? opened.label)}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
export function Remove({
  path,
  name,
  disabled,
  label = "Delete",
  payload,
}: {
  path: string;
  name: string;
  label?: string;
  disabled?: boolean;
  payload?: object;
}) {
  return (
    <Action
      disabled={disabled}
      title={label + " " + name + "?"}
      label={label}
      danger
      submit={() => api(path, "DELETE", payload)}
    >
      <p>
        You are about to {label.toLowerCase()} <strong>{name}</strong>.
      </p>
    </Action>
  );
}
