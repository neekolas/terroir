# Pre-implementation design review

[Reviewed source](https://github.com/neekolas/terroir/tree/8c4cfb23781d24a653864785fefd0fefe86dbec1/docs) · [Resolution contracts](../architecture/09-implementation-contracts.md) · [Test plan](testing.md)

These findings describe the December 16 snapshot before corrections. Five independent finders and one verifier found **39 confirmed defects** (5 critical, 31 major, 3 minor) and **2 unproven risks** (R10 and R30). The verifier exercised SQLite DDL, trust matching, JSON includes and simulator examples. The orchestrator separately reproduced R01 and R04 with stock Terraform 1.17.3. No full application existed at review time. Line references below use the original chapter numbers.

## R01 · Stock Terraform cannot send the required executor Bearer header

[CRITICAL] [bug] · CONFIRMED · `docs/architecture/02-actor-state-and-crypto.md:1073`

The override relies on TF_HTTP_* for Bearer auth. Terraform sends Basic when given a username and otherwise omits that header. The required GET or lock fails before a plan can run.

Evidence: 02:1073–1081, 03:280–288, 04:308,728, 06:145. TF internal/backend/remote-state/http/backend.go:63–71,239–249 and client.go:56–58.

Test: Run stock init and plan against a header-recording backend using the prescribed environment. Assert the first authenticated request succeeds.

## R02 · Per-object state keys have no durable home in the supplied schema

[CRITICAL] [bug] · CONFIRMED · `docs/architecture/02-actor-state-and-crypto.md:693`

The writer discards the random key after wrapping it. The state and quarantine tables only retain a slot and MD5, and the public keyring table is absent. The prescribed insert fails. A slot alone cannot recover the object key. Only bootstrap has a sidecar exception.

Evidence: 02:441–462,693–731,1162–1164,1193–1200,1256. SQLite reproduced missing pq_kek_keyring and missing pq_wrapped_ssec_key in both tables.

Test: Apply the supplied DDL. Store two independent versions and a refused state, restart the actor, and verify each object by hash.

## R03 · An interrupted apply can advance the queue without the last mutations

[CRITICAL] [bug] · CONFIRMED · `docs/architecture/04-workflows-runners-and-streaming.md:735`

A resource changes before the first persisted checkpoint. A hard kill prevents graceful flush and leaves no refused POST to stage. Error and force-cancel cleanup release the lock and wake the next run. A two-second fixture cannot assume a periodic checkpoint.

Evidence: 04:672–693,735–736,766–776, 06:375,388. TF internal/command/command.go:35, meta.go:753–762, internal/backend/local/hook_state.go:48–64, internal/states/remote/state.go:231–235, internal/states/statemgr/persistent.go:190–191. The default minimum interval is 20 seconds.

Test: Kill immediately after a completed mutation, before any POST. Require the successor to remain blocked until state is verified or reconciled.

## R04 · Cloud cutover rejects the migration flag and can delete the only state copy

[CRITICAL] [bug] · CONFIRMED · `docs/architecture/07-bootstrap-and-terraform-module.md:624`

Terraform rejects -migrate-state when entering cloud mode. The next shell command deletes both copies even after a nonzero exit in a normal interactive shell. The recovery procedure and test plan repeat the invalid command.

Evidence: 07:622–627,636, 06:268–272,344,387, 02:1281, docs/other-implementations/integration-test-suites.md:279,382. TF internal/command/meta_backend.go:2922–2964.

Test: Use a disposable populated local backend. Exercise failed and declined cutovers. Require both files to survive until the remote lineage, serial and expected resources are verified.

## R05 · Speculative bootstrap plans inherit Cloudflare write authority

[CRITICAL] [bug] · CONFIRMED · `docs/architecture/07-bootstrap-and-terraform-module.md:246`

A same-repository PR allowed to plan runs Terraform code with the bootstrap workspace's editable account token and state access. The token can edit Access, DNS and account tokens. The plan restriction on terroir API calls and split AWS/GCP roles do not constrain that credential. Masking stored token attributes also leaves them in state.

Evidence: 07:109–115,181–188,246–247,605,627, 04:312–328, 08:1096–1105,1401. [Cloudflare account token value](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/internal/services/account_token/schema.go#L183-L187) and [Terraform sensitive values](https://developer.hashicorp.com/terraform/language/block/output#sensitive).

Test: With synthetic credentials, inspect a PR plan's environment and readable state. Require neither to contain any apply or deployment credential.

## R06 · The commit preconditions drop the ticket check while unlocked

[MAJOR] [bug] · CONFIRMED · `docs/architecture/02-actor-state-and-crypto.md:1136`

Pause a local writer after prepare and force-unlock during its R2 upload. No successor acquires the lock. The precondition table checks the ticket only while locked, so a higher serial passes those checks. The sequence diagram requires an active ticket even here. The two specifications disagree.

Evidence: 02:1100–1109,1133–1136. 03:237 blocks force-unlocking an executing container, not this local path. 04:732 additionally protects the runner path.

Test: Resume the delayed local commit before the next lock. Expect lock-lost and an unchanged state head.

## R07 · Graceful phase cancellation is retried or reported as failure

[MAJOR] [bug] · CONFIRMED · `docs/architecture/04-workflows-runners-and-streaming.md:579`

A canceled plan is unsuccessful without tf_error and enters the configured retry. A successful retry on an auto-apply run can dispatch apply. An unsuccessful canceled apply becomes errored. Only waiting runs handle cancel explicitly.

Evidence: 04:161,424–430,569–582,593–597,617,659–675,749.

Test: Return canceled from a fake active plan and apply. Assert one dispatch each, no successor phase, and final status canceled.

## R08 · A queued run can time out before its predecessor's approval

[MAJOR] [bug] · CONFIRMED · `docs/architecture/04-workflows-runners-and-streaming.md:532`

An earlier normal run can wait seven days. A later run times out after one day outside the cleanup try block. Its queue row remains and can be selected for wakeup after its workflow is gone.

Evidence: 04:522–543,626–633,692–693, 02:734–745. [Workflow event timeouts](https://developers.cloudflare.com/workflows/build/events-and-parameters/).

Test: Queue B and C behind A. Advance beyond B's timeout, then confirm A. Require B to be removed and a live waiter to receive the turn.

## R09 · A parked plan resumes without reacquiring its workspace turn

[MAJOR] [bug] · CONFIRMED · `docs/architecture/04-workflows-runners-and-streaming.md:605`

A parks and releases the queue. B acquires it but has not advanced the serial. A is confirmed and passes the freshness check, then starts apply without requeueing. The backend owner check can reject it too late.

Evidence: 04:522–540,605–614,643–658,318, 03:252,286–287,598.

Test: Confirm a saved plan while a different run holds the same serial. Assert no dispatch until ownership returns and freshness is rechecked.

## R10 · Replay safety has no specified dispatch guard or receipt schema

[MAJOR] [verification-gap] · UNPROVEN · `docs/architecture/04-workflows-runners-and-streaming.md:374`

A repeat executePhase call enters the preparing upsert and can reach dispatch again if the upsert overwrites the prior receipt. The named CAS is absent from both schemas. A second actual mutation remains unproven because upsertReceipt and replay behavior are unspecified and automatic apply retries are disabled.

Evidence: 04:184–189,372–396,411–416,650–658,966, 02:679–745,963–977. The visible path never inspects a previous receipt.

Test: Drop the response after dispatch, redeliver the same phase across restart and count daemon invocations. Require receipt adoption or refusal before a second dispatch.

## R11 · Different actor names address different state for the same entity

[MAJOR] [bug] · CONFIRMED · `docs/architecture/02-actor-state-and-crypto.md:81`

Initialization by run:run-X or workspace:ws-X and subsequent lookups by run-X or ws-X address different objects. Identity pinning inside one instance cannot join them. The audit singleton has the same discrepancy.

Evidence: 02:81–90, 03:261, 04:376,518–519,551,712, 05:663–664, 06:150.

Test: Create a workspace and run with the specified canonical keys, then fetch grants, logs and workflow status through their actual lookups. Compare object IDs.

## R12 · The drift scheduler queries missing columns and dispatches an invalid phase

[MAJOR] [bug] · CONFIRMED · `docs/architecture/04-workflows-runners-and-streaming.md:807`

The D1 lookup needs assessments_enabled, drift_auto_paused and next_drift_check_at. None exists on the directory. The separate workspace schedule uses other names. Runner metadata rejects drift even if a due job is supplied directly.

Evidence: 04:67,807–816, 02:515–534,790–800,963–977. SQLite returned no such column assessments_enabled and rejected the drift CHECK after accepting the plan control.

Test: Execute the due query and insert a drift runner against the documented schemas.

## R13 · Access routing conflicts with machine requests and browser sync

[MAJOR] [bug] · CONFIRMED · `docs/architecture/05-auth-rbac-and-oidc.md:343`

The bootstrap allow policy catches signed uploads, log URLs and /internal runner calls that lack browser SSO. Conversely the /api/* bypass also matches /api/internal/sync, where the browser verifier needs a JWT assertion. The bootstrap policies provide no authenticated exception for that route.

Evidence: 05:343–356,392–393, 06:23,108,236–237, 07:18, 03:89,246,259,284–288. [Cloudflare Bypass](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/#bypass).

Test: Through the configured Access apps, upload with only a signature, read state with only runner auth, then perform a signed-in SPA sync. Check for redirects and missing assertions.

## R14 · The state redirect has no deployed host and retains the user's Bearer token

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:273`

The deployment provisions one host. The redirect adds a downloads subdomain with no corresponding DNS or Worker binding. Even after provisioning, Go considers a child domain eligible to receive Authorization.

Evidence: 01:602–604, 07:19, 03:80,273,592. SDK state_version.go:395–404, tfe.go:285–306. Go 1.26.11 src/net/http/client.go:44–50,689,1005–1021.

Test: Follow an SDK download through a two-host test transport. Verify the destination resolves, receives no Bearer header and returns the expected bytes.

## R15 · Unconstrained reads break revocation and stock-client consistency

[MAJOR] [bug] · CONFIRMED · `docs/architecture/05-auth-rbac-and-oidc.md:551`

A revoked token can issue a GET using an older replica. The primary route list misses /api/v2/state-versions/:id/download. A separate stock client reading by name immediately after create can also hit an older replica. The SDK does not echo the custom bookmark, and the middleware skips the cookie for Bearer callers.

Evidence: 02:259–301,310–320, 03:68–70,228,273, 05:551–554,940. SDK tfe.go:285–317. [D1 consistency](https://developers.cloudflare.com/d1/best-practices/read-replication/).

Test: Force a replica behind a revoke and a create. Use unmodified go-tfe to download with the old token and to read the newly created workspace with a valid token. Expect denial and success respectively.

## R16 · The gateway trusts its caller to pair bindings, phases and exchange destinations

[MAJOR] [bug] · CONFIRMED · `docs/architecture/05-auth-rbac-and-oidc.md:775`

The RPC accepts a binding, provider and custom endpoint. It checks only that getToken exists before passing the token and caller-supplied request to the exchange function. A mismatched control-plane request can select a different audience or recipient. The refresh handler's check only covers that handler. This finding concerns private caller authority.

Evidence: 05:728–735,742–755,773–784,801–805,943, 02:468–476. [Cloudflare gateway model](https://developers.cloudflare.com/workers/configuration/federated-credentials/custom-provider-gateways/).

Test: Use a fake binding and STS. Submit a plan request paired with an apply binding, then a mismatched custom endpoint. Both must fail before minting or network I/O.

## R17 · Google executable credentials expect a federation subject token

[MAJOR] [bug] · CONFIRMED · `docs/architecture/05-auth-rbac-and-oidc.md:798`

The gateway completes STS and service account impersonation and returns an OAuth access token. A workload identity executable must return an OIDC ID token or SAML assertion for the client to exchange. The final bearer response cannot satisfy that contract.

Evidence: 05:767–770,788,798, 04:333. [Google workload identity executable format](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-providers).

Test: Use the stock Google auth library with the prescribed ADC file and mocked gateway. Require initial acquisition and renewal without returning a raw identity token to the runner.

## R18 · CI matching can elevate an event or override a narrower rule

[MAJOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:478`

The fallback grants apply to issue_comment on the default branch. On a push, requesting apply discards a matching workspace plan rule before sorting, so a broader project apply rule wins. Both cases returned project apply when running the matcher.

Evidence: 08:390–392,465–485,559–599. [GitHub issue_comment ref](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issue_comment).

Test: Use matching exact claims for issue_comment on main, then a push with overlapping workspace plan and project apply rules. Neither may grant apply.

## R19 · The specified initial and GitHub migrations cannot run together

[MAJOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:335`

0001 already defines github_oidc_trust_rules and api_tokens.ci_scope_json. 0002 creates both again, expects different IDs, and indexes a tier that 02 calls token_type. The alternate 05 schema also already defines ci_scope_json.

Evidence: 02:351,412–425,495–513, 05:179,243–258, 08:335–351,369–377,1431. SQLite reproduced duplicate table and duplicate column errors independently.

Test: Apply 0001 followed by 0002 to empty SQLite and insert a scoped CI token with its trust rule.

## R20 · The Actions examples require an unsupported runtime and undeclared permissions

[MAJOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:726`

Both manifests specify node22. GitHub's JavaScript action runtimes omit that value. The reusable workflow also asks for write privileges that its sample caller leaves to repo defaults. A read-only default cannot support the requested checks and PR comments.

Evidence: 08:726,853,1318–1322,1371–1392. [Action runtimes](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax#runsusing-for-javascript-actions) and [reusable workflow permissions](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations).

Test: Validate both manifests and invoke the reusable workflow from a repo with read-only defaults. Verify token acquisition, checks and comments.

## R21 · The action's plan mode submits a forbidden configuration version

[MAJOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:895`

Mode plan asks for plan permission, then sets speculative to false. The API permits that creation only to writers. It fails before upload.

Evidence: 08:643–644,866–868,882–895, 03:243.

Test: Run mode plan against a plan-only trust rule. Expect the intended plan to run without allowing a mutating run.

## R22 · The general preset map grants raw state to CI read and plan tokens

[MAJOR] [bug] · CONFIRMED · `docs/architecture/05-auth-rbac-and-oidc.md:655`

The CI resolver directly inherits the workspace preset. Both read and plan include stateVersions read, which authorizes full state download. The dedicated CI map permits only non-sensitive outputs at read level.

Evidence: 05:639–655, 08:640–645, 03:270–276.

Test: Use each of read and plan CI tokens to request same-workspace non-sensitive outputs and raw state. Expect outputs only.

## R23 · The CI matcher permits credentials longer than fifteen minutes

[MAJOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:600`

The rule schema and module allow 3600 seconds. The supplied example requests 1800 and the matcher returns 1800 when TTL is omitted. This exceeds the authentication contract.

Evidence: 08:346,600–604,1093,1144–1151,1404, 05:542,946, 02:506. Executed matcher result was 1800.

Test: For a 1800-second rule with omitted or larger requested TTL, reject the rule or cap the grant at 900.

## R24 · Self-management loses its provider credentials after cutover

[MAJOR] [bug] · CONFIRMED · `docs/architecture/07-bootstrap-and-terraform-module.md:606`

The only specified TFE_TOKEN is revoked. Neither the executor nor CI token can manage teams and trust rules, and the user's login remains local. The bootstrap Cloudflare token also lacks every Worker permission accepted to read the managed custom domain.

Evidence: 07:227,232–235,246,602–627, 04:312–319, 05:649–655, 08:645–648. [Cloudflare domain read permissions](https://developers.cloudflare.com/api/workers/domains/methods/get/).

Test: Revoke the bootstrap token, remove workstation credentials and run a remote refresh and approved team update using only the documented identities.

## R25 · The runner's scheduling policy lacks an image and runtime size selection

[MAJOR] [bug] · CONFIRMED · `docs/architecture/01-monorepo-and-boundaries.md:579`

The durable-object policy places a Dockerfile at the top level and passes instanceType at startup. This policy requires a named image for the custom runner and startup selection via image and instance.

Evidence: 01:579–584, 04:202–214,380–387. [Cloudflare scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/).

Test: Type-check the config and launch both standard-1 and standard-2 runners. Confirm the selected image exposes the expected daemon.

## R26 · Deployment can reset the runner before a supported apply finishes

[MAJOR] [bug] · CONFIRMED · `docs/architecture/01-monorepo-and-boundaries.md:860`

Start a 90-minute apply and deploy a minute later. The active DO reaches its 3600-second delay before completion. Cloudflare can reset it and end the open RPC. Deferral gives no completion guarantee.

Evidence: 01:860–871, 04:396–420,650–658. [Cloudflare code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/).

Test: Use a shortened max delay and a longer active phase. Deploy mid-phase and verify continuous execution or safe recovery without duplicate dispatch.

## R27 · The bootstrap trust rules fail their module's input type

[MAJOR] [bug] · CONFIRMED · `docs/architecture/07-bootstrap-and-terraform-module.md:180`

The caller supplies github_org, github_repo, scope_target and permissions_preset. The input type requires repository_pattern, workflow_ref_pattern and max_permission. The write preset also lacks a matching enum value.

Evidence: 07:179–205, 08:1127–1152.

Test: Validate the example as the module's input and assert the resulting project, workspace, workflow and permission values.

## R28 · The Terraform apply cannot publish a new gateway audience

[MAJOR] [bug] · CONFIRMED · `docs/architecture/07-bootstrap-and-terraform-module.md:323`

The module contains comments in place of the binding update. Cloudflare provider v5.30.0's Worker version binding validator omits OIDC tokens. The alternative generated manifest has no consumer in the hard-coded gateway config. New audiences remain absent at runtime.

Evidence: 07:22,253,323,363–367, 01:798–815, 05:775–778. [Cloudflare provider validator](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/internal/services/worker_version/schema.go#L515-L559).

Test: Add one new workspace via the supplied module. After that apply alone, require the deployed gateway to resolve its plan and apply bindings.

## R29 · The direct S3 recovery example cannot read or safely update state

[MAJOR] [bug] · CONFIRMED · `docs/architecture/06-frontend-sync-bootstrap-and-testing.md:325`

The backend references an input variable and omits encrypt=true, so removing the expression and using only the environment still omits SSE-C headers. The sample points at a historical state key in the artifacts bucket. The later instruction says to use a fresh repair key but never seeds that copy. A writable historical key would target the original for updates.

Evidence: 06:305–315,319–342, 02:1255–1277. TF internal/backend/remote-state/s3/backend.go:835, client.go:132–159,216–225. [Backend restrictions](https://developer.hashicorp.com/terraform/language/backend).

Test: With an offline test bucket, initialize the sample, verify a populated repair copy and apply a change. Assert original bytes and metadata are unchanged.

## R30 · Log-only connections lack a documented revocation lookup

[MAJOR] [verification-gap] · UNPROVEN · `docs/architecture/05-auth-rbac-and-oidc.md:686`

A browser opens a run socket and loses its hub socket. Revocation iterates connected users at the hub. No durable user-to-run registration is shown, so the hub may not know which run to disconnect. The explicit disconnect requirement could be implemented by an unstated lookup. Actual leakage remains unproven.

Evidence: 06:149–153, 05:685–688, 02:984–1015. The run upgrade goes directly to RunDO.

Test: Keep the run stream alive, disconnect the hub, hibernate the actors and revoke access. Require close code 4003 before the next log chunk.

## R31 · The initial snapshot can skip a concurrent delta

[MAJOR] [verification-gap] · CONFIRMED · `docs/architecture/06-frontend-sync-bootstrap-and-testing.md:109`

The diagram reads D1 then returns a hub sequence without tying it to the returned rows. If a concurrent mutation reaches the hub between the row read and cursor selection, replay from that cursor skips it. The same gap arises if a replica is behind the selected sequence.

Evidence: 06:108–116,126–131, 02:328–339. No consistent snapshot boundary is specified.

Test: Pause the snapshot after its D1 read, publish one change and resume the upgrade. Require that change in the returned rows or replay.

## R32 · The SDK conformance gate selects deferred features

[MAJOR] [verification-gap] · CONFIRMED · `docs/architecture/06-frontend-sync-bootstrap-and-testing.md:403`

The prefix filter includes workspace SSH key tests and organization tests that create agent pools. The exclusions are prose only. A source scan matched 169 top-level declarations including both SSH cases.

Evidence: 06:395–407, 07:306. SDK workspace_integration_test.go:2573–2593,2619–2645 and organization_integration_test.go:271,438–442.

Test: Expand the filter against the pinned SDK and assert no selected case creates SSH keys or agent pools.

## R33 · Blanket token-mint denial breaks supported provider resources

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:326`

The Terraform provider authenticates with an API token. Both resources issue token creation requests, which the route's blanket 403 rejects even for an authorized owner.

Evidence: 03:326, docs/product/prd-1.0.md:62. Provider internal/provider/resource_tfe_team_token.go:254 and resource_tfe_organization_token.go:134.

Test: Create each token resource using an owner credential, then verify a CI credential cannot do so.

## R34 · The output consumer contract omits the provider's actual read path

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:228`

The standard and ephemeral resources read a workspace by name with include=outputs, then individually fetch sensitive outputs. The workspace endpoint requires Workspace Read and individual reads require state:download. Output-only execution grants cover neither request.

Evidence: 03:228,234,274–276, 05:651, 07:290. Provider internal/provider/data_source_outputs.go:152–172 and ephemeral_resource_outputs.go:100–118. SDK workspace.go:341.

Test: From an output-only consumer, exercise both provider resources with an authorized sensitive and a normal output. Require full state download to remain denied.

## R35 · Workspace variable refresh lacks an item GET route

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:294`

The matrix defines collection GET and item PATCH and DELETE. The provider issues an item GET by workspace and variable ID.

Evidence: 03:294–297, 07:268. Provider internal/provider/resource_tfe_variable.go:594 and SDK variable.go:197–199.

Test: Create a tfe_variable, refresh and require the item GET to return the resource with correct value masking.

## R36 · The workspace list contract misses indexed tag filters

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:226`

The API describes search[tags] for key/value queries. For map tags, Terraform passes TagBindings and the SDK sends filter[tagged][i][key] and [value]. Ignoring those parameters can select unrelated workspaces.

Evidence: 03:226,596, 06:378. TF internal/cloud/backend.go:678,1422–1429. SDK workspace.go:783–790, tag.go:34–42.

Test: List workspaces with the same key but different values and case. Use the stock map syntax and require only the exact pair.

## R37 · The API omits both name-based workspace deletion routes

[MAJOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:231`

Terraform calls Delete or SafeDelete with organization and workspace name. The matrix supplies only ID-based routes, so neither requested URL matches.

Evidence: 03:231, docs/other-implementations/integration-test-suites.md:382. TF internal/cloud/state.go:526–530. SDK workspace.go:1082–1095,1119–1132.

Test: Delete a disposable empty workspace with the CLI. Repeat on a populated workspace and verify the safety check followed by authorized force deletion.

## R38 · The Terraform E2E gate selects zero tests and lacks a required version fixture

[MAJOR] [verification-gap] · CONFIRMED · `docs/other-implementations/integration-test-suites.md:403`

The Gate 3C regex matched zero of 17 test functions in Terraform 1.17.3. Selecting the intended migration test directly first calls admin/terraform-versions and fails on an error or skips when no suitable version is listed. The route matrix has no fixture for that endpoint.

Evidence: 06:424–432, 03:317–328. TF internal/cloud/e2e/migrate_state_single_to_tfc_test.go:13–16, helper_test.go:258–302. SDK admin_terraform_version.go:124. Verified against all top-level declarations in the pinned directory.

Test: Check the expanded list contains Test_migrate_single_to_tfc, run it with the required env, and fail CI if its migration assertions never execute.

## R39 · Repeated include prefixes lose nested relationship links

[MINOR] [bug] · CONFIRMED · `docs/architecture/03-tfc-api-and-webhooks.md:457`

A second fresh object with the same type and ID is excluded from included but placed in the next frontier. The second nested link is added to the discarded copy. The returned first copy has only the first relationship.

Evidence: 03:427–465. Executed the includer with fresh workspace objects and workspace.organization,workspace.project. Both children appeared, while the workspace linked only organization.

Test: Run that request and require both relationship links on the unique returned workspace.

## R40 · Host sanitization maps hyphens to dots

[MINOR] [bug] · CONFIRMED · `docs/architecture/08-github-actions-and-inbound-oidc.md:735`

tf-prod.example becomes tf_prod_example, which Terraform decodes as tf.prod.example. The configured host then lacks its credential, and a separate hostname can receive it.

Evidence: 08:735. TF internal/command/cliconfig/credentials.go:121–147.

Test: Round-trip tf-prod.example and tf.prod.example through the action and Terraform credential lookup. Require two distinct entries.

## R41 · The workspace simulator returns different verdicts from the CI matcher

[MINOR] [bug] · CONFIRMED · `docs/product/wireframes/02-workspace-overview.html:1546`

The preset uses a workflow path and an event label as the ref, folds environment case and ranks apply first. The real matcher checks the full workflow ref, Git ref, exact environment and scope. The simulator accepted Production for production and rejected refs/pull/482/merge for its PR preset.

Evidence: docs/product/wireframes/02-workspace-overview.html:1006–1059,1546–1558 and 08:390–392,544–560,591–599. Executed both simulator examples.

Test: Compare simulator and matcher outcomes for a real PR ref, a case mismatch and overlapping workspace and project rules.

