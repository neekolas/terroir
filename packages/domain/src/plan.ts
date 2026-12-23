// A redacted plan replaces values with opaque markers. Compare them for equality
// and keep only names, for the web interface and for agents alike.
type Change = {
  actions: string[];
  importing?: object;
  before: Record<string, string> | null;
  after: Record<string, string> | null;
  after_unknown: Record<string, boolean>;
  replace_paths?: string[][];
};
type Item = { address: string; previous_address?: string; change: Change };
export type RedactedPlan = {
  plan_format_version: string;
  resource_changes: Item[];
  resource_drift: Item[];
  output_changes: Record<string, Pick<Change, "actions">>;
};
export type PlannedChange = {
  address: string;
  movedFrom?: string;
  action: string;
  destructive: boolean;
  // A question mark means known after apply.
  attributes: string[];
  forcesReplacement: string[];
};

const actions = new Map([
  ["no-op", ""],
  ["read", "Read"],
  ["create", "Create"],
  ["update", "Update"],
  ["delete", "Destroy"],
  ["forget", "Forget"],
  ["create,delete", "Replace · create first"],
  ["delete,create", "Replace · destroy first"],
  ["create,forget", "Create then forget"],
  ["forget,create", "Forget then create"],
]);
function action(change: Pick<Change, "actions">) {
  const label = actions.get(change.actions.join(","));
  if (label === undefined) throw Error("Unknown plan action");
  return label;
}

// Quoted instance keys may come from state, including on parent modules.
export function displayAddress(address: string) {
  const masked = address.replace(/\["(?:[^"\\]|\\.)*"\]/gu, "[…]");
  return /^(?:[\p{ID_Continue}.-]|\[(?:…|\d+)\])+$/u.test(masked) ? masked : "Address hidden";
}
function identifier(name: string) {
  if (!/^[\p{ID_Start}_][\p{ID_Continue}-]*$/u.test(name)) throw Error("Unknown plan name");
  return name;
}

export function plannedChanges(plan: RedactedPlan) {
  if (plan.plan_format_version !== "1.2") throw Error("Unknown plan format");
  const rows: PlannedChange[] = [];
  function resource({ address, previous_address, change }: Item, drift = false) {
    const movedFrom = previous_address && displayAddress(previous_address);
    const verb = [change.importing && "Import", movedFrom && "Move", action(change)]
      .filter(Boolean)
      .join(" + ");
    if (!verb) return;
    const { before, after, after_unknown: unknown, replace_paths = [] } = change;
    rows.push({
      address: displayAddress(address),
      movedFrom,
      action: drift
        ? change.actions[0] === "delete"
          ? "Drift · deleted"
          : "Drift · changed"
        : verb,
      destructive: !drift && change.actions.includes("delete"),
      attributes: Object.keys({ ...before, ...after, ...unknown })
        .filter((key) => unknown[key] === true || before?.[key] !== after?.[key])
        .map((key) => identifier(key) + (unknown[key] === true ? "?" : "")),
      forcesReplacement: [...new Set(replace_paths.flat().map(identifier))],
    });
  }
  for (const item of plan.resource_changes) resource(item);
  for (const [name, change] of Object.entries(plan.output_changes)) {
    const verb = action(change);
    if (verb)
      rows.push({
        address: "output." + identifier(name),
        action: verb,
        destructive: false,
        attributes: [],
        forcesReplacement: [],
      });
  }
  for (const item of plan.resource_drift) resource(item, true);
  return rows;
}
