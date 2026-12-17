import {
  initialRun,
  nextRun,
  terminal,
  waiting,
  type RunEvent,
  type RunState,
} from "@terroir-infra/domain";

// The clock and executor are fictional. Only the domain reducer advances a run.
const receiptId = "example";
const deadline = 7 * 86_400_000;
const start: RunEvent = { type: "begin", phase: "plan" };
const plan = (hasChanges: boolean): RunEvent => ({
  type: "plan-completed",
  hasChanges,
  allowEmptyApply: false,
  deadline,
});

function describe(s: RunState): [string, string] {
  if (s.recovery?.retryId) {
    return [
      "A fresh plan is queued",
      "The original run stays closed. The retry has its own ID and requires a new approval.",
    ];
  }
  if (s.recovery) {
    return s.recovery.stopped
      ? [
          "Review the checkpoint",
          "An authorized operator can request a fresh plan after checking inventory and acknowledging the risk of duplicate changes.",
        ]
      : [
          "The apply is uncertain",
          "Terroir has no reliable final result. New writes are blocked. Verify the runner stopped before choosing a recovery action.",
        ];
  }
  if (s.stop && !terminal(s)) {
    return [
      "Waiting for the runner to stop",
      "The public status stays the same while Terroir closes the attempt. A late success cannot change the stop decision.",
    ];
  }
  switch (s.status) {
    case "pending":
      return [
        "Ready to plan",
        "The run is queued. Active writers, locks or maintenance can delay planning.",
      ];
    case "planning":
      return [
        "Terraform is planning",
        "Choose whether the configuration changes anything. No resources have been applied.",
      ];
    case "planned":
      return [
        "Waiting for approval",
        "The plan has changes. It holds its place in the workspace until you approve, discard or reach the deadline.",
      ];
    case "planned_and_saved":
      return [
        "The plan is saved",
        "Other writers can proceed. On approval, Terroir queues this plan and checks that it is still current.",
      ];
    case "planned_and_finished":
      return s.planOnly
        ? [
            "Speculative plan complete",
            "This run can never apply. A change needs a new, non-speculative run.",
          ]
        : ["No changes", "The run finished without an apply. There is nothing to approve."];
    case "confirmed":
      return [
        "Approved for apply",
        "Terroir checks the state version, inputs and authorization before applying the saved plan.",
      ];
    case "applying":
      return [
        "Terraform is applying",
        "A provider can change infrastructure before the first checkpoint. Try interrupting this example to see the recovery path.",
      ];
    case "applied":
      return [
        "Apply complete",
        "Check the new state and outputs. The workspace can admit its next writer.",
      ];
    case "discarded":
      return ["Plan discarded", "This run can no longer apply. The next change needs a new plan."];
    case "errored":
      return [
        "Run failed",
        "Inspect the phase log and check for partial changes before starting again.",
      ];
    case "force_canceled":
    case "canceled":
      return [
        "Run canceled",
        "Cancellation never rolls back provider changes. Check what completed.",
      ];
  }
}

type Choice = [label: string, event: RunEvent];

function choices(s: RunState): Choice[] {
  if (s.recovery)
    return [
      ["Verify stop", { type: "verified-stop", receiptId }],
      ["Authorize a fresh plan", { type: "retried", receiptId, retryId: "example-retry" }],
    ];
  if (terminal(s)) return [];
  if (s.stop) {
    const options: Choice[] = [
      s.status === "applying"
        ? [
            "Close without a final checkpoint",
            { type: "settled", recovery: { receiptId, stopped: false, headId: null } },
          ]
        : ["Finish closing", { type: "settled" }],
    ];
    if (s.cancelRequestedAt !== undefined) {
      options.push([
        "Force cancel after 30s",
        { type: "stop", reason: "force_canceled", now: s.cancelRequestedAt + 30_000 },
      ]);
    }
    return options;
  }
  if (waiting(s))
    return [
      ["Approve plan", { type: "approve", now: 1, commentRequired: false }],
      ["Discard", { type: "stop", reason: "discarded", now: 1 }],
      ["Let 7 days pass", { type: "expire", now: deadline }],
    ];
  const options: Choice[] = [
    ["Start planning", start],
    ["Plan has changes", plan(true)],
    ["No changes", plan(false)],
    ["Start apply", { type: "begin", phase: "apply" }],
    ["Apply succeeds", { type: "applied" }],
    ["Cancel run", { type: "stop", reason: "canceled", now: 1 }],
  ];
  if (s.status === "planning" || s.status === "applying") {
    options.push([
      s.status === "applying" ? "Interrupt apply" : "Plan fails",
      { type: "stop", reason: "errored", now: 1 },
    ]);
  }
  return options;
}

export function startExplorer(panel: HTMLElement) {
  const mode = panel.querySelector("select")!;
  const back = panel.querySelector<HTMLButtonElement>("#back")!;
  const reset = panel.querySelector<HTMLButtonElement>("#restart")!;
  const decisions = panel.querySelector<HTMLElement>("#decisions")!;
  const history: RunState[] = [];

  function render(moveFocus = false) {
    const current = history.at(-1)!;
    const [title, message] = describe(current);
    panel.querySelector("strong")!.textContent = title;
    panel.querySelector("p")!.textContent = message;
    panel.querySelector("ol")!.replaceChildren(
      ...history.flatMap((step, i) => {
        if (step.status === history[i - 1]?.status) return [];
        const item = document.createElement("li");
        item.textContent = step.status;
        return [item];
      }),
    );
    back.disabled = history.length <= 1;
    const buttons = choices(current).flatMap(([label, event]) => {
      const next = nextRun(current, event);
      if (!next) return [];
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => {
        history.push(next);
        render(true);
      });
      return [button];
    });
    decisions.replaceChildren(...buttons);
    if (moveFocus) (buttons[0] ?? reset).focus({ preventScroll: true });
  }

  function begin(preview = false) {
    const first = initialRun({
      planOnly: mode.value === "speculative",
      savePlan: mode.value === "saved",
      autoApply: mode.value === "auto",
    });
    history.length = 0;
    history.push(first);
    if (preview) {
      const planning = nextRun(first, start)!;
      history.push(planning, nextRun(planning, plan(true))!);
    }
    render();
  }
  mode.addEventListener("change", () => begin());
  reset.addEventListener("click", () => begin());
  back.addEventListener("click", () => {
    history.pop();
    render();
    if (back.disabled) reset.focus({ preventScroll: true });
  });
  begin(true);
  panel.hidden = false;
}
